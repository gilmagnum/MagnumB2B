"use client";
import { Fragment, useCallback, useEffect, useState } from "react";
import { bridge, type Document, type DocumentDetail } from "../../lib/bridge";
import { supabaseBrowser } from "../../lib/supabase/browser";
import { exportExcel, exportPdf } from "../../lib/docExport";
import { fetchImages } from "../../lib/images";
import { useOrderContext } from "../../lib/useOrderContext";
import { managerOrAbove } from "../../lib/roles";
import AppOrdersList from "../components/AppOrdersList";
import PickingLogsList from "../components/PickingLogsList";

// Documents screen. Admin sees ALL; an agent sees only their customers'. A "+" per
// row expands the document's lines (with product images) inline. When a customer is
// entered, the list auto-filters to them.
export default function DocumentsPage() {
  const { ctx } = useOrderContext();
  const [role, setRole] = useState<string>("");
  const [agentId, setAgentId] = useState<number | null>(null);
  const [docs, setDocs] = useState<Document[]>([]);
  const [status, setStatus] = useState("all");
  const [docType, setDocType] = useState("all");
  const [q, setQ] = useState("");
  const [onlyCustomer, setOnlyCustomer] = useState(true);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [busyExport, setBusyExport] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [detail, setDetail] = useState<Record<number, DocumentDetail>>({});
  const [images, setImages] = useState<Record<string, string>>({});
  const [loadingId, setLoadingId] = useState<number | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [tab, setTab] = useState<"hash" | "app" | "picks">("hash");
  const [datePreset, setDatePreset] = useState<DatePreset>("month");
  const [dateCustom, setDateCustom] = useState({ from: isoDay(new Date(Date.now() - 30 * 864e5)), to: isoDay(new Date()) });

  // Inside a customer: show their open balance (best-effort; hidden if the bridge endpoint isn't up).
  useEffect(() => {
    if (!(ctx && onlyCustomer)) { setBalance(null); return; }
    let alive = true;
    bridge.balance(ctx.accountKey).then((r) => { if (alive) setBalance(r.balance); }).catch(() => { if (alive) setBalance(null); });
    return () => { alive = false; };
  }, [ctx, onlyCustomer]);

  // Load a document's lines + images once; cache them.
  const ensureDetail = async (stockId: number): Promise<DocumentDetail | null> => {
    if (detail[stockId]) return detail[stockId];
    setLoadingId(stockId);
    try {
      const d = await bridge.document(stockId);
      const imgs = await fetchImages((d.lines ?? []).map((l) => l.itemkey));
      setDetail((m) => ({ ...m, [stockId]: d }));
      setImages((m) => ({ ...m, ...imgs }));
      return d;
    } catch {
      return null;
    } finally {
      setLoadingId(null);
    }
  };

  const toggleExpand = async (stockId: number) => {
    const next = new Set(expanded);
    if (next.has(stockId)) { next.delete(stockId); setExpanded(next); return; }
    const d = await ensureDetail(stockId);
    if (!d) { alert("לא ניתן לטעון את שורות המסמך (ייתכן שהגשר עדיין לא מחובר)."); return; }
    next.add(stockId); setExpanded(next);
  };

  const doExport = async (stockId: number, kind: "pdf" | "excel") => {
    setBusyExport(stockId);
    try {
      const d = await ensureDetail(stockId);
      if (!d) { alert("לא ניתן לטעון את פרטי המסמך."); return; }
      const imgs = await fetchImages((d.lines ?? []).map((l) => l.itemkey));
      if (kind === "pdf") exportPdf(d, imgs); else await exportExcel(d, imgs);
    } finally {
      setBusyExport(null);
    }
  };

  useEffect(() => {
    (async () => {
      const supabase = supabaseBrowser();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) { setErr("יש להתחבר מחדש"); setLoading(false); return; }
      const { data: prof } = await supabase.from("profiles").select("role, agent_id").eq("id", user.id).single();
      setRole(prof?.role ?? "");
      setAgentId(managerOrAbove(prof?.role) ? 0 : (prof?.agent_id ?? null));
    })();
  }, []);

  const load = useCallback(async () => {
    if (agentId == null) { setLoading(false); if (role && !managerOrAbove(role)) setErr("למשתמש לא משויך קוד סוכן"); return; }
    setLoading(true); setErr(""); setExpanded(new Set());
    // Inside a customer, scope on the server with the EXACT account (covers orders AND receipts);
    // otherwise q is a free-text name/number search. Previously the account key was sent as q (LIKE),
    // which let other customers' receipts/orders leak in under a wide range ("הכל").
    const inCustomer = !!(ctx && onlyCustomer);
    const r = dateRangeFor(datePreset, dateCustom); // server-side date filter when the bridge supports it
    try {
      setDocs(await bridge.documents(agentId, {
        status: status === "all" ? undefined : status,
        account: inCustomer ? ctx!.accountKey : undefined,
        q: inCustomer ? undefined : (q.trim() || undefined),
        limit: 200, from: r?.from, to: r?.to,
      }));
    } catch {
      setErr("הגשר עדיין לא מחובר — רשימת המסמכים תיטען כשהגשר יעלה.");
      setDocs([]);
    } finally {
      setLoading(false);
    }
  }, [agentId, role, status, q, ctx, onlyCustomer, datePreset, dateCustom]);

  useEffect(() => { void load(); }, [agentId, status, onlyCustomer, datePreset, dateCustom]); // eslint-disable-line react-hooks/exhaustive-deps

  const colCount = (ctx && onlyCustomer) ? 8 : 9;
  // Inside a customer the bridge already scopes by exact account; keep this as a client-side
  // safety net (trim-tolerant, since Hashavshevet account keys can be space-padded).
  const byCustomer = (ctx && onlyCustomer) ? docs.filter((d) => String(d.accountKey).trim() === String(ctx.accountKey).trim()) : docs;
  // Date range filter (client-side; default "this month").
  const dr = dateRangeFor(datePreset, dateCustom);
  const dated = dr ? byCustomer.filter((d) => d.date && d.date.slice(0, 10) >= dr.from && d.date.slice(0, 10) <= dr.to) : byCustomer;
  // Document-type options for the filter — the distinct types present (regardless of date/status),
  // so the dropdown stays stable as the other filters change.
  const docTypes = Array.from(new Set(byCustomer.map((d) => d.docTypeName).filter(Boolean) as string[]))
    .sort((a, b) => a.localeCompare(b, "he"));
  const byType = docType === "all" ? dated : dated.filter((d) => (d.docTypeName || "") === docType);
  // Receipts (קבלה) and credits (זיכוי) are completed money documents, not pending orders —
  // show them under "הכל"/"הופק" but not "ממתין".
  const visible = status === "open" ? byType.filter((d) => !isReceipt(d) && !isCredit(d)) : byType;

  const tabBtn = (active: boolean) => ({
    background: active ? "#1e2a78" : "#fff", color: active ? "#fff" : "#1e2a78",
    border: "1px solid #1e2a78", borderRadius: 6, padding: "6px 16px", cursor: "pointer", fontSize: 14,
  });

  return (
    <>
      <h1>היסטוריית מסמכים</h1>
      <div style={{ display: "flex", gap: 8, margin: "4px 0 14px", flexWrap: "wrap" }}>
        <button onClick={() => setTab("hash")} style={tabBtn(tab === "hash")}>מסמכי חשבשבת</button>
        <button onClick={() => setTab("app")} style={tabBtn(tab === "app")}>מסמכי אפליקציה</button>
        <button onClick={() => setTab("picks")} style={tabBtn(tab === "picks")}>ליקוטים</button>
      </div>

      {tab === "app" ? <AppOrdersList /> : tab === "picks" ? <PickingLogsList /> : (<>
      {ctx && onlyCustomer
        ? <p style={{ color: "var(--brand-strong)", fontSize: 14 }}>מסמכי <b>{ctx.customerName}</b> ({ctx.accountKey})
            {balance != null && (() => {
              const debt = -balance; // negative balance = the customer owes us
              if (Math.abs(balance) < 0.5) return <span className="chip" style={{ marginInlineStart: 8, background: "var(--surface-muted)" }}>אין יתרה</span>;
              return debt > 0
                ? <span className="chip" style={{ marginInlineStart: 8, background: "var(--danger-soft)", color: "var(--danger)" }}>יתרה לתשלום: {Math.round(debt).toLocaleString("he-IL")} ₪</span>
                : <span className="chip" style={{ marginInlineStart: 8, background: "var(--surface-muted)", color: "var(--ok)" }}>יתרת זכות: {Math.round(-debt).toLocaleString("he-IL")} ₪</span>;
            })()}
            {" "}· <button onClick={() => setOnlyCustomer(false)} style={linkBtn}>הצג את כל המסמכים</button></p>
        : <p style={{ color: "var(--ink-muted)", fontSize: 13 }}>
            {managerOrAbove(role) ? "מציג את כל המסמכים" : "מציג את המסמכים של הלקוחות שלך"}
            {ctx && <> · <button onClick={() => setOnlyCustomer(true)} style={linkBtn}>רק {ctx.customerName}</button></>}
          </p>}

      <div style={{ display: "flex", gap: 8, margin: "12px 0", flexWrap: "wrap" }}>
        <input placeholder="חיפוש (לקוח או מספר אסמכתא)…" value={q}
          onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { setOnlyCustomer(false); load(); } }}
          disabled={!!(ctx && onlyCustomer)} className="input" style={{ maxWidth: 280, opacity: ctx && onlyCustomer ? 0.5 : 1 }} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="select" style={{ maxWidth: 190 }}>
          <option value="all">כל הסטטוסים</option>
          <option value="open">ממתין (טרם הופק)</option>
          <option value="produced">הופק</option>
        </select>
        <select value={docType} onChange={(e) => setDocType(e.target.value)} className="select" style={{ maxWidth: 220 }}>
          <option value="all">כל סוגי המסמכים</option>
          {docTypes.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <button onClick={load} className="btn btn-primary">רענון</button>
      </div>

      <div style={{ display: "flex", gap: 6, margin: "0 0 12px", flexWrap: "wrap", alignItems: "center" }}>
        {([["today", "היום"], ["month", "החודש"], ["quarter", "הרבעון"], ["year", "השנה"], ["custom", "טווח"], ["all", "הכל"]] as [DatePreset, string][]).map(([p, label]) => (
          <button key={p} onClick={() => setDatePreset(p)} className="btn btn-sm"
            style={{ background: datePreset === p ? "var(--brand)" : "var(--surface)", color: datePreset === p ? "#fff" : "var(--brand)", border: "1px solid var(--brand)" }}>
            {label}
          </button>
        ))}
        {datePreset === "custom" && (
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input type="date" value={dateCustom.from} max={dateCustom.to} onChange={(e) => setDateCustom({ ...dateCustom, from: e.target.value })} className="input" style={{ width: 150 }} />
            <span>—</span>
            <input type="date" value={dateCustom.to} min={dateCustom.from} onChange={(e) => setDateCustom({ ...dateCustom, to: e.target.value })} className="input" style={{ width: 150 }} />
          </span>
        )}
      </div>

      {err && <p className="chip chip-warn">{err}</p>}
      {loading ? <p>טוען…</p> : (
        <div className="table-wrap">
          <table className="data-table" style={{ minWidth: 780 }}>
            <thead>
              <tr>
                <th style={{ width: 34 }}></th>
                <th>#</th>
                {!(ctx && onlyCustomer) && <th>לקוח</th>}
                <th>סוג</th><th>ת.ערך</th><th>אסמכתא</th><th>סך בתנועה</th><th>סטטוס</th><th>הורדה</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && !err && <tr><td colSpan={colCount} style={{ padding: 16, color: "var(--ink-muted)" }}>אין מסמכים להצגה.</td></tr>}
              {visible.map((d) => {
                const open = expanded.has(d.stockId);
                const dd = detail[d.stockId];
                const receipt = isReceipt(d); // קבלה / העברה ישירה לבנק: a collection, no product lines
                const credit = isCredit(d);   // זיכוי: a credit note — HAS product lines, so it keeps expand/export
                return (
                  <Fragment key={d.stockId}>
                    <tr style={receipt ? { background: "var(--ok-soft)" } : credit ? { background: "var(--warn-soft, #fff7ed)" } : undefined}>
                      <td>
                        {/* Receipts have no product lines to expand; credits (זיכוי) do. */}
                        {!receipt && (
                          <button onClick={() => toggleExpand(d.stockId)} title="הצג שורות" className="btn btn-sm" style={{ padding: "2px 9px", fontWeight: 700 }}>
                            {loadingId === d.stockId ? "…" : open ? "−" : "+"}
                          </button>
                        )}
                      </td>
                      <td style={{ color: "var(--ink-muted)" }}>{d.stockId}</td>
                      {!(ctx && onlyCustomer) && <td>{d.customerName} <span style={{ color: "var(--ink-muted)" }}>({d.accountKey})</span></td>}
                      <td>{receipt
                        ? <span className="chip chip-ok" style={{ fontWeight: 700 }}>🧾 {d.docTypeName || "קבלה"}</span>
                        : credit
                        ? <span className="chip" style={{ fontWeight: 700, background: "#fff4e5", color: "#8a5a00", border: "1px solid #e0a84e" }}>↩️ {d.docTypeName || "זיכוי"}</span>
                        : d.docTypeName}</td>
                      <td>{d.date ? new Date(d.date).toLocaleDateString("he-IL") : ""}</td>
                      <td>{d.docNumber ? d.docNumber : <span style={{ color: "var(--ink-muted)" }}>—</span>}</td>
                      <td style={receipt ? { fontWeight: 700, color: "var(--ok)" } : credit ? { fontWeight: 700, color: "#8a5a00" } : undefined}>{d.total == null ? "" : credit ? <><span dir="ltr">-{Math.abs(d.total).toFixed(2)}</span> ₪</> : `${d.total.toFixed(2)} ₪`}</td>
                      <td>{receipt
                        ? <span className="chip chip-ok">נגבתה</span>
                        : credit
                        ? <span className="chip" style={{ background: "#fff4e5", color: "#8a5a00", border: "1px solid #e0a84e" }}>זיכוי</span>
                        : d.status === "produced" ? <span className="chip chip-ok">הופק</span> : <span className="chip chip-info">ממתין</span>}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {receipt ? <span style={{ color: "var(--ink-muted)" }}>—</span> : <>
                          <button title="הורדת PDF" onClick={() => doExport(d.stockId, "pdf")} disabled={busyExport === d.stockId} className="btn btn-sm">📄</button>
                          <button title="הורדת Excel" onClick={() => doExport(d.stockId, "excel")} disabled={busyExport === d.stockId} className="btn btn-sm" style={{ marginInlineStart: 6 }}>📊</button>
                        </>}
                      </td>
                    </tr>
                    {open && dd && (
                      <tr>
                        <td colSpan={colCount} style={{ background: "var(--surface-muted)", padding: 12 }}>
                          {d.producedDocs && d.producedDocs.length > 0 && (
                            <div style={{ fontSize: 13, marginBottom: 8 }}>הופק: {d.producedDocs.map((p) => `${p.docTypeName} #${p.docNumber}`).join(" · ")}</div>
                          )}
                          {dd.orderNote && (
                            <div style={{ fontSize: 13, marginBottom: 8 }}><b>הערת סוכן:</b> {dd.orderNote}</div>
                          )}
                          {(dd.picked || dd.pickNotes) && (
                            <div style={{ fontSize: 13, marginBottom: 8, color: "var(--ink-muted)" }}>
                              {dd.picked && <span className="chip chip-ok" style={{ marginInlineEnd: 8 }}>לוקט{dd.picker ? ` ע״י ${dd.picker}` : ""}</span>}
                              {dd.pickNotes && <>הערות ליקוט: {dd.pickNotes}</>}
                            </div>
                          )}
                          <table className="data-table" style={{ background: "var(--surface)", borderRadius: 8 }}>
                            <thead><tr><th style={{ width: 54 }}>תמונה</th><th>מק״ט</th><th>תיאור</th><th>כמות</th><th>מחיר יח׳</th><th>הנחה</th><th>סה״כ</th></tr></thead>
                            <tbody>
                              {(dd.lines ?? []).filter((l) => !l.isShipping).map((l, i) => (
                                <tr key={i}>
                                  <td>{images[l.itemkey] ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={images[l.itemkey]} alt="" style={{ width: 44, height: 44, objectFit: "contain" }} />
                                  ) : (
                                    <div style={{ width: 44, height: 44, background: "var(--surface-muted)", borderRadius: 6 }} />
                                  )}</td>
                                  <td style={{ fontWeight: 600 }}>{l.itemkey}{l.size ? <span className="chip chip-info" style={{ marginInlineStart: 6 }}>מידה {l.size}</span> : null}</td>
                                  <td>{l.name}</td>
                                  <td>{l.qty}{l.unit ? ` ${l.unit}` : ""}</td>
                                  <td>{l.unitPrice != null ? `${l.unitPrice.toFixed(2)} ₪` : ""}</td>
                                  <td>{(l.discountPct ?? 0) > 0 ? <span className="chip chip-ok">{l.discountPct}%</span> : "—"}</td>
                                  <td>{l.lineTotal != null ? `${l.lineTotal.toFixed(2)} ₪` : ""}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </>)}
    </>
  );
}

const linkBtn = {
  background: "none", border: 0, color: "var(--brand)", cursor: "pointer", textDecoration: "underline", fontSize: 13, padding: 0,
} as const;

// Collection / credit documents, tagged by the bridge: 31 קבלה + 43 העברה ישירה לבנק → isReceipt;
// 3/73 זיכוי → isCredit. A receipt is payment-only (no product lines → no expand/export, "נגבתה");
// a credit note HAS product lines (stock returns), so it keeps expand/export but gets a "זיכוי" tag.
const isReceipt = (d: Document) => !!d.isReceipt;
const isCredit = (d: Document) => !!d.isCredit;

type DatePreset = "today" | "month" | "quarter" | "year" | "custom" | "all";
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// Returns {from,to} day-strings for the preset. Every preset — "הכל" included — is bounded:
// an unbounded list (no `from`) makes the bridge pull every receipt/credit ever and silently
// cap at 500 rows, dropping the oldest. "הכל" therefore spans a wide 24-month window, which is
// "everything" for day-to-day ops while keeping the receipts query well under that ceiling.
function dateRangeFor(p: DatePreset, custom: { from: string; to: string }): { from: string; to: string } | null {
  if (p === "all") { const n = new Date(); return { from: isoDay(new Date(n.getFullYear() - 2, n.getMonth(), n.getDate())), to: isoDay(n) }; }
  if (p === "custom") return custom;
  const now = new Date(); const to = isoDay(now);
  if (p === "today") return { from: to, to };
  if (p === "month") return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), to };
  if (p === "quarter") { const q = Math.floor(now.getMonth() / 3) * 3; return { from: isoDay(new Date(now.getFullYear(), q, 1)), to }; }
  return { from: isoDay(new Date(now.getFullYear(), 0, 1)), to }; // year
}
