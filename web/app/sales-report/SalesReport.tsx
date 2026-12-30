"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, type SalesReport as Report, type ReportBy, type ReportRow, type ReportSpecialRow, type Stats, type StatMetrics } from "../../lib/bridge";
import { ils, num, Metric, TrendChart, BarList, type BarItem } from "../components/dashboard-charts";
import { canDrillRow, drillQuery } from "./drill";

type Preset = "month" | "quarter" | "year" | "custom";

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function rangeFor(preset: Preset, custom: { from: string; to: string }): { from: string; to: string } {
  const now = new Date();
  const today = iso(now);
  if (preset === "month") return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: today };
  if (preset === "quarter") { const q = Math.floor(now.getMonth() / 3) * 3; return { from: iso(new Date(now.getFullYear(), q, 1)), to: today }; }
  if (preset === "year") return { from: iso(new Date(now.getFullYear(), 0, 1)), to: today };
  return custom;
}

const parse = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
function addMonthsClamp(d: Date, delta: number) {
  const t = new Date(d.getFullYear(), d.getMonth() + delta, 1);
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  t.setDate(Math.min(d.getDate(), last));
  return t;
}
// The PARALLEL previous period for the KPI comparison — same length, ending just before `from`.
function prevRangeFor(preset: Preset, range: { from: string; to: string }): { from: string; to: string } {
  const f = parse(range.from), t = parse(range.to);
  if (preset === "month") return { from: iso(addMonthsClamp(f, -1)), to: iso(addMonthsClamp(t, -1)) };
  if (preset === "quarter") return { from: iso(addMonthsClamp(f, -3)), to: iso(addMonthsClamp(t, -3)) };
  if (preset === "year") return { from: iso(addMonthsClamp(f, -12)), to: iso(addMonthsClamp(t, -12)) };
  const len = Math.round((t.getTime() - f.getTime()) / 864e5); // custom: same length right before
  const pt = addDays(f, -1); const pf = addDays(pt, -len);
  return { from: iso(pf), to: iso(pt) };
}

// item/category are now measured on the real DB and shown. by=item is truncated to rowLimit rows
// on realistic ranges (>1000 items) — the bridge keeps the top rows BY SALES; the truncation
// banner surfaces it and totals stay exact.
const BY_OPTIONS: [ReportBy, string][] = [
  ["agent", "סוכן"], ["customer", "לקוח"], ["item", "פריט"], ["category", "קטגוריה"], ["month", "חודש"],
];
const BY_LABEL: Record<ReportBy, string> = { agent: "סוכן", customer: "לקוח", item: "פריט", category: "קטגוריה", month: "חודש" };

// Map the bridge error (message holds "-> <status> <text>") to a Hebrew line.
function errText(e: unknown): string {
  const m = (e as Error)?.message || "";
  if (/->\s*404/.test(m) || /not found/i.test(m)) return "ה-endpoint של הדוח בגשר עדיין לא פעיל — יוצג כשיעלה.";
  if (/REPORT_BUSY/.test(m) || /->\s*429/.test(m)) return "הדוח עסוק כרגע (מותרת שאילתה אחת בכל רגע) — נסה שוב בעוד רגע.";
  if (/REPORT_TIMEOUT/.test(m) || /->\s*(503|504)/.test(m)) return "הדוח ארך זמן רב מדי — צמצם את הטווח ונסה שוב.";
  if (/->\s*400/.test(m)) return "בקשה לא תקינה (ייתכן טווח ארוך מ-800 יום, או פרמטר שגוי).";
  return "שגיאה בטעינת הדוח — ייתכן שהגשר לא מחובר.";
}

