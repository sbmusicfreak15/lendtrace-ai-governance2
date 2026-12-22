// A report as data: the layout steps, already computed. Recorded on the server, drawn by the browser.
import type { PdfBuilder } from "./pdf";

type Tone = "warn" | "danger" | null;
export type DocStep =
  | { k: "h1"; t: string } | { k: "h2"; t: string }
  | { k: "para"; t: string; size?: number }
  | { k: "bullets"; items: string[] }
  | { k: "callout"; t: string; tone: "info" | "warn" | "danger" }
  | { k: "kv"; rows: [string, string][] }
  | { k: "table"; cols: string[]; rows: string[][]; widths?: number[]; tones?: Tone[] };
export interface ReportMeta { generatedAt: string; generatedBy: string; institution: string; classification: string }
export interface ReportDoc { title: string; subtitle: string; meta: ReportMeta; steps: DocStep[] }

const cell = (v: unknown) => (v == null ? "" : String(v));

/** Same calls as PdfBuilder, but only written down. */
export class DocRecorder {
  private steps: DocStep[] = [];
  constructor(private title: string, private subtitle: string, private meta: ReportMeta) {}
  h1(t: string) { this.steps.push({ k: "h1", t }); }
  h2(t: string) { this.steps.push({ k: "h2", t }); }
  para(t: string, opts: { size?: number; color?: undefined } = {}) { this.steps.push({ k: "para", t: cell(t), size: opts.size }); }
  bullets(items: string[], _color?: undefined) { this.steps.push({ k: "bullets", items: items.map(cell) }); }
  callout(t: string, tone: "info" | "warn" | "danger" = "info") { this.steps.push({ k: "callout", t: cell(t), tone }); }
  kv(rows: [string, unknown][]) { this.steps.push({ k: "kv", rows: rows.map(([a, b]) => [a, cell(b)]) }); }
  table(cols: string[], rows: unknown[][], widths?: number[], opts: { highlight?: (r: unknown[]) => Tone } = {}) {
    this.steps.push({ k: "table", cols, rows: rows.map((r) => r.map(cell)), widths, tones: opts.highlight ? rows.map((r) => opts.highlight!(r)) : undefined });
  }
  doc(): ReportDoc { return { title: this.title, subtitle: this.subtitle, meta: this.meta, steps: this.steps }; }
}

/** Draws a report. The PDF library loads only when a report is drawn. */
export async function renderDoc(d: ReportDoc): Promise<{ bytes: Uint8Array; contentHash: string }> {
  const { PdfBuilder } = await import("./pdf");
  const b: PdfBuilder = await new PdfBuilder(d.title, d.subtitle, d.meta).init();
  for (const s of d.steps) {
    if (s.k === "h1") b.h1(s.t); else if (s.k === "h2") b.h2(s.t);
    else if (s.k === "para") b.para(s.t, { size: s.size });
    else if (s.k === "bullets") b.bullets(s.items);
    else if (s.k === "callout") b.callout(s.t, s.tone);
    else if (s.k === "kv") b.kv(s.rows);
    else { const tones = new Map<unknown, Tone>(s.rows.map((r, i) => [r, s.tones?.[i] ?? null])); b.table(s.cols, s.rows, s.widths, { highlight: (r) => tones.get(r) ?? null }); }
  }
  return b.save();
}
