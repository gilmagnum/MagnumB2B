"use client";
// One-time idempotency ref for order submission. If a submit is retried — e.g. after a
// flapping-tunnel "fetch failed", where the order MAY already have been written to
// Hashavshevet — the retry reuses the SAME ref, so the bridge can skip the duplicate write
// (dedup is the bridge's half; see coordination reply 130/131). A new/edited cart, or a
// confirmed successful submit, yields a fresh ref.

const KEY = "magnumb2b_order_ref";
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2h — a ref older than this is treated as a new order

type Stored = { sig: string; ref: string; ts: number };

// Stable signature of an order's identity: customer + kind + the (sorted) goods & quantities.
// Deliberately excludes the free-text note, so typing a note between retries still reuses the ref.
export function orderSignature(p: {
  accountKey: string;
  orderKind: string;
  lines: { itemkey: string; unit: string; qty: number; size?: string }[];
}): string {
  const lines = p.lines
    .map((l) => `${l.itemkey}|${l.unit}|${l.size ?? ""}|${l.qty}`)
    .sort()
    .join(";");
  return `${p.accountKey}|${p.orderKind}|${lines}`;
}

function uuid(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch { /* ignore */ }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function load(): Stored | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Stored) : null;
  } catch {
    return null;
  }
}

// The ref for this exact order. Reuses the stored ref when the signature matches and it's
// still fresh; otherwise mints (and persists) a new one. Call once per submit attempt.
export function getOrderRef(sig: string): string {
  const cur = load();
  if (cur && cur.sig === sig && Date.now() - cur.ts < MAX_AGE_MS) return cur.ref;
  const next: Stored = { sig, ref: uuid(), ts: Date.now() };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next.ref;
}

// Call after a confirmed successful submit, so the next order (even an identical one) is new.
export function clearOrderRef(): void {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}