// CSV-injection guard. Numbers pass through as-is so a spreadsheet can sum them (a negative
// net must stay numeric). Only STRINGS are neutralized: a leading = + - @ (even after
// whitespace) or a leading tab/CR is prefixed with a single quote. Quote-wrap on , " CR LF.
function csvCell(v: string | number): string {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = v == null ? "" : String(v);
  if (/^\s*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

// Whether a breakdown is drillable at all (per-row eligibility is canDrillRow — e.g. agent 0 is not).
const canDrill = (by: ReportBy) => by === "agent" || by === "customer";

export default function SalesReport() {
  const [preset, setPreset] = useState<Preset>("month");
  const [custom, setCustom] = useState({ from: iso(new Date(Date.now() - 30 * 864e5)), to: iso(new Date()) });
  const [by, setBy] = useState<ReportBy>("customer");
  const [central, setCentral] = useState(true);
  const [compare, setCompare] = useState(false);
  const [metric, setMetric] = useState<"value" | "qty">("value");

  const [data, setData] = useState<Report | null>(null);
  const [stats, setStats] = useState<(Stats & { previous?: StatMetrics }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const [drill, setDrill] = useState<{ by: ReportBy; key: string | number; name: string; rowNet: number; wasCentral: boolean } | null>(null);

  // Only the newest request may update state — a fast switch between breakdowns must never
  // show an older response under the new heading. (Aborting in the browser does NOT stop the
  // bridge query — there is a single queue for everyone — so we guard by sequence.)
  const reqSeq = useRef(0);

  const range = useMemo(() => rangeFor(preset, custom), [preset, custom]);

  // The exact query behind the currently-displayed report, so "רענן" re-sends THAT (not the
  // live controls, which can change in custom mode before refresh). preset is kept so the
  // previous-period comparison is computed against the right unit on refresh.
  const lastQ = useRef<{ from: string; to: string; by: ReportBy; central: boolean; preset: Preset } | null>(null);

  const load = useCallback(async (q: { from: string; to: string; by: ReportBy; central: boolean; preset: Preset; compare: boolean; fresh?: boolean }) => {
    const id = ++reqSeq.current;
    setLoading(true); setErr(""); setStats(null);
    let reportOk = false;
    try {
      const r = await bridge.reportSales({
        from: q.from, to: q.to, by: q.by, scope: "all",
        central: q.by === "customer" ? q.central : undefined,
        fresh: q.fresh,
      });
      if (id !== reqSeq.current) return; // a newer request superseded this one
      lastQ.current = { from: q.from, to: q.to, by: q.by, central: q.central, preset: q.preset };
      setData(r); reportOk = true;
    } catch (e) {
      if (id !== reqSeq.current) return;
      setErr(errText(e)); setData(null);
    } finally {
      if (id === reqSeq.current) setLoading(false);
    }
    if (!reportOk) return;
    // Stats is SECONDARY and starts only AFTER the report returns: an uncached /stats runs ~9
    // parallel queries outside the report's queue, and comparison doubles it. It supplies only
    // active-customers, the trend series and the previous-period figures (the headline KPI
    // numbers come from the report's own totals, so "רענן" can't make tiles and table disagree).
    try {
      if (id !== reqSeq.current) return; // a newer request superseded this one — don't query /stats
      const primary = await bridge.stats({ scope: "all", central: true, from: q.from, to: q.to });
      let previous: StatMetrics | undefined;
      if (q.compare) {
        if (id !== reqSeq.current) return; // don't run the comparison's ~9 queries for a stale request
        const pr = prevRangeFor(q.preset, { from: q.from, to: q.to });
        const p = await bridge.stats({ scope: "all", central: true, from: pr.from, to: pr.to });
        previous = { sales: p.sales, returns: p.returns, ordersCount: p.ordersCount, payments: p.payments, activeCustomers: p.activeCustomers };
      }
      if (id === reqSeq.current) setStats({ ...primary, previous });
    } catch { /* stats is optional — tiles still render from the report totals */ }
  }, []);

  // Preset ranges auto-load. A custom range loads ONLY on "הצג" (one bridge slot — don't fire
  // on every keystroke in the date fields, and don't auto-fire when switching by/central while custom).
  useEffect(() => {
    if (preset === "custom") return;
    void load({ from: range.from, to: range.to, by, central, preset, compare });
  }, [preset, by, central, compare, range.from, range.to, load]);

  function validateCustom(): string {
    if (!custom.from || !custom.to) return "יש לבחור תאריך התחלה וגם תאריך סיום.";
    if (custom.from > custom.to) return "תאריך ההתחלה מאוחר מתאריך הסיום.";
    const days = Math.round((Date.parse(custom.to) - Date.parse(custom.from)) / 864e5) + 1;
    if (days > 800) return "הטווח ארוך מ-800 יום — צמצם אותו.";
    return "";
  }

  const showCustom = () => {
    const v = validateCustom();
    if (v) { setErr(v); setData(null); setStats(null); return; }
    void load({ from: custom.from, to: custom.to, by, central, preset: "custom", compare });
  };

  // A totals mismatch (or rows not summing to totals) means the figures may be untrustworthy:
  // block export and offer a fresh re-read. Most often benign — a document written between the
  // bridge's two sequential, un-snapshotted queries (both ranges include today), cached 60s —
  // so refresh (fresh=1) usually clears it. null = N/A.
  const statsMismatch = data?.checks?.totalsMatchStats === false || data?.checks?.rowsSumToTotals === false;

  const refresh = useCallback(() => {
    if (lastQ.current) void load({ ...lastQ.current, compare, fresh: true });
  }, [load, compare]);

  const exportCsv = useCallback(() => {
    if (!data || loading || statsMismatch) return;
    const head = ["מפתח", "שם", "מכירות נטו", "זיכויים", "נטו", "כולל מעמ (לפני החזרות)", "יח' מכירה", "יח' החזרה", "הזמנות", "חשבוניות"];
    const line = (key: string, name: string, r: Partial<ReportRow>) =>
      [key, name, r.salesNet, r.returnsNet, r.net, r.salesGross, r.qty, r.returnsQty, r.ordersCount, r.invoicesCount]
        .map((c) => csvCell(c as string | number)).join(",");
    const lines = [head.map(csvCell).join(",")];
    for (const r of data.rows) lines.push(line(r.key, r.name, r));
    for (const s of data.special ?? []) lines.push(line(s.key, s.name, s));
    lines.push(line("", "סה\"כ", data.totals));
    // A truncated/flagged export must not look complete.
    if (data.truncated) lines.push(csvCell(`הערה: מוצגות ${data.rowLimit} השורות המובילות במכירות בלבד; הסה"כ מחושב על כל הנתונים.`));
    if (data.reconciliation?.warn) lines.push(csvCell(`אזהרת התאמה: ${data.reconciliation.unexplainedPct.toFixed(2)}% מהמכירות לא מוסברים בפירוק.`));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `sales-report_${data.by}_${data.period.from}_${data.period.to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [data, loading, statsMismatch]);

  const presets: [Preset, string][] = [["month", "החודש"], ["quarter", "הרבעון"], ["year", "השנה"], ["custom", "טווח"]];

  // Heading/table/filename are driven by the LOADED response, not the live controls.
  const shown = data ? { by: data.by, from: data.period.from, to: data.period.to } : { by, from: range.from, to: range.to };

  // Top rows for the breakdown bar chart (the full table is below). Sort by the active metric
  // and cap the number of bars so a 1000-row item breakdown doesn't render 1000 bars. Note the
  // bridge already truncates by=item to the top rows BY SALES, so a cheap high-qty item may be
  // absent from the data entirely when truncated.
  const barItems: BarItem[] = useMemo(() => {
    if (!data) return [];
    const byMetric = (r: ReportRow) => (metric === "qty" ? r.qty : r.net);
    return [...data.rows]
      .sort((a, b) => byMetric(b) - byMetric(a))
      .slice(0, 20)
      .map((r) => ({ id: r.key, label: r.name, sub: data.by !== "month" && r.key ? `(${r.key})` : undefined, value: r.net, qty: r.qty, noPick: !canDrillRow(data.by, r.key) }));
  }, [data, metric]);

  const openDrill = useCallback((row: { key: string | number; name: string; net: number }) => {
    if (!data || !canDrillRow(data.by, row.key)) return;
    // Record whether the LOADED report used central rollup (not the live toggle), so the modal
    // can correctly attribute a coverage gap to rolled-up branches vs a mid-load change.
    setDrill({ by: data.by, key: row.key, name: row.name, rowNet: row.net, wasCentral: data.by === "customer" && !!lastQ.current?.central });
  }, [data]);

  const avgCur = data && data.totals.ordersCount ? data.totals.salesNet / data.totals.ordersCount : 0;

  return (
    <>
      <h1>דוח מכר</h1>
      <p style={{ color: "var(--ink-muted)", fontSize: 14, marginTop: 2 }}>
        לפי {BY_LABEL[shown.by]} · {shown.from} — {shown.to}
      </p>

      {/* controls */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "12px 0" }}>
        {presets.map(([p, label]) => (
          <button key={p} onClick={() => setPreset(p)} className="btn btn-sm"
            style={{ background: preset === p ? "var(--brand)" : "var(--surface)", color: preset === p ? "#fff" : "var(--brand)", border: "1px solid var(--brand)" }}>
            {label}
          </button>
        ))}
        {preset === "custom" && (
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input type="date" value={custom.from} max={custom.to} onChange={(e) => setCustom({ ...custom, from: e.target.value })} className="input" style={{ width: 150 }} />
            <span>—</span>
            <input type="date" value={custom.to} min={custom.from} onChange={(e) => setCustom({ ...custom, to: e.target.value })} className="input" style={{ width: 150 }} />
            <button onClick={showCustom} disabled={loading} className="btn btn-sm"
              style={{ background: "var(--brand)", color: "#fff", border: "1px solid var(--brand)" }}>הצג</button>
          </span>
        )}
        <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 14, marginInlineStart: "auto" }}>
          <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} /> השוואה לתקופה קודמת
          {preset === "custom" ? <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>(יחול ב״הצג״)</span> : null}
        </label>
      </div>

      {/* breakdown selector — kept OUTSIDE the data block so you can switch away from a
          breakdown that failed (e.g. item 429/timeout) without reloading the page. */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <span style={{ fontSize: 14, color: "var(--ink-muted)" }}>פילוח לפי:</span>
        <div style={{ display: "inline-flex", border: "1px solid var(--brand)", borderRadius: 999, overflow: "hidden" }}>
          {BY_OPTIONS.map(([b, label]) => (
            <button key={b} onClick={() => setBy(b)}
              style={{ border: 0, padding: "5px 14px", cursor: "pointer", fontSize: 13, background: by === b ? "var(--brand)" : "var(--surface)", color: by === b ? "#fff" : "var(--brand)" }}>
              {label}
            </button>
          ))}
        </div>
        {by === "customer" && (
          <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            <input type="checkbox" checked={central} onChange={(e) => setCentral(e.target.checked)} /> גלגול לחשבון מרכז
          </label>
        )}
        <div style={{ display: "inline-flex", border: "1px solid var(--brand)", borderRadius: 999, overflow: "hidden" }}>
          {([["value", "סכום ₪"], ["qty", "כמות"]] as const).map(([m, label]) => (
            <button key={m} onClick={() => setMetric(m)}
              style={{ border: 0, padding: "5px 12px", cursor: "pointer", fontSize: 13, background: metric === m ? "var(--brand)" : "var(--surface)", color: metric === m ? "#fff" : "var(--brand)" }}>
              {label}
            </button>
          ))}
        </div>
        <button onClick={exportCsv} disabled={!data || loading || statsMismatch} className="btn btn-sm" style={{ marginInlineStart: "auto" }}>ייצוא CSV</button>
      </div>

      {err && <p className="chip chip-warn" style={{ display: "block", padding: 12 }}>{err}</p>}
      {loading && <p>טוען…</p>}

      {data && !loading && (
        <>
          {/* KPI tiles — headline numbers come from the REPORT totals so they can't drift from the
              table; comparison/active-customers come from /stats when it arrives. */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 10, marginBottom: 12 }}>
            <Metric label="מכירות (נטו)" value={ils(data.totals.salesNet)} cur={data.totals.salesNet} prev={compare ? stats?.previous?.sales : undefined} money />
            <Metric label="זיכויים" value={ils(data.totals.returnsNet)} cur={data.totals.returnsNet} prev={compare ? stats?.previous?.returns : undefined} money />
            <Metric label="נטו" value={ils(data.totals.net)} cur={data.totals.net} prev={compare && stats?.previous ? stats.previous.sales - (stats.previous.returns ?? 0) : undefined} money />
            <Metric label="הזמנות" value={num(data.totals.ordersCount)} cur={data.totals.ordersCount} prev={compare ? stats?.previous?.ordersCount : undefined} />
            <Metric label="ממוצע הזמנה" value={ils(avgCur)} cur={avgCur} prev={compare && stats?.previous?.ordersCount ? stats.previous.sales / stats.previous.ordersCount : undefined} money />
            {stats?.activeCustomers != null && <Metric label="לקוחות פעילים" value={num(stats.activeCustomers)} cur={stats.activeCustomers} prev={compare ? stats.previous?.activeCustomers : undefined} />}
          </div>

          {/* sales trend (from /stats; absent until it arrives / if it failed) */}
          {stats?.series && stats.series.length > 1 && (
            <div className="card card-pad" style={{ marginBottom: 14 }}>
              <h3 style={{ color: "var(--brand-strong)", margin: "0 0 8px" }}>מגמת מכירות</h3>
              <TrendChart series={stats.series} />
            </div>
          )}

          {statsMismatch && (
            <div className="chip chip-danger" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: 12, marginBottom: 10, fontWeight: 700 }}>
              <span>⚠ ייתכן שנרשם מסמך בזמן הטעינה — רעננו. אם זה חוזר, דווחו. (הייצוא חסום עד שהמספרים יתאמו.)</span>
              <button onClick={refresh} disabled={loading} className="btn btn-sm"
                style={{ background: "#fff", color: "var(--brand)", border: "1px solid var(--brand)" }}>רענן</button>
            </div>
          )}
          {data.truncated && (
            <p className="chip chip-warn" style={{ display: "block", padding: 10, marginBottom: 10 }}>
              מוצגות {data.rowLimit.toLocaleString("he-IL")} השורות המובילות במכירות — קיימות עוד. צמצם את הטווח כדי לראות את הכל. (הסיכומים למטה הם על כל הנתונים.)
            </p>
          )}
          {data.reconciliation?.warn && (
            <p className="chip chip-warn" style={{ display: "block", padding: 10, marginBottom: 10 }}>
              אזהרת התאמה: {(data.reconciliation.unexplainedPct).toFixed(2)}% מהמכירות לא מוסברים בפירוק — ייתכן שהמספרים ברמת הפריט/קטגוריה לא מדויקים. דווח למנהל המערכת.
            </p>
          )}

          {/* breakdown bar chart (top 20 of the full table below); click a bar to drill into items */}
          {barItems.length > 0 && (
            <div className="card card-pad" style={{ marginBottom: 14 }}>
              <h3 style={{ color: "var(--brand-strong)", margin: "0 0 10px" }}>
                פילוח לפי {BY_LABEL[shown.by]}
                <span style={{ fontSize: 12, fontWeight: 400, color: "var(--ink-muted)" }}>
                  {" · "}{barItems.length} מובילים{metric === "qty" && data.truncated ? " (נבחרו לפי מכירות)" : ""}
                  {data.truncated ? ` מתוך ${data.rowLimit.toLocaleString("he-IL")} השורות המובילות במכירות`
                    : data.rows.length > barItems.length ? ` מתוך ${data.rows.length.toLocaleString("he-IL")}` : ""}
                </span>
              </h3>
              <BarList title="" metric={metric} qtyLabel="יחידות" items={barItems}
                onPick={canDrill(shown.by) ? (it) => { if (it.id) openDrill({ key: it.id, name: it.label, net: it.value }); } : undefined}
                pickHint={canDrill(shown.by) ? "לחצו לפירוט הפריטים" : undefined} />
            </div>
          )}

          <ReportTable by={shown.by} rows={data.rows} special={data.special} totals={data.totals}
            onPick={canDrill(shown.by) ? openDrill : undefined} />

          <p style={{ color: "var(--ink-muted)", fontSize: 12, marginTop: 8 }}>
            * “כולל מע״מ” = מכירות כולל מע״מ ולפני החזרות — אינו בר-השוואה לעמודת ה״נטו״.
          </p>
        </>
      )}

      {drill && data && (
        <DrillModal entity={drill} period={{ from: data.period.from, to: data.period.to }} onClose={() => setDrill(null)} />
      )}
    </>
  );
}

// Item breakdown for a single agent/customer, in a modal. Read-only; it shares the single
// bridge report queue with everything else, so it can briefly wait behind another report.
function DrillModal({ entity, period, onClose }: {
  entity: { by: ReportBy; key: string | number; name: string; rowNet: number; wasCentral: boolean };
  period: { from: string; to: string };
  onClose: () => void;
}) {
  const [rep, setRep] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [metric, setMetric] = useState<"value" | "qty">("value");

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [onClose]);

  useEffect(() => {
    let live = true;
    setLoading(true); setErr("");
    bridge.reportSales(drillQuery(entity.by, entity.key, period))
      .then((r) => { if (live) setRep(r); })
      .catch((e) => { if (live) setErr(errText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [entity, period.from, period.to]);

  const items: BarItem[] = useMemo(() => {
    if (!rep) return [];
    const byMetric = (r: ReportRow) => (metric === "qty" ? r.qty : r.net);
    return [...rep.rows].sort((a, b) => byMetric(b) - byMetric(a)).slice(0, 25)
      .map((r) => ({ label: r.name, sub: r.key ? `(${r.key})` : undefined, value: r.net, qty: r.qty }));
  }, [rep, metric]);

  // Coverage: the drilled item total may differ from the clicked row. For a customer loaded WITH
  // central rollup, the cause is rolled-up branches the by=item filter misses; otherwise (agent,
  // or customer without rollup) the cause is a document written between the two loads. ils rounds
  // to shekels, so only flag a gap of at least ₪1, and use the signed difference's magnitude.
  const gap = rep ? entity.rowNet - rep.totals.net : 0;
  const showGap = rep != null && Math.abs(gap) >= 1;
  const mismatch = rep?.checks?.totalsMatchStats === false || rep?.checks?.rowsSumToTotals === false;

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: 20, zIndex: 50, overflowY: "auto" }}>
      <div onClick={(e) => e.stopPropagation()} className="card card-pad" style={{ width: "min(680px,100%)", marginTop: 40, maxHeight: "85vh", overflowY: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <h2 style={{ margin: 0, fontSize: 18 }}>פריטים · {entity.name} <span style={{ fontSize: 13, fontWeight: 400, color: "var(--ink-muted)" }}>({BY_LABEL[entity.by]} {entity.key})</span></h2>
          <button onClick={onClose} className="btn btn-sm" style={{ marginInlineStart: "auto" }}>סגור</button>
        </div>
        <p style={{ color: "var(--ink-muted)", fontSize: 13, marginTop: 0 }}>{period.from} — {period.to}</p>
        {loading && <p>טוען…</p>}
        {err && <p className="chip chip-warn" style={{ display: "block", padding: 10 }}>{err}</p>}
        {rep && !loading && (
          <>
            {mismatch && (
              <p className="chip chip-danger" style={{ display: "block", padding: 8, fontSize: 12, fontWeight: 700 }}>
                ⚠ ייתכן שנרשם מסמך בזמן הטעינה — המספרים כאן עשויים לא להיות עדכניים.
              </p>
            )}
            {rep.reconciliation?.warn && (
              <p className="chip chip-warn" style={{ display: "block", padding: 8, fontSize: 12 }}>
                אזהרת התאמה: {rep.reconciliation.unexplainedPct.toFixed(2)}% מהמכירות לא מוסברים בפירוק.
              </p>
            )}
            {showGap && (entity.by === "customer" && entity.wasCentral ? (
              <p className="chip chip-warn" style={{ display: "block", padding: 8, fontSize: 12 }}>
                הפירוט כולל {ils(rep.totals.net)} מתוך {ils(entity.rowNet)}. היתר בסניפים של חשבון המרכז (אינם נכללים בפירוט ברמת הפריט).
              </p>
            ) : (
              <p className="chip chip-warn" style={{ display: "block", padding: 8, fontSize: 12 }}>
                המספרים השתנו מאז טעינת הדוח (הפרש של {ils(Math.abs(gap))}) — רעננו את הדוח לקבלת פירוט תואם.
              </p>
            ))}
            <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "8px 0", flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, color: "var(--ink-muted)" }}>נטו: <b>{ils(rep.totals.net)}</b> · יח׳: <b>{num(rep.totals.qty)}</b></span>
              <div style={{ display: "inline-flex", border: "1px solid var(--brand)", borderRadius: 999, overflow: "hidden", marginInlineStart: "auto" }}>
                {([["value", "סכום ₪"], ["qty", "כמות"]] as const).map(([m, label]) => (
                  <button key={m} onClick={() => setMetric(m)}
                    style={{ border: 0, padding: "4px 12px", cursor: "pointer", fontSize: 13, background: metric === m ? "var(--brand)" : "var(--surface)", color: metric === m ? "#fff" : "var(--brand)" }}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {rep.truncated && (
              <p className="chip chip-warn" style={{ display: "block", padding: 8, fontSize: 12 }}>
                מוצגים הפריטים המובילים במכירות; קיימים יותר מ-{rep.rowLimit.toLocaleString("he-IL")} פריטים.
              </p>
            )}
            {items.length === 0 ? <p style={{ color: "var(--ink-muted)" }}>אין פריטים בטווח זה.</p>
              : <BarList title="" metric={metric} qtyLabel="יחידות" items={items} />}
            <p style={{ color: "var(--ink-muted)", fontSize: 12, marginTop: 8 }}>
              ה״נטו״ למעלה כולל משלוח ו״לא משויך״ — הפריטים לבדם אינם מסתכמים אליו.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function ReportTable({ by, rows, special, totals, onPick }: {
  by: ReportBy; rows: ReportRow[]; special?: ReportSpecialRow[]; totals: Report["totals"];
  onPick?: (row: { key: string | number; name: string; net: number }) => void;
}) {
  const keyHead = by === "month" ? "חודש" : by === "agent" ? "סוכן" : by === "customer" ? "לקוח" : by === "item" ? "פריט" : "קטגוריה";
  return (
    <div className="table-wrap">
      <table className="table" style={{ width: "100%", fontSize: 13 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "start" }}>{keyHead}</th>
            <th>מכירות (נטו)</th>
            <th>זיכויים</th>
            <th>נטו</th>
            <th>כולל מע״מ*</th>
            <th>יח׳ מכירה</th>
            <th>יח׳ החזרה</th>
            <th>הזמנות</th>
            <th>חשבוניות</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={9} style={{ textAlign: "center", color: "var(--ink-muted)", padding: 16 }}>אין נתונים בטווח זה</td></tr>
          )}
          {rows.map((r) => {
            const clickable = !!onPick && canDrillRow(by, r.key);
            return (
              <tr key={r.key} onClick={clickable ? () => onPick!({ key: r.key, name: r.name, net: r.net }) : undefined}
                title={clickable ? "לחצו לפירוט הפריטים" : undefined} style={clickable ? { cursor: "pointer" } : undefined}>
                <td style={{ textAlign: "start" }}>{r.name}{r.key && by !== "month" ? <span style={{ color: "var(--ink-muted)" }}> ({r.key})</span> : null}</td>
                <td>{ils(r.salesNet)}</td>
                <td>{ils(r.returnsNet)}</td>
                <td><b>{ils(r.net)}</b></td>
                <td style={{ color: "var(--ink-muted)" }}>{ils(r.salesGross)}</td>
                <td>{num(r.qty)}</td>
                <td>{num(r.returnsQty)}</td>
                <td>{num(r.ordersCount)}</td>
                <td>{num(r.invoicesCount)}</td>
              </tr>
            );
          })}
          {(special ?? []).map((s) => (
            <tr key={s.key} style={{ background: "var(--surface-muted)" }}>
              <td style={{ textAlign: "start", fontStyle: "italic" }}>{s.name}</td>
              <td>{ils(s.salesNet)}</td>
              <td>{ils(s.returnsNet)}</td>
              <td><b>{ils(s.net)}</b></td>
              <td style={{ color: "var(--ink-muted)" }}>{ils(s.salesGross)}</td>
              <td colSpan={4} style={{ color: "var(--ink-muted)" }}>—</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr style={{ borderTop: "2px solid var(--brand)", fontWeight: 800 }}>
            <td style={{ textAlign: "start" }}>סה״כ</td>
            <td>{ils(totals.salesNet)}</td>
            <td>{ils(totals.returnsNet)}</td>
            <td>{ils(totals.net)}</td>
            <td style={{ color: "var(--ink-muted)" }}>{ils(totals.salesGross)}</td>
            <td>{num(totals.qty)}</td>
            <td>{num(totals.returnsQty)}</td>
            <td>{num(totals.ordersCount)}</td>
            <td>{num(totals.invoicesCount)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
