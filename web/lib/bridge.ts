// Typed client for the bridge HTTP API (see /shared/contract.md).
// Calls go through our same-origin server proxy (/api/bridge/*), which injects
// the secret BRIDGE_TOKEN server-side. The token is NEVER in client code.

const BASE = "/api/bridge";

export type Item = {
  itemkey: string; itemName: string; foreignName?: string;
  price: number; barcode?: string;
  brand?: string; categoryMain?: string; categorySub?: string; season?: string;
  rulerCode?: string; color?: string;
  perCarton?: number; perBundle?: number;
  shownOnSite: boolean; ignoreStock: boolean; isMatrix: boolean; isCartonSizeItem?: boolean;
  stock?: number; imageUrl?: string; cells?: MatrixCell[];
};
export type MatrixCell = {
  itemkey: string; sizeLabel?: string; colorLabel?: string;
  line: number; col: number; stock?: number;
};
export type Customer = {
  accountKey: string; fullName: string; agent?: number;
  discountCode?: string; totalDiscountPct?: number; forPicking: boolean;
};
export type PriceResult = {
  itemkey: string; accountKey: string; qty: number;
  unitPrice: number; discountPct: number;
  source: "special" | "wsprice" | "pricelist" | "promo" | "computed";
};
export type ProducedDoc = {
  documentId: number; docTypeName: string; docNumber: number; date: string; total?: number;
};
export type Document = {
  stockId: number; docNumber: number; documentId: number; docTypeName: string;
  accountKey: string; customerName: string; agent?: number;
  date: string; total?: number;
  status: "open" | "produced";
  producedDocs?: ProducedDoc[];
  picked?: boolean;      // Stock.ExtraText2 set (לוקט - …)
  picker?: string;       // picker name parsed from ExtraText2
  pickedMarker?: string; // raw ExtraText2
  produced?: boolean;    // a document was produced from this order (ת.משלוח / חשבונית)
  producedDate?: string; // date it was produced (for the manager's produced-today view)
  orderNote?: string;    // Stock.Remarks — the agent's order note (visible "הערות"), incl. Hashavshevet-typed orders
  isReceipt?: boolean;   // קבלה / קבלה העברה ישירה לבנק (doc 31/43) — a collection, no product lines
  isCredit?: boolean;    // זיכוי (doc 3/73) — a credit note, HAS product lines (stock returns)
};
export type DocLine = {
  itemkey: string; name?: string; qty: number; unit?: string;
  unitPrice?: number; discountPct?: number; lineTotal?: number;
  onHand?: number; isShipping?: boolean;
  size?: string; lineId?: number; // ruler products: per-size line (StockMoves.Details / .ID)
  // Pack breakdown for picking (qty is total units): units = qty, packs × packSize = units.
  units?: number; packs?: number; packSize?: number; packLabel?: string; // "קרטון" | "חבילה"
  isPacking?: boolean; packingLabel?: string; // M1001 "חבילות" / M1002 "משטחים" — picker sets at the end
};
export type DocumentDetail = Document & {
  lines: DocLine[];
  totalBeforeVat?: number; vatPct?: number; orderDiscountPct?: number; remarks?: string;
  pickNotes?: string;   // Stock.ExtraRemarks (picker note, appended as 'ליקוט: …')
  orderNote?: string;   // Stock.Remarks — the agent's order note (visible "הערות" on the doc)
  customer?: { address?: string; city?: string; phone?: string; email?: string; taxId?: string };
};
export type OrderKind = "picking" | "future";
export type NewOrder = {
  accountKey: string; orderKind: OrderKind;
  note?: string; // agent's free-text note for the order → written to Hashavshevet
  // Idempotency ref: a retried submit sends the same value so the bridge can skip a duplicate
  // write (safe against a flapping tunnel). The current bridge ignores it until dedup ships.
  clientRef?: string;
  lines: { itemkey: string; qty: number; unit: "carton" | "bundle"; price?: number; size?: string }[];
  shipping?: { carton?: number; pallet?: number };
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`bridge ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

export const bridge = {
  items: (q: { category?: string; shownOnSite?: boolean; search?: string } = {}) => {
    const p = new URLSearchParams();
    if (q.category) p.set("category", q.category);
    if (q.shownOnSite) p.set("shownOnSite", "1");
    if (q.search) p.set("search", q.search);
    return call<Item[]>(`/items?${p.toString()}`);
  },
  item: (itemkey: string) => call<Item>(`/items/${encodeURIComponent(itemkey)}`),
  // agentId 0 => all customers (admin). q => optional name/accountKey search.
  customers: (agentId: number, opts: { q?: string } = {}) => {
    const p = new URLSearchParams({ agent: String(agentId) });
    if (opts.q) p.set("q", opts.q);
    return call<Customer[]>(`/customers?${p.toString()}`);
  },
  stock: (itemkey: string) => call<{ itemkey: string; qty: number }>(`/stock/${encodeURIComponent(itemkey)}`),
  price: (accountKey: string, item: string, qty: number) =>
    call<PriceResult>(`/price?account=${encodeURIComponent(accountKey)}&item=${encodeURIComponent(item)}&qty=${qty}`),
  // Bulk pricing (≤500 items) for the catalog grid when a customer is entered.
  prices: (accountKey: string, items: { itemkey: string; qty?: number }[]) =>
    call<PriceResult[]>(`/prices`, { method: "POST", body: JSON.stringify({ account: accountKey, items }) }),
  // duplicate=true (+ status) when the bridge recognised the clientRef as already written —
  // stockId is then the existing order's id (no second document was created).
  createOrder: (order: NewOrder) =>
    call<{ stockId: number; duplicate?: boolean; status?: string }>(`/orders`, { method: "POST", body: JSON.stringify(order) }),
  // Documents list. agentId 0 => all (admin); else the agent's customers.
  documents: (agentId: number, opts: { status?: string; q?: string; account?: string; limit?: number; from?: string; to?: string } = {}) => {
    const p = new URLSearchParams({ agent: String(agentId) });
    if (opts.status) p.set("status", opts.status);
    // `account` = exact customer: scopes orders AND receipts server-side (wins over q). Use it
    // when a customer is entered; `q` (free-text LIKE) is for the open search box.
    if (opts.account) p.set("account", opts.account);
    else if (opts.q) p.set("q", opts.q);
    if (opts.limit) p.set("limit", String(opts.limit));
    if (opts.from) p.set("from", opts.from);
    if (opts.to) p.set("to", opts.to);
    return call<Document[]>(`/documents?${p.toString()}`);
  },
  document: (stockId: number) => call<DocumentDetail>(`/documents/${stockId}`),
  // Finish picking: marks לוקט ע"י + applies shortages (partial=reduce, 0=delete) + notes.
  finishPicking: (stockId: number, body: { picker: string; notes?: string; lines: { itemkey: string; size?: string; pickedQty: number }[] }) =>
    call<{ ok: boolean; stockId: number; shortages?: unknown[] }>(`/picking/${stockId}/finish`, { method: "POST", body: JSON.stringify(body) }),
  // Picking queue (read-only). state "waiting" = awaiting picking (ExtraText2 empty),
  // "picked" = picked but not yet produced. agentId 0 = all.
  pickingQueue: (agentId: number, opts: { q?: string; state?: "waiting" | "picked"; includeProducedToday?: boolean } = {}) => {
    const p = new URLSearchParams({ agent: String(agentId) });
    if (opts.q) p.set("q", opts.q);
    if (opts.state) p.set("state", opts.state === "picked" ? "picked" : "waiting");
    if (opts.includeProducedToday) p.set("includeProducedToday", "1");
    return call<Document[]>(`/picking/queue?${p.toString()}`);
  },
  // Batch status for app-order backups: stockIds -> open|produced|gone (one indexed query).
  documentsStatus: (stockIds: number[]) =>
    call<Record<string, "open" | "produced" | "gone">>(`/documents/status`, { method: "POST", body: JSON.stringify({ stockIds }) }),
  // Open A/R balance for a customer (positive = owes us).
  balance: (accountKey: string) =>
    call<{ accountKey: string; balance: number }>(`/customers/${encodeURIComponent(accountKey)}/balance`),
  // Dashboard aggregates for a scope + date range (compare = also prior equivalent period).
  stats: (opts: StatsQuery) => {
    const p = new URLSearchParams();
    if (opts.account) p.set("account", opts.account);
    if (opts.agent != null) p.set("agent", String(opts.agent));
    if (opts.scope) p.set("scope", opts.scope);
    p.set("from", opts.from); p.set("to", opts.to);
    if (opts.compare) p.set("compare", "1");
    if (opts.central) p.set("central", "1"); // roll top customers up to their central account
    return call<Stats>(`/stats?${p.toString()}`);
  },
  // Sales report (manager only; the proxy allows this path for admin/superadmin only).
  // Full breakdowns on the same sales definition as /stats. See /shared/contract.md.
  reportSales: (opts: ReportSalesQuery) => {
    const p = new URLSearchParams();
    p.set("from", opts.from); p.set("to", opts.to); p.set("by", opts.by);
    if (opts.scope) p.set("scope", opts.scope);
    if (opts.agent != null) p.set("agent", String(opts.agent));
    if (opts.account) p.set("account", opts.account);
    if (opts.central) p.set("central", "1"); // by=customer only: roll branches up to the central account
    if (opts.fresh) p.set("fresh", "1");      // bypass the report's 60s cache (equality checks)
    return call<SalesReport>(`/reports/sales?${p.toString()}`);
  },
};

export type StatsQuery = {
  scope?: "account" | "agent" | "all";
  account?: string;
  agent?: number | null;
  from: string;
  to: string;
  compare?: boolean;
  central?: boolean;
};
export type StatMetrics = { sales: number; ordersCount: number; payments: number; returns?: number; activeCustomers?: number };
export type TopItem = { itemkey: string; name: string; qty: number; value: number };
export type TopCustomer = { accountKey: string; name: string; sales: number; ordersCount?: number };
export type TopCategory = { name: string; sales: number; qty?: number };
export type AgentStat = { agentId: number; agentName: string; sales: number; ordersCount: number; payments: number };
export type SeriesPoint = { date: string; sales: number; payments?: number };
export type Pipeline = { awaitingPicking?: { count: number; value: number }; awaitingProduction?: { count: number; value: number } };
export type Stats = StatMetrics & {
  period: { from: string; to: string };
  topItems: TopItem[];
  byAgent?: AgentStat[];
  topCustomers?: TopCustomer[];
  topCategories?: TopCategory[];
  series?: SeriesPoint[];
  pipeline?: Pipeline;
  openBalance?: number;
  previous?: StatMetrics;
};

// ---- Sales report (/reports/sales) ----------------------------------------
export type ReportBy = "agent" | "customer" | "item" | "category" | "month";
export type ReportSalesQuery = {
  from: string;
  to: string;
  by: ReportBy;
  scope?: "all" | "agent" | "account";
  agent?: number | null;
  account?: string;
  central?: boolean; // by=customer only
  fresh?: boolean;   // bypass the report cache (equality checks)
};
// salesNet/returnsNet/net are net of VAT; net = salesNet − returnsNet.
// salesGross is sales INCLUDING VAT, BEFORE returns — not comparable to net.
export type ReportRow = {
  key: string; name: string;
  salesNet: number; returnsNet: number; net: number; salesGross: number;
  qty: number; returnsQty: number;
  ordersCount: number; invoicesCount: number;
};
// Only present for by=item | category. SHIPPING = M1001/M1002 packing lines;
// UNASSIGNED = document total minus the sum of lines (document discount, rounding, off-tree lines).
export type ReportSpecialRow = {
  key: "UNASSIGNED" | "SHIPPING"; name: string;
  salesNet: number; returnsNet: number; net: number; salesGross: number;
};
export type ReportTotals = {
  salesNet: number; returnsNet: number; net: number; salesGross: number;
  qty: number; returnsQty: number; ordersCount: number; invoicesCount: number;
};
// Independent reconciliation health (item/category): percentages of sales only, never amounts.
export type ReportReconciliation = {
  unassignedPct: number; expectedDiscountPct: number; unexplainedPct: number; warn: boolean;
};
export type SalesReport = {
  period: { from: string; to: string };
  by: ReportBy;
  scope: string;
  rows: ReportRow[];
  special?: ReportSpecialRow[];
  totals: ReportTotals;
  truncated: boolean;
  rowLimit: number;
  reconciliation?: ReportReconciliation;
  checks?: { rowsSumToTotals: boolean | null; totalsMatchStats: boolean | null };
};
