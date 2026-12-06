// Minimal professional PDF layout engine on top of pdf-lib (standard fonts, Letter size).
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { sha256 } from "../lib/core";

const NAVY = rgb(0.043, 0.082, 0.188), SLATE = rgb(0.278, 0.333, 0.412), MUTED = rgb(0.45, 0.5, 0.58), LINE = rgb(0.86, 0.88, 0.92), INDIGO = rgb(0.31, 0.27, 0.9), AMBER = rgb(0.71, 0.33, 0.04), RED = rgb(0.73, 0.11, 0.11), BG = rgb(0.965, 0.97, 0.98);

const REPL: [RegExp, string][] = [[/→/g, "->"], [/←/g, "<-"], [/↔/g, "<->"], [/≤/g, "<="], [/≥/g, ">="], [/≠/g, "!="], [/±/g, "+/-"], [/−/g, "-"], [/“|”/g, '"'], [/‘|’/g, "'"], [/…/g, "..."], [/✓/g, "OK"], [/✕|✗/g, "X"], [/⚠/g, "!"], [/·/g, "-"], [/ /g, " "]];
export function safe(t: unknown) {
  let s = t == null ? "" : String(t);
  for (const [r, v] of REPL) s = s.replace(r, v);
  // WinAnsi subset: keep printable latin-1 plus a few cp1252 chars pdf-lib supports
  return s.replace(/[^\x20-\x7E\xA0-\xFF\n—–•€]/g, "?");
}

