import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hrefOf, navigate } from "./ctx";

export const cx = (...c: (string | number | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const p: Record<string, ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>,
    inventory: <><path d="M4 7h16M4 12h16M4 17h10" /><circle cx="18" cy="17" r="2" /></>,
    ledger: <><path d="M6 3h9l4 4v14H6z" /><path d="M9 11h7M9 15h7M9 7h4" /></>,
    loans: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></>,
    oversight: <><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1.2-3.6 4-5.5 7-5.5s5.8 1.9 7 5.5" /></>,
    fairness: <><path d="M12 3v18M5 7h14M5 7l-2.5 6a3 3 0 005 0zM19 7l-2.5 6a3 3 0 005 0z" /></>,
    adverse: <><path d="M4 5h16v12H8l-4 4z" /><path d="M12 8v4M12 14.5v.5" /></>,
    policy: <><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M9 12l2 2 4-4" /></>,
    model: <><path d="M3 17l5-6 4 4 7-9" /><path d="M14 6h5v5" /></>,
    complaints: <><path d="M4 4h16v11H9l-5 5z" /><path d="M8 9h8M8 12h5" /></>,
    incidents: <><path d="M12 3l9 16H3z" /><path d="M12 10v4M12 16.5v.5" /></>,
    vendors: <><path d="M3 21V9l9-6 9 6v12" /><path d="M9 21v-6h6v6" /></>,
    reports: <><path d="M5 3h10l4 4v14H5z" /><path d="M9 17v-4M12 17v-7M15 17v-2" /></>,
    integrations: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><circle cx="18" cy="6" r="2.5" /><path d="M8.5 6h7M18 8.5v7M8 8l8 8" /></>,
    admin: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" /></>,
    search: <><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4-4" /></>,
    bell: <><path d="M6 16V11a6 6 0 1112 0v5l2 2H4z" /><path d="M10 20a2 2 0 004 0" /></>,
    help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 114 2c-1 .6-1.5 1.2-1.5 2.5M12 17v.5" /></>,
    close: <path d="M6 6l12 12M18 6L6 18" />, chevron: <path d="M9 6l6 6-6 6" />, down: <path d="M6 9l6 6 6-6" />,
    download: <><path d="M12 4v11M7 10l5 5 5-5" /><path d="M4 19h16" /></>, play: <path d="M7 5l12 7-12 7z" />,
    check: <path d="M5 12l5 5 9-10" />, lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 018 0v3" /></>,
    hash: <path d="M5 9h14M5 15h14M10 4L8 20M16 4l-2 16" />, menu: <path d="M4 7h16M4 12h16M4 17h16" />, plus: <path d="M12 5v14M5 12h14" />,
    flag: <><path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" /></>, external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M19 14v6H4V5h6" /></>, user: <><circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>, compass: <><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{p[name] ?? null}</svg>;
}

export function Logo({ size = 28, mono = false }: { size?: number; mono?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-label="LendTrace logo" role="img">
      <rect width="32" height="32" rx="8" fill={mono ? "currentColor" : "url(#ltg)"} />
      <defs><linearGradient id="ltg" x1="0" y1="0" x2="32" y2="32"><stop offset="0" stopColor="#4F46E5" /><stop offset="1" stopColor="#312E81" /></linearGradient></defs>
      <path d="M6 18.5h5l2.6-7 3.6 11 2.6-6.2H26" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="26" cy="16.3" r="1.9" fill="#C7D2FE" />
    </svg>
  );
}

type Tone = "neutral" | "indigo" | "amber" | "red" | "blue" | "violet" | "slate" | "teal";
export function Badge({ tone = "neutral", children, title, dot }: { tone?: Tone; children: ReactNode; title?: string; dot?: boolean }) {
  return <span className={cx("badge", "b-" + tone)} title={title}>{dot && <i className="dot" />}{children}</span>;
}
export function Btn({ children, onClick, kind = "secondary", size, disabled, title, icon, href, type, ...rest }: { children?: ReactNode; onClick?: () => void; kind?: "primary" | "secondary" | "ghost" | "danger" | "link"; size?: "sm"; disabled?: boolean; title?: string; icon?: string; href?: string; type?: "button" | "submit"; [k: string]: any }) {
  const cls = cx("btn", "btn-" + kind, size === "sm" && "btn-sm");
  if (href) return <a className={cls} href={href} title={title} {...rest}>{icon && <Icon name={icon} size={15} />}{children}</a>;
  return <button type={type ?? "button"} className={cls} onClick={onClick} disabled={disabled} title={title} {...rest}>{icon && <Icon name={icon} size={15} />}{children}</button>;
}
export function Card({ title, sub, actions, children, className, help, pad = true, id }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; help?: string; pad?: boolean; id?: string }) {
  return (
    <section className={cx("card", className)} id={id}>
      {(title || actions) && <header className="card-h"><div><h3>{title}{help && <Help text={help} />}</h3>{sub && <p className="muted sm">{sub}</p>}</div>{actions && <div className="row gap-s wrap">{actions}</div>}</header>}
      <div className={pad ? "card-b" : ""}>{children}</div>
    </section>
  );
}
export function Help({ text }: { text: string }) {
  const [o, setO] = useState(false);
  return <span className="help" onMouseEnter={() => setO(true)} onMouseLeave={() => setO(false)} onFocus={() => setO(true)} onBlur={() => setO(false)} tabIndex={0} role="button" aria-label="Explanation">
    <Icon name="help" size={13} />{o && <span className="help-pop" role="tooltip">{text}</span>}
  </span>;
}
export function PageHeader({ title, sub, actions, crumbs, eyebrow }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; crumbs?: { label: string; href?: string }[]; eyebrow?: string }) {
  return (
    <div className="ph">
      {crumbs && <nav className="crumbs" aria-label="Breadcrumb">{crumbs.map((c, i) => <span key={i}>{c.href ? <a href={c.href}>{c.label}</a> : c.label}{i < crumbs.length - 1 && <Icon name="chevron" size={12} />}</span>)}</nav>}
      <div className="ph-row"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{sub && <p className="ph-sub">{sub}</p>}</div>{actions && <div className="row gap-s wrap">{actions}</div>}</div>
    </div>
  );
}
export function Stat({ label, value, sub, tone, onClick, help, spark }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "warn" | "danger" | "ok"; onClick?: () => void; help?: string; spark?: number[] }) {
  return (
    <div className={cx("stat", tone && "stat-" + tone, onClick && "clickable")} onClick={onClick} role={onClick ? "link" : undefined} tabIndex={onClick ? 0 : undefined} onKeyDown={(e) => { if (onClick && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onClick(); } }}>
      <div className="stat-l">{label}{help && <Help text={help} />}</div>
      <div className="stat-v">{value}</div>
      {sub && <div className="stat-s">{sub}</div>}
      {spark && spark.length > 1 && <Sparkline data={spark} />}
    </div>
  );
}
export function Field({ label, children, hint, error, req }: { label: string; children: ReactNode; hint?: string; error?: string; req?: boolean }) {
  return <label className="field"><span className="field-l">{label}{req && <em aria-hidden="true"> *</em>}</span>{children}{hint && !error && <span className="field-h">{hint}</span>}{error && <span className="field-e">{error}</span>}</label>;
}
export function Select({ value, onChange, options, ariaLabel, className }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; ariaLabel?: string; className?: string }) {
  return <select className={cx("inp", className)} value={value} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
}
export function Tabs({ tabs, value, onChange }: { tabs: { id: string; label: ReactNode; count?: number }[]; value: string; onChange: (id: string) => void }) {
  return <div className="tabs" role="tablist">{tabs.map((t) => <button key={t.id} role="tab" aria-selected={value === t.id} className={cx("tab", value === t.id && "on")} onClick={() => onChange(t.id)}>{t.label}{t.count != null && <span className="tab-c">{t.count}</span>}</button>)}</div>;
}
export function Empty({ title, children, icon = "search" }: { title: string; children?: ReactNode; icon?: string }) {
  return <div className="empty"><div className="empty-i"><Icon name={icon} size={22} /></div><strong>{title}</strong>{children && <div className="muted sm">{children}</div>}</div>;
}
export function Restricted({ reason }: { reason: string }) {
  return <div className="restricted"><Icon name="lock" size={18} /><div><strong>Restricted</strong><div className="sm">{reason}</div></div></div>;
}
export function Callout({ tone = "info", children, title }: { tone?: "info" | "warn" | "danger" | "sim"; children: ReactNode; title?: string }) {
  return <div className={cx("callout", "c-" + tone)}>{title && <strong>{title}</strong>}<div>{children}</div></div>;
}
export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => { if (!open) return; const f = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, [open, onClose]);
  if (!open) return null;
  return <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><div className={cx("modal", wide && "modal-w")} role="dialog" aria-modal="true" aria-label={title}><header className="modal-h"><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></header><div className="modal-b">{children}</div>{footer && <footer className="modal-f">{footer}</footer>}</div></div>;
}
export function Drawer({ open, onClose, title, children, sub }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; sub?: ReactNode }) {
  useEffect(() => { if (!open) return; const f = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, [open, onClose]);
  if (!open) return null;
  return <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><aside className="drawer" role="dialog" aria-modal="true"><header className="modal-h"><div><h3>{title}</h3>{sub && <div className="muted sm">{sub}</div>}</div><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></header><div className="drawer-b">{children}</div></aside></div>;
}
export function KV({ rows, cols = 1 }: { rows: [ReactNode, ReactNode][]; cols?: number }) {
  return <dl className={cx("kv", cols === 2 && "kv-2", cols === 3 && "kv-3")}>{rows.map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v ?? "—"}</dd></div>)}</dl>;
}
export function Mono({ children, title }: { children: ReactNode; title?: string }) { return <code className="mono" title={title}>{children}</code>; }
export function A({ to, q, children, className }: { to: string; q?: Record<string, any>; children: ReactNode; className?: string }) { return <a href={hrefOf(to, q)} className={className}>{children}</a>; }

