"use client";
import { useEffect, useState } from "react";
import { useCart, type CartLine } from "../../lib/useCart";
import { useOrderContext } from "../../lib/useOrderContext";
import { bridge } from "../../lib/bridge";
import { fetchImages } from "../../lib/images";
import { supabaseBrowser } from "../../lib/supabase/browser";
import { saveAppOrder, saveDraft, getDraft, deleteDraft } from "../order-actions";
import { isTransferAccount } from "../../lib/order";
import { orderSignature, getOrderRef, clearOrderRef } from "../../lib/orderRef";

const VAT_RATE = 0.18; // display only — Hashavshevet computes the document's own VAT

export default function CartPage() {
  const { lines, setQty, remove, clear, setAll } = useCart();
  const { ctx } = useOrderContext();
  const [msg, setMsg] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ lines: unknown[]; updated_at: string } | null>(null);
  const [draftMsg, setDraftMsg] = useState("");
  // Final per-unit price for each line, resolved for the entered customer.
  const [prices, setPrices] = useState<Record<string, number>>({});
  const [disc, setDisc] = useState<Record<string, number>>({}); // discount % per line (itemkey+unit)
  const [priceErr, setPriceErr] = useState(false);
  const [images, setImages] = useState<Record<string, string>>({});
  const [parentOf, setParentOf] = useState<Record<string, string>>({}); // variant SKU -> parent product
  const [note, setNote] = useState(""); // agent's order note → written to Hashavshevet

  // Thumbnails for the cart lines.
  useEffect(() => {
    if (!lines.length) return;
    fetchImages(lines.map((l) => l.itemkey)).then(setImages).catch(() => {});
    // Resolve the parent product for matrix-cell lines so the row links to the right product page.
    const keys = [...new Set(lines.map((l) => l.itemkey))];
    supabaseBrowser().from("item_variants").select("itemkey,parent_itemkey").in("itemkey", keys)
      .then(({ data }) => {
        const m: Record<string, string> = {};
        for (const r of (data ?? []) as { itemkey: string; parent_itemkey: string | null }[]) if (r.parent_itemkey) m[r.itemkey] = r.parent_itemkey;
        setParentOf(m);
      });
  }, [lines]);
  const productHref = (itemkey: string) => `/product/${encodeURIComponent(parentOf[itemkey] ?? itemkey)}`;

  // Resolve the customer's final price for each line (display-only; Hashavshevet
  // recomputes at production). Keyed by itemkey|unit.
  useEffect(() => {
    if (!ctx || !lines.length) { setPrices({}); setDisc({}); return; }
    let cancelled = false;
    (async () => {
      setPriceErr(false);
      // One bulk call (POST /prices) instead of one GET /price per line — avoids the request
      // bursts that make the tunnel throttle. /prices keys by itemkey, and price tiers are by
      // unit quantity, so per itemkey we send the total units across its cart lines.
      const qtyByItem = new Map<string, number>();
      for (const l of lines) qtyByItem.set(l.itemkey, (qtyByItem.get(l.itemkey) ?? 0) + l.qty * (l.packSize ?? 1));
      const items = [...qtyByItem].map(([itemkey, qty]) => ({ itemkey, qty }));
      const byItem = new Map<string, { unitPrice: number; discountPct: number }>();
      let callFailed = false;
      for (let i = 0; i < items.length; i += 500) {
        try {
          const res = await bridge.prices(ctx.accountKey, items.slice(i, i + 500));
          for (const r of res) byItem.set(r.itemkey, { unitPrice: r.unitPrice, discountPct: r.discountPct });
        } catch { callFailed = true; }
      }
      if (cancelled) return;
      const map: Record<string, number> = {};
      const dmap: Record<string, number> = {};
      let anyErr = callFailed;
      for (const l of lines) {
        const r = byItem.get(l.itemkey);
        if (!r) { anyErr = true; continue; }
        map[l.itemkey + l.unit] = r.unitPrice;
        dmap[l.itemkey + l.unit] = r.discountPct;
      }
      setPrices(map); setDisc(dmap); setPriceErr(anyErr);
    })();
    return () => { cancelled = true; };
  }, [ctx, lines]);

  // Load a saved draft for this customer (if any) so the user can resume it.
  useEffect(() => {
    if (!ctx?.accountKey) { setDraft(null); return; }
    let alive = true;
    getDraft(ctx.accountKey).then((d) => { if (alive) setDraft(d); }).catch(() => {});
    return () => { alive = false; };
  }, [ctx?.accountKey]);

  const saveDraftNow = async () => {
    if (!ctx) return;
    const r = await saveDraft({ accountKey: ctx.accountKey, customerName: ctx.customerName, orderKind: ctx.orderKind, lines });
    setDraftMsg(r.ok ? "טיוטה נשמרה ✓" : (r.error ?? "שגיאה")); setTimeout(() => setDraftMsg(""), 2500);
    if (r.ok) setDraft({ lines, updated_at: new Date().toISOString() });
  };
  const loadDraft = () => { if (draft) setAll(draft.lines as CartLine[]); };
  const removeDraft = async () => { if (!ctx) return; if (!window.confirm("למחוק את הטיוטה השמורה?")) return; await deleteDraft(ctx.accountKey); setDraft(null); };
  // Emptying the whole cart is destructive — confirm first.
  const clearCart = () => { if (!lines.length) return; if (!window.confirm(`הסל יתרוקן (${lines.length} פריטים). האם בטוח?`)) return; clear(); };

  if (!ctx) return <p>יש לבחור לקוח לפני הזמנה. <a href="/customer">← בחירת לקוח</a></p>;
  if (!ctx.orderKind) return <p>יש לבחור סוג הזמנה. <a href="/start">← התחלת הזמנה</a></p>;
  if (!lines.length) return (
    <>
      {msg && <p style={{ marginBottom: 16, padding: 12, borderRadius: 8, background: msg.includes("✓") ? "#e8f7ee" : "#fdecea" }}>{msg}</p>}
      {draft && (draft.lines?.length ?? 0) > 0 && (
        <p className="card card-pad" style={{ background: "var(--brand-soft)" }}>
          יש טיוטה שמורה ל{ctx.customerName} ({draft.lines.length} שורות, {new Date(draft.updated_at).toLocaleString("he-IL")}){" "}
          <button onClick={loadDraft} className="btn btn-primary btn-sm" style={{ marginInlineStart: 8 }}>טען טיוטה</button>
          <button onClick={removeDraft} className="btn btn-sm" style={{ marginInlineStart: 6 }}>מחק טיוטה</button>
        </p>
      )}
      <p>הסל ריק. <a href="/catalog">← לקטלוג</a></p>
    </>
  );

  const priceOf = (itemkey: string, unit: string, fallback?: number) => {
    const p = prices[itemkey + unit];
    return p != null ? p : fallback;
  };
  const discOf = (itemkey: string, unit: string) => disc[itemkey + unit] ?? 0;
  // Net unit price = base price after the customer's discount (what the line actually costs).
  const netOf = (itemkey: string, unit: string, fallback?: number) => {
    const p = priceOf(itemkey, unit, fallback);
    return p == null ? undefined : p * (1 - discOf(itemkey, unit) / 100);
  };
  const unitsOf = (l: typeof lines[number]) => l.qty * (l.packSize ?? 1);
  const total = lines.reduce((s, l) => {
    const n = netOf(l.itemkey, l.unit, l.unitPrice);
    return s + (n != null ? n * unitsOf(l) : 0);
  }, 0);
  // Transfers to 10830 carry no VAT; regular customers do (display only).
  const vatRate = isTransferAccount(ctx?.accountKey) ? 0 : VAT_RATE;

  const submit = async () => {
    setBusy(true); setMsg("");
    try {
      // Idempotency ref — stable across retries of this exact order, so a resend after an
      // ambiguous "fetch failed" can't create a duplicate (the bridge dedups on it).
      const clientRef = getOrderRef(orderSignature({
        accountKey: ctx.accountKey, orderKind: ctx.orderKind,
        lines: lines.map((l) => ({ itemkey: l.itemkey, unit: l.unit, qty: l.qty, size: l.sizeLabel || undefined })),
      }));
      const res = await bridge.createOrder({
        accountKey: ctx.accountKey,
        orderKind: ctx.orderKind,
        note: note.trim() || undefined,
        clientRef,
        lines: lines.map((l) => ({ itemkey: l.itemkey, qty: l.qty, unit: l.unit, price: priceOf(l.itemkey, l.unit, l.unitPrice), size: l.sizeLabel || undefined })),
      });
      if (res.duplicate) {
        // The bridge recognised this clientRef as already written (a resend of an order that
        // had in fact landed). Don't save a second backup or fire another notification — the
        // managers were already alerted on the first write. A note typed on this retry is NOT
        // added to the existing document.
        setMsg(`ההזמנה כבר נקלטה קודם (מספר הזמנה: ${res.stockId}). אם הוספת הערה כעת — היא לא נוספה למסמך הקיים.`);
      } else {
        setMsg(`ההזמנה נשלחה ✓ מספר הזמנה: ${res.stockId}`);
        // Save a backup copy of the order (the original, as ordered).
        saveAppOrder({
          accountKey: ctx.accountKey, customerName: ctx.customerName, orderKind: ctx.orderKind, stockId: res.stockId,
          lines: lines.map((l) => ({ itemkey: l.itemkey, title: l.title, qty: l.qty, unit: l.unit, sizeLabel: l.sizeLabel, packSize: l.packSize, unitPrice: priceOf(l.itemkey, l.unit, l.unitPrice) })),
          totals: { total },
        }).catch(() => {});
        // Fire a push event (new order) — best-effort.
        fetch("/api/push/event", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: ctx.orderKind === "picking" ? "order_picking" : "order_future",
            context: { customerName: ctx.customerName, ref: String(res.stockId) },
          }),
        }).catch(() => {});
      }
      deleteDraft(ctx.accountKey).catch(() => {});
      clearOrderRef(); // order landed — the next order (even an identical one) gets a fresh ref
      clear(); setDraft(null); setNote("");
    } catch (e) {
      // A "fetch failed" here is ambiguous — the order MAY already have been written. Resending the
      // SAME cart reuses the idempotency ref so it can't duplicate; changing the cart first mints a
      // new ref and could write a second order.
      setMsg("שגיאה בשליחה — ייתכן שההזמנה נקלטה. שלח שוב בלי לשנות את העגלה, או בדוק ב„מסמכים” לפני שינוי. (" + (e as Error).message + ")");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>סל הזמנה</h1>
      <p style={{ color: "#555" }}>ללקוח: <b>{ctx.customerName}</b> ({ctx.accountKey}) · {ctx.orderKind === "picking" ? "לליקוט" : "עתידי"}</p>
      {priceErr && <p style={{ fontSize: 13, color: "#a60" }}>חלק מהמחירים לא נטענו מהגשר — מוצג מחיר מחירון כללי.</p>}
      <div className="table-wrap">
      <table style={{ borderCollapse: "collapse", width: "100%", maxWidth: 760, minWidth: 560 }}>
        <thead>
          <tr style={{ textAlign: "right", borderBottom: "2px solid #1e2a78" }}>
            <th style={{ padding: 8 }}>פריט</th><th>יחידה</th><th>כמות</th><th>יח׳</th><th>מחיר יח׳</th><th>הנחה</th><th>סה״כ שורה</th><th></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const p = priceOf(l.itemkey, l.unit, l.unitPrice);
            const n = netOf(l.itemkey, l.unit, l.unitPrice);
            return (
              <tr key={l.itemkey + l.unit + (l.sizeLabel ?? "")} style={{ borderBottom: "1px solid #eee" }}>
                <td style={{ padding: 8 }}>
                  <a href={productHref(l.itemkey)} title="לעמוד המוצר" style={{ display: "flex", alignItems: "center", gap: 8, textDecoration: "none", color: "inherit" }}>
                    {images[l.itemkey] ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={images[l.itemkey]} alt="" style={{ width: 40, height: 40, objectFit: "contain", borderRadius: 6, background: "var(--surface-muted)" }} />
                    ) : (
                      <div style={{ width: 40, height: 40, borderRadius: 6, background: "var(--surface-muted)" }} />
                    )}
                    <div><span style={{ color: "var(--brand)", fontWeight: 600 }}>{l.title}</span>{l.sizeLabel ? <span className="chip" style={{ marginInlineStart: 6, background: "var(--brand-soft)" }}>מידה {l.sizeLabel}</span> : null}
                      {l.stock != null && unitsOf(l) > l.stock && <span className="chip chip-danger" style={{ marginInlineStart: 6, fontWeight: 700 }}>⚠ הוזמן יותר מהמלאי</span>}
                      <div style={{ fontSize: 11, color: "var(--ink-muted)" }}>{l.itemkey}</div></div>
                  </a>
                </td>
                <td>{l.unit === "carton" ? "קרטון" : "חבילה"}{l.packSize ? <div style={{ fontSize: 11, color: "var(--ink-muted)" }}>{l.packSize} יח׳</div> : null}</td>
                <td>
                  <input type="number" min={1} value={l.qty}
                    onChange={(e) => setQty(l.itemkey, l.unit, Number(e.target.value), l.sizeLabel)}
                    style={{ width: 56 }} />
                </td>
                <td style={{ fontWeight: 600 }}>{unitsOf(l).toLocaleString("he-IL")}
                  {l.stock != null && unitsOf(l) > l.stock && <div style={{ fontSize: 11, color: "var(--danger)", fontWeight: 400 }}>מלאי {l.stock} — חוסר</div>}
                </td>
                <td>{p != null ? `${p.toFixed(2)} ₪` : "—"}</td>
                <td>{(disc[l.itemkey + l.unit] ?? 0) > 0 ? <span className="chip chip-ok">{disc[l.itemkey + l.unit]}%</span> : "—"}</td>
                <td>{n != null ? `${(n * unitsOf(l)).toFixed(2)} ₪` : "—"}</td>
                <td><button onClick={() => remove(l.itemkey, l.unit, l.sizeLabel)} style={{ color: "#b00", border: 0, background: "none", cursor: "pointer" }}>הסר</button></td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr style={{ borderTop: "2px solid #1e2a78" }}>
            <td style={{ padding: 8 }} colSpan={6}>סה״כ לפני מע״מ</td>
            <td>{total.toFixed(2)} ₪</td><td></td>
          </tr>
          {vatRate > 0 && (
            <tr>
              <td style={{ padding: 8, color: "var(--ink-muted)" }} colSpan={6}>מע״מ {Math.round(vatRate * 100)}%</td>
              <td style={{ color: "var(--ink-muted)" }}>{(total * vatRate).toFixed(2)} ₪</td><td></td>
            </tr>
          )}
          <tr style={{ fontWeight: 800, fontSize: 16 }}>
            <td style={{ padding: 8 }} colSpan={6}>סה״כ כולל מע״מ</td>
            <td>{(total * (1 + vatRate)).toFixed(2)} ₪</td><td></td>
          </tr>
        </tfoot>
      </table>
      </div>
      <label style={{ display: "block", marginTop: 16, fontSize: 13, fontWeight: 600 }}>הערה להזמנה (תיכתב בחשבשבת)
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className="input"
          style={{ marginTop: 4, resize: "vertical", maxWidth: 520 }} placeholder="לא חובה — הערה שתופיע במסמך בחשבשבת…" />
      </label>
      <div style={{ marginTop: 16, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
        <button onClick={submit} disabled={busy} style={{ background: "#1e2a78", color: "#fff", border: 0, borderRadius: 8, padding: "10px 18px", cursor: "pointer", opacity: busy ? 0.6 : 1 }}>{busy ? "שולח…" : "שלח הזמנה"}</button>
        <button onClick={saveDraftNow} className="btn">שמירת טיוטה</button>
        <button onClick={clearCart} style={{ border: "1px solid #ccc", borderRadius: 8, padding: "10px 18px", cursor: "pointer", background: "#fff" }}>רוקן סל</button>
        {draftMsg && <span className="chip chip-ok">{draftMsg}</span>}
      </div>
      {msg && <p style={{ marginTop: 16, padding: 12, borderRadius: 8, background: msg.includes("✓") ? "#e8f7ee" : "#fdecea" }}>{msg}</p>}
    </>
  );
}
