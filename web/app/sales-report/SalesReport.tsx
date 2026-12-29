"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, type SalesReport as Report, type ReportBy, type ReportRow, type ReportSpecialRow } from "../../lib/bridge";

type Preset = "month" | "quarter" | "year" | "custom";

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const ils = (n: number | undefined) => (n == null ? "—" : `${Math.round(n).toLocaleString("he-IL")} ₪`);
const num = (n: number | undefined) => (n == null ? "—" : n.toLocaleString("he-IL"));

function rangeFor(preset: Preset, custom: { from: string; to: string }): { from: string; to: string } {
  const now = new Date();
  const today = iso(now);
  if (preset === "month") return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: today };
  if (preset === "quarter") { const q = Math.floor(now.getMonth() / 3) * 3; return { from: iso(new Date(now.getFullYear(), q, 1)), to: today }; }
  if (preset === "year") return { from: iso(new Date(now.getFullYear(), 0, 1)), to: today };
  return custom;
}

// item/category are hidden until measured on the real DB (gate condition) — re-added in a
// separate commit after measurement. BY_LABEL keeps every key so a server-sent by still renders.
const BY_OPTIONS: [ReportBy, string][] = [
  ["agent", "סוכן"], ["customer", "לקוח"], ["month", "חודש"],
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

export default function SalesReport() {
  const [preset, setPreset] = useState<Preset>("month");
  const [custom, setCustom] = useState({ from: iso(new Date(Date.now() - 30 * 864e5)), to: iso(new Date()) });
  const [by, setBy] = useState<ReportBy>("customer");
  const [central, setCentral] = useState(true);

  const [data, setData] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  // Only the newest request may update state — a fast switch between breakdowns must never
  // show an older response under the new heading. (Aborting in the browser does NOT stop the
  // bridge query, which has a single slot, so we guard by sequence rather than relying on abort.)
  const reqSeq = useRef(0);

  const range = useMemo(() => rangeFor(preset, custom), [preset, custom]);

  // The exact query behind the currently-displayed report, so "רענן" re-sends THAT (not the
  // live controls, which can change in custom mode before the user clicks refresh).
  const lastQ = useRef<{ from: string; to: string; by: ReportBy; central: boolean } | null>(null);

  const load = useCallback(async (q: { from: string; to: string; by: ReportBy; central: boolean; fresh?: boolean }) => {
    const id = ++reqSeq.current;
    setLoading(true); setErr("");
    try {
      const r = await bridge.reportSales({
        from: q.from, to: q.to, by: q.by, scope: "all",
        central: q.by === "customer" ? q.central : undefined,
        fresh: q.fresh,
      });
      if (id !== reqSeq.current) return; // a newer request superseded this one
      lastQ.current = { from: q.from, to: q.to, by: q.by, central: q.central };
      setData(r);
    } catch (e) {
      if (id !== reqSeq.current) return;
      setErr(errText(e));
      setData(null);
    } finally {
      if (id === reqSeq.current) setLoading(false);
    }
  }, []);

  // Preset ranges auto-load. A custom range loads ONLY on "הצג" (one bridge slot — don't fire
  // on every keystroke in the date fields, and don't auto-fire when switching by/central while custom).
  useEffect(() => {
    if (preset === "custom") return;
    void load({ from: range.from, to: range.to, by, central });
  }, [preset, by, central, range.from, range.to, load]);

  function validateCustom(): string {
    if (!custom.from || !custom.to) return "יש לבחור תאריך התחלה וגם תאריך סיום.";
    if (custom.from > custom.to) return "תאריך ההתחלה מאוחר מתאריך הסיום.";
    const days = Math.round((Date.parse(custom.to) - Date.parse(custom.from)) / 864e5) + 1;
    if (days > 800) return "הטווח ארוך מ-800 יום — צמצם אותו.";
    return "";
  }

  const showCustom = () => {
    const v = validateCustom();
    if (v) { setErr(v); setData(null); return; }
    void load({ from: custom.from, to: custom.to, by, central });
  };

  // A totals mismatch (or rows not summing to totals) means the figures may be untrustworthy:
  // block export and offer a fresh re-read. Most often it is benign — a document was written
  // between the bridge's two sequential, un-snapshotted queries (both ranges include today),
  // and the result was cached for 60s — so refresh (fresh=1) usually clears it. null = N/A.
  const statsMismatch = data?.checks?.totalsMatchStats === false || data?.checks?.rowsSumToTotals === false;

  const refresh = useCallback(() => {
    if (lastQ.current) void load({ ...lastQ.current, fresh: true });
  }, [load]);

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
    if (data.truncated) lines.push(csvCell(`הערה: מוצגות ${data.rowLimit} השורות הראשונות בלבד; הסה"כ מחושב על כל הנתונים.`));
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
      </div>

      {/* breakdown selector */}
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
        <button onClick={exportCsv} disabled={!data || loading || statsMismatch} className="btn btn-sm" style={{ marginInlineStart: "auto" }}>ייצוא CSV</button>
      </div>

      {err && <p className="chip chip-warn" style={{ display: "block", padding: 12 }}>{err}</p>}
      {loading && <p>טוען…</p>}

      {data && !loading && (
        <>
          {statsMismatch && (
            <div className="chip chip-danger" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: 12, marginBottom: 10, fontWeight: 700 }}>
              <span>⚠ ייתכן שנרשם מסמך בזמן הטעינה — רעננו. אם זה חוזר, דווחו. (הייצוא חסום עד שהמספרים יתאמו.)</span>
              <button onClick={refresh} disabled={loading} className="btn btn-sm"
                style={{ background: "#fff", color: "var(--brand)", border: "1px solid var(--brand)" }}>רענן</button>
            </div>
          )}
          {data.truncated && (
            <p className="chip chip-warn" style={{ display: "block", padding: 10, marginBottom: 10 }}>
              מוצגים {data.rowLimit.toLocaleString("he-IL")} השורות הראשונות — קיימות עוד. צמצם את הטווח כדי לראות את הכל. (הסיכומים למטה הם על כל הנתונים.)
            </p>
          )}
          {data.reconciliation?.warn && (
            <p className="chip chip-warn" style={{ display: "block", padding: 10, marginBottom: 10 }}>
              אזהרת התאמה: {(data.reconciliation.unexplainedPct).toFixed(2)}% מהמכירות לא מוסברים בפירוק — ייתכן שהמספרים ברמת הפריט/קטגוריה לא מדויקים. דווח למנהל המערכת.
            </p>
          )}

          <ReportTable by={shown.by} rows={data.rows} special={data.special} totals={data.totals} />

          <p style={{ color: "var(--ink-muted)", fontSize: 12, marginTop: 8 }}>
            * “כולל מע״מ” = מכירות כולל מע״מ ולפני החזרות — אינו בר-השוואה לעמודת ה״נטו״.
          </p>
        </>
      )}
    </>
  );
}

function ReportTable({ by, rows, special, totals }: {
  by: ReportBy; rows: ReportRow[]; special?: ReportSpecialRow[]; totals: Report["totals"];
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
          {rows.map((r) => (
            <tr key={r.key}>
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
          ))}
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