// ---------------- table ----------------
export interface Col<T> { key: string; label: ReactNode; render?: (r: T) => ReactNode; sort?: (r: T) => number | string; width?: string; align?: "right" | "center"; className?: string }
/** Sorting and paging done by the server: rows is one page, already in order. */
export interface ServerPaging { total: number; page: number; pageSize: number; sort: { key: string; dir: 1 | -1 }; onChange: (next: { page: number; sort: { key: string; dir: 1 | -1 } }) => void }
export function Table<T>({ rows, cols, onRow, pageSize: ownPageSize = 25, empty, initialSort, rowKey, rowClass, dense, server }: { server?: ServerPaging; rows: T[]; cols: Col<T>[]; onRow?: (r: T) => void; pageSize?: number; empty?: ReactNode; initialSort?: { key: string; dir: 1 | -1 }; rowKey: (r: T) => string; rowClass?: (r: T) => string | undefined; dense?: boolean }) {
  const [ownSort, setOwnSort] = useState(initialSort);
  const [ownPage, setOwnPage] = useState(0);
  const sort = server ? server.sort : ownSort, page = server ? server.page : ownPage, pageSize = server ? server.pageSize : ownPageSize;
  const setPage = (n: number) => (server ? server.onChange({ page: n, sort: server.sort }) : setOwnPage(n));
  const setSort = (next: { key: string; dir: 1 | -1 }) => (server ? server.onChange({ page: 0, sort: next }) : setOwnSort(next));
  useEffect(() => setOwnPage(0), [rows.length]);
  const sorted = useMemo(() => {
    if (server || !sort) return rows; const c = cols.find((x) => x.key === sort.key); if (!c?.sort) return rows;
    return [...rows].sort((a, b) => { const x = c.sort!(a), y = c.sort!(b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir; });
  }, [rows, sort, cols, !!server]);
  const total = server ? server.total : sorted.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const view = server ? sorted : sorted.slice(page * pageSize, page * pageSize + pageSize);
  if (!rows.length) return <>{empty ?? <Empty title="No matching records">Try widening the filters or date range.</Empty>}</>;
  return (
    <div className="tbl-wrap">
      <div className="tbl-scroll">
        <table className={cx("tbl", dense && "tbl-dense")}>
          <thead><tr>{cols.map((c) => <th key={c.key} style={{ width: c.width, textAlign: c.align }} className={cx(c.sort && "sortable", c.className)} onClick={() => c.sort && setSort({ key: c.key, dir: sort?.key === c.key ? (sort.dir === 1 ? -1 : 1) : -1 })} aria-sort={sort?.key === c.key ? (sort.dir === 1 ? "ascending" : "descending") : undefined}>{c.label}{sort?.key === c.key && <span className="sort-i">{sort.dir === 1 ? "▲" : "▼"}</span>}</th>)}</tr></thead>
          <tbody>{view.map((r) => <tr key={rowKey(r)} onClick={onRow ? () => onRow(r) : undefined} className={cx(onRow && "clickable", rowClass?.(r))} tabIndex={onRow ? 0 : undefined} onKeyDown={(e) => { if (onRow && e.key === "Enter") onRow(r); }}>{cols.map((c) => <td key={c.key} style={{ textAlign: c.align }} className={c.className}>{c.render ? c.render(r) : (r as any)[c.key]}</td>)}</tr>)}</tbody>
        </table>
      </div>
      <div className="tbl-foot"><span className="muted sm">{total.toLocaleString()} record{total === 1 ? "" : "s"}{pages > 1 && ` • page ${page + 1} of ${pages}`}</span>{pages > 1 && <div className="row gap-s"><Btn size="sm" disabled={page === 0} onClick={() => setPage(0)}>«</Btn><Btn size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Prev</Btn><Btn size="sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</Btn><Btn size="sm" disabled={page >= pages - 1} onClick={() => setPage(pages - 1)}>»</Btn></div>}</div>
    </div>
  );
}

// ---------------- charts (SVG) ----------------
export const PALETTE = ["#4F46E5", "#0EA5E9", "#8B5CF6", "#64748B", "#D97706", "#E11D48", "#0F766E"];
function useWidth(ref: React.RefObject<HTMLDivElement | null>, d = 600) {
  const [w, setW] = useState(d);
  useEffect(() => { if (!ref.current) return; const ro = new ResizeObserver((e) => setW(Math.max(240, e[0].contentRect.width))); ro.observe(ref.current); return () => ro.disconnect(); }, [ref]);
  return w;
}
const niceMax = (m: number) => { if (m <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(m))); const n = m / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p; };

export function LineChart({ series, labels, height = 220, fmt = (v: number) => String(Math.round(v)), yMax, yMin = 0, onPoint, refLine, markers }: { series: { name: string; data: number[]; color?: string; dashed?: boolean }[]; labels: string[]; height?: number; fmt?: (v: number) => string; yMax?: number; yMin?: number; onPoint?: (i: number) => void; refLine?: { y: number; label: string }; markers?: { i: number; label: string }[] }) {
  const ref = useRef<HTMLDivElement>(null); const w = useWidth(ref);
  const [hover, setHover] = useState<number | null>(null);
  const pl = 44, pr = 14, pt = 12, pb = 26; const iw = w - pl - pr, ih = height - pt - pb;
  const all = series.flatMap((s) => s.data.filter((x) => isFinite(x)));
  const max = yMax ?? niceMax(Math.max(...all, refLine?.y ?? 0) * 1.08); const min = yMin;
  const x = (i: number) => pl + (labels.length <= 1 ? iw / 2 : (i / (labels.length - 1)) * iw);
  const y = (v: number) => pt + ih - ((v - min) / (max - min || 1)) * ih;
  const step = Math.ceil(labels.length / Math.max(2, Math.floor(iw / 70)));
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={height} onMouseLeave={() => setHover(null)} role="img" aria-label={series.map((s) => s.name).join(", ")}>
        {[0, 0.25, 0.5, 0.75, 1].map((t) => <g key={t}><line x1={pl} x2={w - pr} y1={y(min + t * (max - min))} y2={y(min + t * (max - min))} className="grid" /><text x={pl - 6} y={y(min + t * (max - min)) + 3} className="ax" textAnchor="end">{fmt(min + t * (max - min))}</text></g>)}
        {labels.map((l, i) => i % step === 0 && <text key={i} x={x(i)} y={height - 8} className="ax" textAnchor="middle">{l}</text>)}
        {refLine && <g><line x1={pl} x2={w - pr} y1={y(refLine.y)} y2={y(refLine.y)} className="refline" /><text x={w - pr} y={y(refLine.y) - 4} className="ax" textAnchor="end">{refLine.label}</text></g>}
        {markers?.map((m) => <g key={m.i}><line x1={x(m.i)} x2={x(m.i)} y1={pt} y2={pt + ih} className="marker" /><text x={x(m.i) + 4} y={pt + 10} className="ax mk">{m.label}</text></g>)}
        {series.map((s, si) => {
          const pts = s.data.map((v, i) => (isFinite(v) ? `${x(i)},${y(v)}` : null));
          const segs: string[][] = [[]]; pts.forEach((p) => (p ? segs[segs.length - 1].push(p) : segs.push([])));
          return <g key={si}>{segs.filter((sg) => sg.length).map((sg, k) => <polyline key={k} points={sg.join(" ")} fill="none" stroke={s.color ?? PALETTE[si]} strokeWidth={2} strokeDasharray={s.dashed ? "5 4" : undefined} strokeLinejoin="round" />)}</g>;
        })}
        {labels.map((_, i) => <rect key={i} x={x(i) - iw / labels.length / 2} y={pt} width={Math.max(4, iw / labels.length)} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} onClick={() => onPoint?.(i)} style={{ cursor: onPoint ? "pointer" : "default" }} />)}
        {hover != null && <g pointerEvents="none"><line x1={x(hover)} x2={x(hover)} y1={pt} y2={pt + ih} className="hoverline" />{series.map((s, si) => isFinite(s.data[hover]) && <circle key={si} cx={x(hover)} cy={y(s.data[hover])} r={3.5} fill={s.color ?? PALETTE[si]} stroke="#fff" strokeWidth={1.5} />)}</g>}
      </svg>
      {hover != null && <div className="tip" style={{ left: Math.min(x(hover) + 10, w - 180) }}><strong>{labels[hover]}</strong>{series.map((s, si) => <div key={si}><i style={{ background: s.color ?? PALETTE[si] }} />{s.name}: {isFinite(s.data[hover]) ? fmt(s.data[hover]) : "—"}</div>)}</div>}
      {series.length > 1 && <Legend items={series.map((s, i) => ({ name: s.name, color: s.color ?? PALETTE[i], dashed: s.dashed }))} />}
    </div>
  );
}
export function Legend({ items }: { items: { name: string; color: string; dashed?: boolean }[] }) {
  return <div className="legend">{items.map((it) => <span key={it.name}><i style={{ background: it.dashed ? "transparent" : it.color, borderColor: it.color }} className={it.dashed ? "dashed" : ""} />{it.name}</span>)}</div>;
}
export function BarChart({ labels, series, height = 220, fmt = (v: number) => String(Math.round(v)), stacked, onBar, yMax }: { labels: string[]; series: { name: string; data: number[]; color?: string }[]; height?: number; fmt?: (v: number) => string; stacked?: boolean; onBar?: (i: number, si: number) => void; yMax?: number }) {
  const ref = useRef<HTMLDivElement>(null); const w = useWidth(ref);
  const [hover, setHover] = useState<number | null>(null);
  const pl = 44, pr = 10, pt = 10, pb = 26; const iw = w - pl - pr, ih = height - pt - pb;
  const totals = labels.map((_, i) => (stacked ? series.reduce((a, s) => a + (s.data[i] || 0), 0) : Math.max(...series.map((s) => s.data[i] || 0))));
  const max = yMax ?? niceMax(Math.max(...totals, 0.0001) * 1.05);
  const bw = iw / labels.length; const gap = Math.min(10, bw * 0.25);
  const y = (v: number) => pt + ih - (v / max) * ih;
  const step = Math.ceil(labels.length / Math.max(2, Math.floor(iw / 60)));
  return (
    <div ref={ref} className="chart">
      <svg width={w} height={height} onMouseLeave={() => setHover(null)} role="img">
        {[0, 0.5, 1].map((t) => <g key={t}><line x1={pl} x2={w - pr} y1={y(t * max)} y2={y(t * max)} className="grid" /><text x={pl - 6} y={y(t * max) + 3} className="ax" textAnchor="end">{fmt(t * max)}</text></g>)}
        {labels.map((l, i) => {
          let acc = 0; const x0 = pl + i * bw + gap / 2; const inner = bw - gap; const each = stacked ? inner : inner / series.length;
          return <g key={i} onMouseEnter={() => setHover(i)}>
            {series.map((s, si) => { const v = s.data[i] || 0; const yy = stacked ? y(acc + v) : y(v); const h = stacked ? y(acc) - y(acc + v) : y(0) - y(v); const xx = stacked ? x0 : x0 + si * each; acc += stacked ? v : 0; return <rect key={si} x={xx} y={yy} width={Math.max(1, each - (stacked ? 0 : 2))} height={Math.max(0, h)} rx={2} fill={s.color ?? PALETTE[si]} opacity={hover == null || hover === i ? 1 : 0.55} onClick={() => onBar?.(i, si)} style={{ cursor: onBar ? "pointer" : "default" }} />; })}
            {i % step === 0 && <text x={x0 + inner / 2} y={height - 8} className="ax" textAnchor="middle">{l}</text>}
          </g>;
        })}
      </svg>
      {hover != null && <div className="tip" style={{ left: Math.min(pl + hover * bw + bw, w - 180) }}><strong>{labels[hover]}</strong>{series.map((s, si) => <div key={si}><i style={{ background: s.color ?? PALETTE[si] }} />{s.name}: {fmt(s.data[hover] || 0)}</div>)}</div>}
      {series.length > 1 && <Legend items={series.map((s, i) => ({ name: s.name, color: s.color ?? PALETTE[i] }))} />}
    </div>
  );
}
export function HBars({ items, fmt = (v: number) => v.toLocaleString(), onClick, max, color }: { items: { label: string; value: number; sub?: string; tone?: string }[]; fmt?: (v: number) => string; onClick?: (label: string) => void; max?: number; color?: string }) {
  const m = max ?? Math.max(...items.map((i) => i.value), 1);
  return <div className="hbars">{items.map((it) => <div key={it.label} className={cx("hbar", onClick && "clickable")} onClick={() => onClick?.(it.label)} role={onClick ? "link" : undefined} tabIndex={onClick ? 0 : undefined} onKeyDown={(e) => { if (onClick && e.key === "Enter") onClick(it.label); }}><div className="hbar-l"><span>{it.label}</span><span className="hbar-v">{fmt(it.value)}{it.sub && <span className="muted"> {it.sub}</span>}</span></div><div className="hbar-t"><div style={{ width: `${(it.value / m) * 100}%`, background: it.tone ?? color ?? "var(--indigo)" }} /></div></div>)}</div>;
}
export function Donut({ items, size = 150, center, onClick }: { items: { label: string; value: number; color: string }[]; size?: number; center?: ReactNode; onClick?: (label: string) => void }) {
  const total = items.reduce((a, b) => a + b.value, 0) || 1; let a0 = -Math.PI / 2; const r = size / 2 - 6, ri = r * 0.64;
  const arcs = items.map((it) => { const a1 = a0 + (it.value / total) * Math.PI * 2; const large = a1 - a0 > Math.PI ? 1 : 0; const p = (a: number, rr: number) => `${size / 2 + rr * Math.cos(a)},${size / 2 + rr * Math.sin(a)}`; const d = it.value === total ? `M${p(-Math.PI / 2, r)} A${r},${r} 0 1 1 ${p(Math.PI * 1.5 - 0.0001, r)} L${p(Math.PI * 1.5 - 0.0001, ri)} A${ri},${ri} 0 1 0 ${p(-Math.PI / 2, ri)}Z` : `M${p(a0, r)} A${r},${r} 0 ${large} 1 ${p(a1, r)} L${p(a1, ri)} A${ri},${ri} 0 ${large} 0 ${p(a0, ri)}Z`; a0 = a1; return { ...it, d }; });
  return <div className="donut"><div style={{ position: "relative", width: size, height: size }}><svg width={size} height={size} role="img">{arcs.filter((a) => a.value > 0).map((a) => <path key={a.label} d={a.d} fill={a.color} onClick={() => onClick?.(a.label)} style={{ cursor: onClick ? "pointer" : "default" }}><title>{a.label}: {a.value}</title></path>)}</svg>{center && <div className="donut-c">{center}</div>}</div><div className="donut-l">{items.map((it) => <div key={it.label} className={onClick ? "clickable" : ""} onClick={() => onClick?.(it.label)}><i style={{ background: it.color }} />{it.label}<b>{it.value.toLocaleString()}</b></div>)}</div></div>;
}
export function Sparkline({ data, color = "var(--indigo)" }: { data: number[]; color?: string }) {
  const w = 120, h = 26; const max = Math.max(...data), min = Math.min(...data);
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * w},${h - 2 - ((v - min) / (max - min || 1)) * (h - 4)}`).join(" ");
  return <svg className="spark" width={w} height={h} aria-hidden="true"><polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} /></svg>;
}
export function Meter({ value, max = 1, tone }: { value: number; max?: number; tone?: string }) { return <div className="meter"><div style={{ width: `${Math.min(100, (value / max) * 100)}%`, background: tone }} /></div>; }

export function download(name: string, data: BlobPart, type: string) {
  const blob = new Blob([data], { type }); const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export const go = navigate;