export class PdfBuilder {
  doc!: PDFDocument; font!: PDFFont; bold!: PDFFont; mono!: PDFFont; page!: PDFPage;
  y = 0; W = 612; H = 792; M = 54; pages: PDFPage[] = []; private hashes: string[] = [];
  constructor(public title: string, public subtitle: string, public meta: { generatedAt: string; generatedBy: string; institution: string; classification: string }) {}
  async init() {
    this.doc = await PDFDocument.create();
    this.doc.setTitle(safe(this.title)); this.doc.setAuthor("LendTrace (prototype)"); this.doc.setSubject(safe(this.subtitle)); this.doc.setCreator("LendTrace demo — synthetic data");
    this.font = await this.doc.embedFont(StandardFonts.Helvetica); this.bold = await this.doc.embedFont(StandardFonts.HelveticaBold); this.mono = await this.doc.embedFont(StandardFonts.Courier);
    this.cover(); return this;
  }
  private cover() {
    const p = this.doc.addPage([this.W, this.H]); this.pages.push(p); this.page = p;
    p.drawRectangle({ x: 0, y: this.H - 210, width: this.W, height: 210, color: NAVY });
    // logo mark
    p.drawRectangle({ x: this.M, y: this.H - 92, width: 30, height: 30, color: INDIGO });
    p.drawLine({ start: { x: this.M + 5, y: this.H - 80 }, end: { x: this.M + 12, y: this.H - 80 }, thickness: 2, color: rgb(1, 1, 1) });
    p.drawLine({ start: { x: this.M + 12, y: this.H - 80 }, end: { x: this.M + 16, y: this.H - 70 }, thickness: 2, color: rgb(1, 1, 1) });
    p.drawLine({ start: { x: this.M + 16, y: this.H - 70 }, end: { x: this.M + 20, y: this.H - 84 }, thickness: 2, color: rgb(1, 1, 1) });
    p.drawLine({ start: { x: this.M + 20, y: this.H - 84 }, end: { x: this.M + 25, y: this.H - 80 }, thickness: 2, color: rgb(1, 1, 1) });
    p.drawText("LendTrace", { x: this.M + 40, y: this.H - 84, size: 16, font: this.bold, color: rgb(1, 1, 1) });
    p.drawText("AI GOVERNANCE • EVIDENCE • OVERSIGHT", { x: this.M + 40, y: this.H - 98, size: 7, font: this.font, color: rgb(0.75, 0.78, 0.9) });
    const lines = this.wrap(safe(this.title), this.bold, 22, this.W - 2 * this.M);
    let y = this.H - 140; for (const ln of lines) { p.drawText(ln, { x: this.M, y, size: 22, font: this.bold, color: rgb(1, 1, 1) }); y -= 27; }
    p.drawText(safe(this.subtitle), { x: this.M, y: this.H - 196, size: 10, font: this.font, color: rgb(0.8, 0.83, 0.92) });
    this.y = this.H - 250;
    this.kv([["Institution", this.meta.institution], ["Generated", this.meta.generatedAt], ["Requested by", this.meta.generatedBy], ["Classification", this.meta.classification], ["Data", "Synthetic demonstration data. Not legal advice. Not a regulatory certification."]]);
    this.y -= 6;
  }
  private newPage() {
    const p = this.doc.addPage([this.W, this.H]); this.pages.push(p); this.page = p;
    p.drawRectangle({ x: 0, y: this.H - 34, width: this.W, height: 34, color: NAVY });
    p.drawText("LendTrace", { x: this.M, y: this.H - 22, size: 9, font: this.bold, color: rgb(1, 1, 1) });
    p.drawText(safe(this.title).slice(0, 90), { x: this.M + 60, y: this.H - 22, size: 8, font: this.font, color: rgb(0.78, 0.8, 0.9) });
    this.y = this.H - 60;
  }
  ensure(h: number) { if (this.y - h < 60) this.newPage(); }
  wrap(text: string, font: PDFFont, size: number, width: number) {
    const out: string[] = [];
    for (const para of text.split("\n")) {
      const words = para.split(/\s+/); let line = "";
      for (const w of words) {
        const t = line ? line + " " + w : w;
        if (font.widthOfTextAtSize(t, size) > width && line) { out.push(line); line = w; } else line = t;
        while (font.widthOfTextAtSize(line, size) > width && line.length > 10) { let k = line.length - 1; while (k > 1 && font.widthOfTextAtSize(line.slice(0, k), size) > width) k--; out.push(line.slice(0, k)); line = line.slice(k); }
      }
      out.push(line);
    }
    return out;
  }
  h1(t: string) { this.ensure(40); this.y -= 8; this.page.drawText(safe(t), { x: this.M, y: this.y - 14, size: 14, font: this.bold, color: NAVY }); this.y -= 22; this.page.drawLine({ start: { x: this.M, y: this.y }, end: { x: this.W - this.M, y: this.y }, thickness: 1, color: INDIGO }); this.y -= 12; this.hashes.push(t); }
  h2(t: string) { this.ensure(26); this.y -= 4; this.page.drawText(safe(t), { x: this.M, y: this.y - 10, size: 10.5, font: this.bold, color: SLATE }); this.y -= 18; }
  para(t: string, opts: { size?: number; color?: any; font?: PDFFont; indent?: number } = {}) {
    const size = opts.size ?? 9.5; const lh = size * 1.38; const x = this.M + (opts.indent ?? 0);
    for (const ln of this.wrap(safe(t), opts.font ?? this.font, size, this.W - this.M - x)) { this.ensure(lh); this.page.drawText(ln, { x, y: this.y - size, size, font: opts.font ?? this.font, color: opts.color ?? rgb(0.13, 0.16, 0.22) }); this.y -= lh; }
    this.y -= 4; this.hashes.push(t);
  }
  bullets(items: string[], color?: any) { for (const it of items) { this.ensure(14); this.page.drawText("•", { x: this.M + 4, y: this.y - 9.5, size: 9.5, font: this.bold, color: color ?? INDIGO }); this.para(it, { indent: 16 }); this.y += 3; } this.y -= 2; }
  callout(t: string, tone: "info" | "warn" | "danger" = "info") {
    const lines = this.wrap(safe(t), this.font, 9, this.W - 2 * this.M - 24); const h = lines.length * 12.5 + 14; this.ensure(h + 6);
    const c = tone === "danger" ? RED : tone === "warn" ? AMBER : INDIGO;
    this.page.drawRectangle({ x: this.M, y: this.y - h, width: this.W - 2 * this.M, height: h, color: BG });
    this.page.drawRectangle({ x: this.M, y: this.y - h, width: 3, height: h, color: c });
    let y = this.y - 16; for (const ln of lines) { this.page.drawText(ln, { x: this.M + 14, y, size: 9, font: this.font, color: rgb(0.15, 0.18, 0.25) }); y -= 12.5; }
    this.y -= h + 8; this.hashes.push(t);
  }
  kv(rows: [string, unknown][]) {
    const kw = 130; const width = this.W - 2 * this.M - kw;
    for (const [k, v] of rows) {
      const lines = this.wrap(safe(v), this.font, 9, width); const h = lines.length * 12 + 6; this.ensure(h);
      this.page.drawText(safe(k), { x: this.M, y: this.y - 10, size: 8.5, font: this.bold, color: MUTED });
      let y = this.y - 10; for (const ln of lines) { this.page.drawText(ln, { x: this.M + kw, y, size: 9, font: this.font, color: rgb(0.13, 0.16, 0.22) }); y -= 12; }
      this.y -= h; this.page.drawLine({ start: { x: this.M, y: this.y + 2 }, end: { x: this.W - this.M, y: this.y + 2 }, thickness: 0.4, color: LINE });
      this.hashes.push(k + ":" + String(v));
    }
    this.y -= 6;
  }
  table(cols: string[], rows: unknown[][], widths?: number[], opts: { size?: number; highlight?: (r: unknown[]) => "warn" | "danger" | null } = {}) {
    const total = this.W - 2 * this.M; const w = widths ? widths.map((x) => (x / widths.reduce((a, b) => a + b, 0)) * total) : cols.map(() => total / cols.length);
    const size = opts.size ?? 8; const lh = size * 1.3;
    const header = () => { this.ensure(20); this.page.drawRectangle({ x: this.M, y: this.y - 16, width: total, height: 16, color: rgb(0.92, 0.93, 0.97) }); let x = this.M; cols.forEach((c, i) => { this.page.drawText(safe(c).slice(0, 40), { x: x + 4, y: this.y - 11, size: size, font: this.bold, color: SLATE }); x += w[i]; }); this.y -= 18; };
    header();
    for (const r of rows) {
      const cells = r.map((c, i) => this.wrap(safe(c), this.font, size, w[i] - 8));
      const h = Math.max(...cells.map((c) => c.length)) * lh + 5;
      if (this.y - h < 60) { this.newPage(); header(); }
      const hl = opts.highlight?.(r);
      if (hl) this.page.drawRectangle({ x: this.M, y: this.y - h + 2, width: total, height: h, color: hl === "danger" ? rgb(0.99, 0.94, 0.94) : rgb(1, 0.97, 0.9) });
      let x = this.M; cells.forEach((c, i) => { let y = this.y - size - 1; for (const ln of c) { this.page.drawText(ln, { x: x + 4, y, size, font: this.font, color: rgb(0.13, 0.16, 0.22) }); y -= lh; } x += w[i]; });
      this.y -= h; this.page.drawLine({ start: { x: this.M, y: this.y + 2 }, end: { x: this.M + total, y: this.y + 2 }, thickness: 0.4, color: LINE });
      this.hashes.push(r.join("|"));
    }
    this.y -= 8;
  }
  monoText(t: string) { this.para(t, { font: this.mono, size: 7.5 }); }
  async save(): Promise<{ bytes: Uint8Array; contentHash: string }> {
    const contentHash = sha256(this.hashes.join("\n"));
    const n = this.pages.length;
    this.pages.forEach((p, i) => {
      p.drawLine({ start: { x: this.M, y: 40 }, end: { x: this.W - this.M, y: 40 }, thickness: 0.5, color: LINE });
      p.drawText(safe(`Synthetic demonstration data • ${this.meta.classification} • Generated ${this.meta.generatedAt}`), { x: this.M, y: 28, size: 7, font: this.font, color: MUTED });
      p.drawText(`Page ${i + 1} of ${n}`, { x: this.W - this.M - 50, y: 28, size: 7, font: this.font, color: MUTED });
      p.drawText(safe(`Content SHA-256: ${contentHash.slice(0, 32)}…`), { x: this.M, y: 18, size: 6.5, font: this.mono, color: MUTED });
    });
    return { bytes: await this.doc.save(), contentHash };
  }
}
