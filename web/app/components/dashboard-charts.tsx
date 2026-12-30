"use client";
// Shared dashboard primitives used by both /data and /sales-report:
// KPI tiles, an inline-SVG trend chart, and a horizontal bar list. No external chart lib.
import type { SeriesPoint } from "../../lib/bridge";

export const ils = (n: number | undefined) => (n == null ? "—" : `${Math.round(n).toLocaleString("he-IL")} ₪`);
export const num = (n: number | undefined) => (n == null ? "—" : n.toLocaleString("he-IL"));

export type BarItem = { label: string; sub?: string; value: number; qty?: number; id?: string | number; noPick?: boolean };

// Horizontal bar list — a compact graphical "top N". `metric` picks sum (₪) or quantity;
// bars re-sort by the chosen metric. `qtyLabel` names the quantity (e.g. "הזמנות").
// `onPick` makes a row clickable (drill-down); `pickHint` is its title tooltip.
export function BarList({ title, items, metric, qtyLabel, onPick, pickHint }: {
  title: string; items: BarItem[]; metric: "value" | "qty"; qtyLabel?: string;
  onPick?: (it: BarItem, index: number) => void; pickHint?: string;
}) {
  const hasQty = items.some((i) => i.qty != null);
  const useQty = metric === "qty" && hasQty;
  const pick = (it: BarItem) => (useQty ? (it.qty ?? 0) : it.value);
  const rows = [...items].sort((a, b) => pick(b) - pick(a));
  const max = Math.max(1, ...rows.map(pick));
  const fmt = (n: number) => (useQty ? n.toLocaleString("he-IL") : `${Math.round(n).toLocaleString("he-IL")} ₪`);
  return (
    <div className="card card-pad">
      <h3 style={{ color: "var(--brand-strong)", margin: "0 0 10px" }}>{title}{useQty && qtyLabel ? <span style={{ fontSize: 12, fontWeight: 400, color: "var(--ink-muted)" }}> · {qtyLabel}</span> : null}</h3>
      <div style={{ display: "grid", gap: 9 }}>
        {rows.map((it, i) => {
          const clickable = !!onPick && !it.noPick;
          return (
            <div key={i} onClick={clickable ? () => onPick!(it, i) : undefined}
              title={clickable ? pickHint : undefined}
              role={clickable ? "button" : undefined} tabIndex={clickable ? 0 : undefined}
              onKeyDown={clickable ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick!(it, i); } } : undefined}
              style={clickable ? { cursor: "pointer" } : undefined}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, marginBottom: 3 }}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {it.label}{it.sub ? <span style={{ color: "var(--ink-muted)" }}> {it.sub}</span> : null}
                </span>
                <b style={{ whiteSpace: "nowrap" }}>{fmt(pick(it))}</b>
              </div>
              <div style={{ height: 8, borderRadius: 999, background: "var(--surface-muted)", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${Math.max(2, Math.round((pick(it) / max) * 100))}%`, background: "var(--brand)", borderRadius: 999 }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Inline SVG line/area chart (no external libs) — sales over a time axis, payments as a 2nd line.
export function TrendChart({ series }: { series: SeriesPoint[] }) {
  const n = series.length;
  const W = 780, H = 230, L = 52, R = 14, T = 14, B = 28;
  const plotW = W - L - R, plotH = H - T - B;
  const hasPay = series.some((p) => p.payments != null);
  const max = Math.max(1, ...series.map((p) => Math.max(p.sales, hasPay ? (p.payments ?? 0) : 0)));
  const x = (i: number) => L + (n <= 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const y = (v: number) => T + plotH * (1 - v / max);
  const kfmt = (v: number) => { const a = Math.abs(v); return a >= 1e6 ? (v / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M" : a >= 1e3 ? Math.round(v / 1e3) + "K" : String(Math.round(v)); };
  const fmtDate = (s: string) => { const d = new Date(s); return `${d.getDate()}/${d.getMonth() + 1}`; };
  const line = (key: "sales" | "payments") => series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p[key] ?? 0).toFixed(1)}`).join(" ");
  const area = `${line("sales")} L${x(n - 1).toFixed(1)} ${y(0).toFixed(1)} L${x(0).toFixed(1)} ${y(0).toFixed(1)} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const step = Math.ceil(n / 9);
  return (
    <>
      <div style={{ display: "flex", gap: 16, fontSize: 12, color: "var(--ink-muted)", marginBottom: 6 }}>
        <span><span style={{ display: "inline-block", width: 10, height: 10, background: "var(--brand)", borderRadius: 2, marginInlineEnd: 4 }} />מכירות</span>
        {hasPay && <span><span style={{ display: "inline-block", width: 10, height: 2, background: "var(--ok)", verticalAlign: "middle", marginInlineEnd: 4 }} />תשלומים</span>}
      </div>
      <div className="table-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: W, height: "auto" }} role="img" aria-label="מגמת מכירות">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} y1={y(max * t)} x2={W - R} y2={y(max * t)} stroke="var(--border)" strokeDasharray={t ? "3 3" : undefined} />
              <text x={L - 6} y={y(max * t) + 3} textAnchor="end" fontSize="10" fill="var(--ink-muted)">{kfmt(max * t)}</text>
            </g>
          ))}
          <path d={area} fill="var(--brand)" opacity={0.12} />
          <path d={line("sales")} fill="none" stroke="var(--brand)" strokeWidth={2} strokeLinejoin="round" />
          {hasPay && <path d={line("payments")} fill="none" stroke="var(--ok)" strokeWidth={1.5} strokeDasharray="4 3" strokeLinejoin="round" />}
          {series.map((p, i) => (
            <circle key={p.date} cx={x(i)} cy={y(p.sales)} r={2.5} fill="var(--brand)">
              <title>{`${fmtDate(p.date)} · מכירות ${Math.round(p.sales).toLocaleString("he-IL")} ₪${p.payments != null ? ` · תשלומים ${Math.round(p.payments).toLocaleString("he-IL")} ₪` : ""}`}</title>
            </circle>
          ))}
          {series.map((p, i) => (i % step === 0 || i === n - 1) && (
            <text key={"x" + p.date} x={x(i)} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--ink-muted)">{fmtDate(p.date)}</text>
          ))}
        </svg>
      </div>
    </>
  );
}

// KPI tile with an optional delta vs the previous period.
export function Metric({ label, value, prev, cur, money, hint }: { label: string; value: string; prev?: number; cur?: number; money?: boolean; hint?: string }) {
  let delta: { pct: number; up: boolean } | null = null;
  if (prev != null && cur != null && prev !== 0) delta = { pct: Math.round(((cur - prev) / Math.abs(prev)) * 100), up: cur >= prev };
  return (
    <div className="card card-pad" style={{ padding: 14 }}>
      <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 800, color: "var(--brand-strong)", marginTop: 4 }}>{value}{hint && <span style={{ fontSize: 12, fontWeight: 400, color: "var(--ink-muted)", marginInlineStart: 6 }}>{hint}</span>}</div>
      {delta && (
        <div style={{ fontSize: 13, marginTop: 4, color: delta.up ? "var(--ok)" : "var(--danger)" }}>
          {delta.up ? "▲" : "▼"} {Math.abs(delta.pct)}% <span style={{ color: "var(--ink-muted)" }}>מהתקופה הקודמת {money && prev != null ? `(${ils(prev)})` : prev != null ? `(${num(prev)})` : ""}</span>
        </div>
      )}
    </div>
  );
}
