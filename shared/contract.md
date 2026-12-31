# web ↔ bridge API contract (shared)

The bridge (server session, Node on the Hashavshevet server, `bridge/server.js`) exposes this HTTP API.
The web app (Next.js on Vercel) consumes it. Auth: `Authorization: Bearer <BRIDGE_TOKEN>` on every call except `/health`.
All money is NIS. All item keys are Hashavshevet ItemKeys. Strings/messages are Hebrew.

**Base URL:** `http://127.0.0.1:8787` on the server (`npm start`; `BRIDGE_HOST`/`BRIDGE_PORT` in `.env.local`).
It binds to localhost only. Reaching it from Vercel needs a deliberate exposure step (e.g. a Cloudflare Tunnel to
`https://bridge.<domain>`) — not set up yet, Gil's decision. Until then /web develops against a mock or via the server.

## Types

```ts
type Item = {
  itemkey: string;            // model_color, <=20 chars
  itemName: string;
  foreignName?: string;
  price: number;              // base list price (display); customer price via /price
  barcode?: string;
  brand?: string;             // NoteID 7
  categoryMain?: string;      // NoteID 22
  categorySub?: string;       // NoteID 23
  season?: string;            // NoteID 34
  rulerCode?: string;         // NoteID 25 size ruler (app layer)
  color?: string;             // NoteID 29 color-axis header (2D matrix)
  perCarton?: number;         // ExtraSums SuFID 5
  perBundle?: number;         // ExtraSums SuFID 6 (min order unit)
  shownOnSite: boolean;       // NoteID 28
  ignoreStock: boolean;       // NoteID 31
  isMatrix: boolean;          // detected via IMatrixItems
  isCartonSizeItem: boolean;  // NoteID 26 'פריט קרטון מידה' - each carton is one size; order per size inside the product
  stock: number;              // warehouse 1 only: vBalItemWarehouse.ITEMWARHBAL (WAREHOUSE = STOCK_WAREHOUSE, default 1) - transfers included (vBalByStockWH ignored them). Items WITH children (matrix cells via IMatrixItems, or items whose parentSku = this item): max(own,0) + Σ max(child,0). Others: own balance (may be < 0 = oversold)
  imageUrl?: string;          // app layer (not from Hashavshevet)
  cells?: MatrixCell[];       // GET /items/:itemkey only, when isMatrix
};

type MatrixCell = {
  itemkey: string;            // real cell SKU - this is what goes on the order line
  sizeLabel?: string;         // from the matrix definition (IDefMatrixTbl, matched by SKU code), else cell NoteID 33
  colorLabel?: string;        // from the matrix definition (IDefMatrixTbl), else cell NoteID 29
  line: number; col: number;  // IMatrixItems Line/Col (0-based); col=0 => 1D matrix
  stock: number;
};

type Customer = {             // from Accounts (active)
  accountKey: string;
  fullName: string;
  agent?: number;
  discountCode?: string;
  totalDiscountPct: number;   // Accounts.TFtalDiscount
  forPicking: boolean;        // false for "לא לליקוט" customers
  lastActivity?: string;      // newest order/delivery/invoice date (doc 1,2,4,6,11), YYYY-MM-DD
  active: boolean;            // lastActivity within the last 365 days
};

type PriceResult = {
  itemkey: string; accountKey: string; qty: number;   // qty in units (for quantity tiers)
  unitPrice: number;          // price before discount
  discountPct: number;
  netUnitPrice: number;       // unitPrice * (1 - discountPct/100), rounded to 0.01
  source: 'special' | 'special-central' | 'pricelist';
  // special = customer special price; special-central = via the chain's central account (AssignKey);
  // pricelist = price list (+ customer discount from Discounts, if any)
};

type ProducedDoc = { stockId: number; documentId: number; docTypeName: string; docNumber: number; date: string; total?: number };
type Document = {
  stockId: number;            // Stock.ID of the order (app order number)
  docNumber: number;          // Hashavshevet DocNumber (0 while it is a temp order)
  documentId: number;         // 11 הזמנת סוכן | 6 הזמנה | 19 העברה בין מחסנים (transfer customers, e.g. 10830)
  docTypeName: string;        // DocumentsDef.DocName
  accountKey: string; customerName: string; agent?: number;
  date: string;               // Stock.IssueDate, YYYY-MM-DD
  total?: number;             // Stock.TFtal (incl. VAT)
  status: 'open' | 'produced';
  picked: boolean;            // ExtraText2 starts with 'לוקט' (warehouse app marker)
  picker?: string;            // name from 'לוקט - <name>'
  pickedMarker?: string;      // raw ExtraText2
  orderNote?: string;         // agent's note (Stock.Remarks without the picker line, prefix removed) - also on list/queue rows (reply 106)
  producedDocs: ProducedDoc[];  // via StockMoves.BaseMoveID, 2 levels (order -> ת.משלוח -> חשבונית)
};
// DocumentID names: 1 חשבונית מס, 2 חשבונית מס/קבלה, 4 תעודת משלוח, 6 הזמנה, 11 הזמנת סוכן, 31 קבלה (not linked to orders)

type DocumentDetail = Document & {
  totalBeforeVat?: number; vatPct?: number; orderDiscountPct: number; remarks?: string;
  pickNote?: string;          // picker's note (prefix removed) - line 'הערת מלקט: …' of Stock.Remarks, written by /picking/:id/finish
  pickNotes?: string;         // the same line as stored (compat; older picks: 'ליקוט: …' in Stock.ExtraRemarks)
  orderNote?: string;         // agent's note (prefix removed) - line 'הערת סוכן: …' of Stock.Remarks, from POST /orders `note`
  customer: { address?: string; city?: string; phone?: string; email?: string; taxId?: string };
  lines: { itemkey: string; name: string; qty: number; unit?: string; unitPrice: number;
           discountPct: number; lineTotal: number; onHand?: number /* warehouse-1 stock */; units: number /* = qty, total units */; packs?: number; packSize?: number; packLabel?: 'קרטון' | 'חבילה' /* inferred: size line = bundle, else the pack dividing units evenly (carton first); absent when unknown */; isShipping?: true; isPacking?: true; packingLabel?: 'חבילות' | 'משטחים'; lineId: number; size?: string }[];  // onHand = warehouse-1 stock now; M1001/M1002 flagged, not removed
};

type ApiError = { error: { code: string; message: string } };  // message in Hebrew, show as-is
```

## Endpoints

**Caller headers (H1, reply 100).** The web proxy - the only holder of `BRIDGE_TOKEN` - sends `x-app-role`
(`agent` | `picker` | `admin` | `superadmin` | '') and `x-app-agent` (a number or ''); the bridge trusts them.
- **agent:** customer-scoped routes require `Accounts.Agent === x-app-agent`, else **403 FORBIDDEN**: `GET /price`,
  `POST /prices`, `POST /orders` (its `accountKey`), `GET /customers/:key/balance`, `POST /documents/status` (every
  stockId's customer). `GET /documents/:id` of another agent's customer → 404.
- **picker:** 403 on `/price`, `/prices`, `/orders`, `/customers/:key/balance`; `GET /documents/:id` only for **open
  (Status 0) doc 11/19**, else 404.
- **admin / superadmin / system**: unrestricted (`system` = scripts / the operator, sent explicitly).
- **missing, '' or unknown role → least privilege (default-deny, reply 108):** 403 on the customer routes above, `GET /documents/:id` only for open doc 11/19 (like picker).

- `GET /health` → `{ ok: true }` (no auth)
- `GET /items?shownOnSite=1[&category=<main or sub>][&search=<key/name/barcode>]` → `Item[]` (cached 60s)
- `GET /items/:itemkey` → `Item` (with `cells` + stock per cell if matrix) · 404 if unknown
- `GET /customers/groups[?groups=13,14,15]` (admin/superadmin/system) → `[{ sortGroup, accounts, samples: [{ accountKey, name }] }]` (customer-list rules; default = the configured groups). `GET /customers/:key/flags` is admin/superadmin/system only too.
- `GET /customers[?agent=:agentId][&q=]` → `Customer[]` (SortGroup in `CUSTOMER_SORT_GROUPS`, default 10-16) - **active only** (`Accounts.Dumi = 0`; any other value = לא פעיל, reply 92) - ordered: for an all-digit `q` exact accountKey → starts with → contains
  → others; then `active` before dormant; then name (he). `agent=0` or missing = **all** customers (admin); `agent=:id` = that agent's
  customers. `q` = name or accountKey contains (works with both). Customers = Accounts.SortGroup 10/11/12, Dumi≠1, named,
  and not marked "לא פעיל" in the name.
- `GET /stock/:itemkey` → `{ itemkey, qty }` · matrix: `{ itemkey, qty: <sum>, cells: [{ itemkey, qty }] }`
- `GET /price?account=&item=&qty=` → `PriceResult`
- `POST /prices` `{ account, items: [{ itemkey, qty? }] }` (max 500) → `PriceResult[]` (bulk, for the catalog grid). **Cache-first** (reply 81): resolved in memory - items/list-1 prices/matrix fathers cached 60 min (background), the account's discounts + special prices cached 30 min (loaded on its first request). Items created since the last load, or customers on a non-1 price list, fall back to SQL.
- `GET /picking/queue[?agent=][&q=][&state=waiting|picked][&limit=200][&offset=0]` → `Document[]` (read-only), **oldest first**. Cached 30 s per exact query; cleared by POST /orders and POST /picking/:id/finish.
- `GET /picking/queue?state=picked&includeProducedToday=1` (manager): also the picked doc-11 orders with a document produced from them **today**; those rows add `produced: true, producedDate: 'YYYY-MM-DD'`.
- `POST /documents/status` `{ stockIds: number[] }` (max 500) → `{ [stockId]: 'open' | 'produced' | 'gone' }` - one indexed query (open = Status 0, produced = any other, gone = no such document).
  Open agent orders (doc 11, Status 0) + open transfers (doc 19) of transfer customers (10830). `waiting` (default) = no picker marker; `picked` = ExtraText2 `לוקט - <name>`
  (picked, waiting for production in Hashavshevet). Same row shape as /documents incl. `picked`, `picker`, `pickedMarker`.
- `POST /picking/:stockId/approve-surplus[?dryRun=1]` **(WRITES; admin/superadmin only, else 403 - reply 118)** - the ONLY way a line
  increases. Body `{ approver, lines: [{ itemkey, size?, ordered, newQty }] }` (`newQty` safe integer > `ordered` >= 0, else 422
  `BAD_QTY`). One transaction, Stock row + lines locked: doc must be open 11/19 (else 409 `NOT_OPEN`); each line matched by itemkey
  (+ size = `Details`; a no-size request matches only no-size lines; duplicates -> the last one holding `ordered`) and must hold
  exactly `ordered` now (else 409 `STALE`, nothing written - replay-safe). Sets `Quantity = newQty` (absolute), TFtal/TftalVat from
  the document's own Price/DiscountPrc, header totals recomputed; `Stock.ExtraText4 = 'עודף אושר - <approver>'`. Packing lines -> 422
  `BAD_LINE`; unknown -> 422 `ITEM_NOT_IN_ORDER`. → `{ ok, stockId, dryRun, approver, approverField, lines: [{ itemkey, size?, from, to }], totals }`.
- `POST /picking/:stockId/finish[?dryRun=1]` **(WRITES to Hashavshevet)** body `{ picker, notes?, lines: [{ itemkey, size?, pickedQty }] }` (`size` targets only that size's line)
  → `{ ok, stockId, dryRun, picker, notesField, notes, shortages: [{ itemkey, size?, ordered, picked, action: 'reduced'|'deleted' }] (never increases - surplus only via approve-surplus), totals: { net, gross } }`.
  One transaction, only on doc 11 with Status 0: pickedQty ≥ ordered → unchanged; 0 < pickedQty < ordered → line reduced
  (Quantity/TFtal/TftalVat/Supply/Base/PurchQuantity); 0 → line deleted; header TFtalVat/TFtal recomputed;
  `Stock.ExtraText2 = 'לוקט - <picker>'`; notes go on their own line in `Stock.Remarks` (visible הערות) under the agent's line, as `הערת מלקט: <notes>` (CRLF) (a re-run replaces the previous `ליקוט:` part). Never produces the document.
  Items not listed are untouched. **M1001/M1002 (packing/pallets, reply 86):** if sent, the line is set to that quantity (may exceed the seed); **any packing line whose final quantity is 0 is deleted** - sent as 0, or not sent and still at its 0 seed (reply 94); response `packing: [{ itemkey, qty, action: 'set'|'deleted'|'unchanged' }]`. Errors: 400 BAD_REQUEST/BAD_LINE, 403 WRITE_DISABLED (real customers
  before `ORDER_WRITE_ENABLED=1`), 404 DOC_NOT_FOUND, 409 NOT_OPEN/TREE_UNSUPPORTED, 422 ITEM_NOT_IN_ORDER, 501 NO_PERMISSION (GRANT missing).
- `GET /customers/:accountKey/balance[?agent=:id]` → `{ accountKey, customerName, agent?, balance, obligo, maxCredit?, maxObligo? }`
  (₪; `balance` = Accounts.Balance raw: **negative = customer owes us** (יתרה לתשלום; the web shows -balance); `obligo` = Accounts.Obligo). 403 if `agent` isn't the customer's agent.
- `GET /stats?scope=account|agent|all&account=&agent=&from=YYYY-MM-DD&to=YYYY-MM-DD[&compare=1][&central=1]` →
  `{ period:{from,to}, sales, returns, ordersCount, payments, topItems:[{itemkey,name,qty,value}], byAgent?:[{agentId,agentName,sales,ordersCount,payments}], previous?:{sales,returns,ordersCount,payments} }`.
  Mapping (DocumentID): **sales** 1,2,9,37,87 · **returns** 3,73 · **ordersCount** 6,11 · **payments** 31, 43 העברה ישירה לבנק (+2,87 invoice-receipts).
  sales/returns/topItems.value = net of VAT after the order discount; payments = incl. VAT. By Stock.ValueDate, cancelled docs excluded.
  Also: `activeCustomers` (distinct customers with a sale in range; also in `previous`), `topCustomers:[{accountKey,name,sales,ordersCount,branches?}]` (with `central=1`: rolled up to the central account Accounts.AssignKey, `branches` = accounts in the row)
  (top 10 by sales), `series:[{date,sales,payments}]` (ascending, zero-filled; bucket = day ≤90 days, week ≤630 days, else month;
  date = bucket start, first bucket clamped to `from`), `pipeline:{awaitingPicking:{count,value},awaitingProduction:{count,value}}`
  (right now: open doc 11 without / with the 'לוקט' marker, net ₪), `openBalance` (right now: Σ of the scope's customers' balances, same sign as /balance), `topCategories:[{name,sales,qty}]` (top 10 main categories
  by net line sales in range; NoteID 22, matrix cells use the parent's category, missing → 'ללא קטגוריה').
  byAgent only for scope=all; previous = same-length period ending the day before `from`. Max range 800 days; cached 3 min.
  With `agent=:id` (agent user): scope=all → 403; scope=account → 403 unless that agent's customer.
  **Caller (reply 175 C):** `x-app-role` admin / superadmin / system → as above, the query's `agent` decides. Role `agent` → the agent is **always `x-app-agent`**, whatever the query says (403 without a number), so scope=all → 403 and scope=account only for their own customer. Picker / missing / unknown role → 403.
- **`GET /reports/sales` — sales report (דוח מכר) for the manager screen (replies 169-175).**
  - **Caller:** the web app's own server for a logged-in manager, through the proxy. `x-app-role` admin / superadmin / system only; anything else (agent, picker, missing, unknown) → 403. Not on the proxy allowlist for agent / picker.
  - **Request:** `?from=YYYY-MM-DD&to=YYYY-MM-DD&by=agent|customer|item|category|month[&scope=all|agent|account][&agent=<n>][&account=<key>][&central=1][&fresh=1]`. `from` / `to` / `by` required; range ≤ 800 days. `agent` only with `scope=agent` (and required there), `account` only with `scope=account` (and required there), `central=1` only with `by=customer` (branches roll up to the central account, as in /stats). `fresh=1` skips the report's cache. **Any other parameter, a parameter given twice, or a bad value → 400.**
  - **Response:** `{ period:{from,to}, by, scope, rows:[Row], special:[Special], totals, truncated, rowLimit: 1000, checks:{ totalsMatchStats, rowsSumToTotals }, reconciliation? }`.
    - `Row = { key, name, salesNet, returnsNet, net, salesGross, qty, returnsQty, ordersCount, invoicesCount }`. `key` / `name`: agent → number (0 = "ללא סוכן") / name; customer → accountKey / name; item → the **model's** itemkey / name (variants are rolled up, see below); category → the category name (missing → "ללא קטגוריה") twice; month → `YYYY-MM` twice.
    - `totals` = the same fields without key / name, **always over all data**, never the sum of the returned rows.
    - Sort: `salesNet` descending, then `key` ascending. `by=month`: `key` ascending. At most 1000 rows; `truncated: true` when more exist.
    - **Rows with orders or returns but no sales are included.**
  - **Definitions — the same as /stats, from the same code (`STAT_DOCS`, the net-of-VAT expression, the scope filter):**
    - Sales documents 1, 2, 9, 37, 87; return documents 3, 73; order documents 6, 11. By `Stock.ValueDate`, cancelled excluded. **Temp (Status 0) documents count, as in /stats. There is no SortGroup filter, as in /stats' totals.**
    - `salesNet`, `returnsNet`: net of VAT, after the document discount. `net = salesNet − returnsNet`.
    - `salesGross`: **sales including VAT, before returns** — not comparable to `net`. Column header: "מכירות כולל מע\"מ, לפני החזרות". For agent / customer / month it is Σ `Stock.TFtal`, the **document** total, one row per document, never joined to lines. For item / category it is Σ line total × (1 + the document's VAT rate).
    - `qty`: units on **sales** documents only (item lines, shipping lines excluded). `returnsQty`: units on return documents, separate, never netted into `qty`.
    - **Returns sign is per document:** every line of a return document is multiplied by that document's sign (−1 when the document total is negative, else +1), so mixed-sign lines net inside their document exactly as the document total does. No per-line ABS.
    - `ordersCount`: **order documents (6 / 11)** in range — what /stats counts. Returns and invoices never count toward it. `invoicesCount`: distinct sales documents.
      - agent / customer / month: each document belongs to one row, so Σ rows = `totals`.
      - **item / category: the number of distinct documents that contain the item / a category item — NOT summable across rows.** `totals.ordersCount` / `totals.invoicesCount` are COUNT(DISTINCT document) over all data.
    - `by=agent` = the customer's **current** agent (`Accounts.Agent`), as in /stats `byAgent`, not the agent on the document.
    - `by=month` = calendar month of `ValueDate`; the first and last months are partial when the range cuts them.
    - **`by=item` = one row per MODEL (reply 180), always, in every scope (so the agent / customer drill-down too).** Each sold or ordered item key is mapped to exactly one model and the variants' rows are summed; `invoicesCount` / `ordersCount` are the DISTINCT documents holding any variant of the model (one invoice with five sizes = 1). The row shape is unchanged. Parent rule, one parent per item:
      1. a matrix cell → its matrix father; a "parent SKU" note on a cell is ignored, also when the father is not in `Items`. A cell = an `IMatrixItems` row whose `FItemKey` is non-empty and differs from `ItemKey`; a row pointing at nothing or at itself does not count, and that item's note is read;
      2. any other item → its "parent SKU" note (ExtraNotes 36);
      3. several candidates in one source → the smallest key;
      4. a parent that is not in `Items`, or is the item itself → none: the item stays its own row under its own name;
      5. chains are followed to the top (a model that itself has a parent), at most 5 levels; a cycle or a deeper chain → the item stays itself.
      Keys match trimmed and case-insensitively; SQL rows that fold into one key are added together. `name` = always `Items.ItemName` of the row's key, in any row order; only an item that is not in `Items` keeps its name from the lines. **The parent map is cached for one hour and `fresh=1` does not refresh it**: a new parent / child assignment shows up to an hour later. The response also carries `groups` (models in all, before the 1000 cut) and `variants` (item keys they were folded from).
    - **`by=category` is not affected**: it folds the same variant rows by each variant's own category, as /stats `topCategories` does. Its response carries `groups` (categories) and `variants` too.
  - **`special` (only `by=item|category`), each `{ key, name, salesNet, returnsNet, net, salesGross }`:**
    - `SHIPPING` "משלוח ואריזה": the M1001 / M1002 lines. `UNASSIGNED` "לא משויך": the document totals minus all lines (items + shipping) — the document discount, rounding, lines outside Tree 0 / 1.
    - **Both are computed over ALL rows, not the 1000 returned.** So Σ `rows` + Σ `special` = `totals` (salesNet, returnsNet, net, salesGross) **only when `truncated` is false**.
    - `UNASSIGNED` is a difference, so it always closes the sum and proves nothing by itself. The independent check is `reconciliation: { unassignedPct, expectedDiscountPct, unexplainedPct, warn }`, all as % of `totals.salesNet`: `expectedDiscountPct` = the document discount the lines imply (Σ document lines × `Stock.DiscountPrc`), `unexplainedPct` = the part of `UNASSIGNED` that discount does not explain. `warn: true` when |unexplainedPct| is above the threshold (1% until measured; env `REPORT_UNEXPLAINED_WARN_PCT`) → show a warning on the screen.
    - **Not yet verified on real data:** that `StockMoves.TFtal` is ex-VAT and before the document discount. If it is not, `unexplainedPct` will show it. Managers do not use item / category before that measurement.
  - **`checks`:** `totalsMatchStats` = the report's own totals query equals /stats' `totals()` for the same range and scope (salesNet = `sales`, returnsNet = `returns`, `ordersCount`), compared on unrounded sums with a tolerance of ₪0.01 (plus /stats' own rounding); `false` is also logged as an error. `rowsSumToTotals` = Σ rows equals totals (agent / customer / month, not truncated; otherwise `null`). The equality with /stats is by construction only for those three fields; `salesGross`, `qty`, `returnsQty`, `invoicesCount` come from the report's header query, which has the **same WHERE** as `totals()`.
  - **Rounding:** every amount is rounded to 2 decimals on output, so Σ of rounded rows can differ from the rounded total by a few agorot.
  - **Cache:** 60 s (its own; /stats keeps 3 min) — so the two screens can differ for up to 3 minutes after a new document. Compare them with `fresh=1` and a fresh /stats.
  - **Load:** the `ro` login; a report's queries run one after another; **one report at a time** — a second request waits up to 5 s for the slot, then **429 `REPORT_BUSY`**. No query of a report starts after 30 s (**503 `REPORT_TIMEOUT`**); each query has the pool's own 30 s timeout. Worst case for one request: 5 s wait + 30 s + one query already in flight (≤ 30 s) — **the web's timeout must be above that, or it must treat its own timeout as "busy, try again"**.
  - **Log line:** `report sales role= by= scope= days= rows= truncated= statsMatch= [unassignedPct= unexplainedPct=] ms=` — no names, keys or amounts.
  - **Export:** the bridge returns JSON only. Whatever writes a CSV / Excel file must neutralise cells starting with `= + - @`.
- `GET /rulers/usage` → `[{ code, lastSold: 'YYYY-MM-DD'|null, items12m, items }]` per size-ruler code (NoteID 25): newest sale
  (doc 1/2/4/11 line, model or matrix cell) within the last 2 years (null = none), items sold in the last 12 months, items using it. Cached 12 h.
- `GET /documents/:stockId[?agent=:id]` → `DocumentDetail` (404 if not a customer document, or not that agent's customer)
- `GET /documents?account=<exact accountKey>` filters to one customer exactly (wins over `q`; with `agent`, another agent's
  customer returns []). `GET /picking/queue?account=` works the same.
- `GET /documents?…&from=YYYY-MM-DD&to=YYYY-MM-DD` filters by `date` (Stock.IssueDate), inclusive; either may be omitted; bad format → 400.
- `GET /documents?agent=&status=all|open|produced&q=&limit=50&offset=0` → `Document[]`, newest first (limit max 200).
- **Receipts and credits in `GET /documents` (replies 141 / 145):** the list also carries collection and credit documents, interleaved by `stockId`, newest first. Same `Document` shape; `total` = `TFtal`, `status` = the real status (`produced` once issued), `producedDocs: []`, `picked: false`.
  - **Receipts, `isReceipt: true`:** `documentId` 31 קבלה, 43 העברה ישירה לבנק (`RECEIPT_DOC_IDS`). Payment-only, no product lines.
  - **Credits, `isCredit: true`:** `documentId` 3 חשבונית מס זיכוי, 73 חשבונית זיכוי סוכן (`CREDIT_DOC_IDS`). These have product lines; `GET /documents/:id` works for them.
  - Decide by the flags, not by a hardcoded id.
  - Same `agent` / `account` / `from` / `to` / `q` filters as orders. **Not** subject to `status`. Cancelled and unissued (temp, Status 0) documents are left out, so a listed row's `status` is always `produced`.
  - Only for admin / superadmin / system and role `agent`; picker / unknown role get none. `receipts=0` leaves them out.
  - Paging: page k carries the receipts between its own lowest order and the previous page's lowest order (page 1: no upper bound; the last page: everything older), so no receipt is lost or repeated between pages. A page may hold more than `limit` rows (up to 500 extra); keep paging by the number of **orders** (rows with neither flag). A page past the last order is empty.
  - **`envelope=1` (reply 167):** the response becomes `{ rows: Document[], truncated: { orders: boolean, receipts: boolean }, receiptsFailed: boolean }` instead of the bare array. `truncated.orders` = more orders exist after this page (the page holds `limit` orders and at least one more matches); `truncated.receipts` = more than 500 receipts / credits fell in this page's range and the oldest were left out. Either one true → show "מוצגים N אחרונים — צמצם טווח". The envelope also carries **`receiptsFailed: boolean`** (reply 175): `true` = the receipts read failed and `rows` hold orders only — not the same as "nothing was cut". Without `envelope=1` the bare array is returned as before.
- **List scoping (reply 143):** on `GET /documents` and `GET /picking/queue`, role `agent` always gets their own `x-app-agent`, whatever `agent=` says (403 without a number).
  - Never in `/picking/queue`.
  `agent=0`/missing = all (admin). `q` = customer name/accountKey, or a number = order Stock.ID / its DocNumber /
  the DocNumber of a document produced from it. `status`: open = Stock.Status 0, produced = anything else.
- `POST /sync` → full catalog refresh Hashavshevet → Supabase (`items`, `item_variants`, ruler codes); returns
  `{ items, shown, variants, rulers, deactivated, ms }` (also runs at start + every `SYNC_INTERVAL_MIN`).
  Supabase `items.item_seq` = Items.ID (identity = creation order; newest = highest), written on the full sync.
  Supabase `items.stock` = warehouse-1 stock (vBalItemWarehouse; parents of variants rolled up as in `Item.stock`) is refreshed by a light stock sync every
  `STOCK_SYNC_MIN` (30) min, all day, plus on every full sync; written only once the `stock` column exists.
  `GET /sync` → `{ running, last }`. Images/colors/categories are app-layer and never touched.
- `POST /orders[?dryRun=1]` → create a temp order (DocNumber 0, Status 0):
  ```jsonc
  // body
  {
    "accountKey": "10",
    "orderKind": "picking" | "future",      // picking -> DocumentID 11 "הזמנת סוכן", future -> DocumentID 6 "הזמנה"
    "clientRef": "3f2c…",                    // optional one-time id per submit ([A-Za-z0-9_-]{8,64}); a resend with the same ref writes nothing and returns { stockId, documentId, duplicate: true, status } (reply 130)
    "note": "...",                           // optional, agent's order note -> Stock.Remarks as "הערת סוכן: <note>" (reply 70/74)
    "remarks": "...",                        // optional -> Stock.Remarks (joined after note with " | "; cut to the column size)
    "orderDiscountPct": 0,                  // optional, header-level discount % (Stock.DiscountPrc/DiscountPrcR)
    "lines": [ { "itemkey": "WF3400036", "qty": 2, "unit": "carton" | "bundle", "price"?: 8.55, "discountPct"?: 0, "size"?: "2-4" } ],
    "shipping": { "carton": 1, "pallet": 0 } // picking only -> M1001 / M1002: both always written, last, qty = this seed (default 0), customer's price; the picker sets the real qty on finish
  }
  // 200 response
  { "stockId": 117030, "dryRun": false, "documentId": 11,
    "totals": { "net": 352, "orderDiscountPct": 5, "netAfterDiscount": 334.4, "vatPrc": 18, "gross": 394.59 },
    "lines": [ { "itemKey": "...", "quantity": 32, "price": 11, "discountPrc": 0, "priceSource": "base" } ] }
  // ?dryRun=1: full validation + write inside a rolled-back transaction; stockId = null, nothing saved
  ```
  - `qty` is in cartons/bundles; the bridge writes units (qty × perCarton / perBundle).
  - `size` (ruler products, ≤ 20 chars): each line stays its own StockMoves line (never merged); size → `StockMoves.Details`
    and appended to the line name as ` - מידה <size>`. Response lines echo `size`.
  - **Transfer customers (10830):** the same payload is written as a temp **doc 19 "העברה בין מחסנים"** (warehouse 1 → 10830:
    header `TransStore 1` / `Warehouse 10830`, lines `Warehouse 10830`), header **TFtal = TFtalVat = net** (no VAT), **no
    M1001/M1002**, whatever `orderKind` is. Response adds `transfer: { from, to }`, `documentId: 19`.
  - Writes are allowed for accounts in `WRITE_TEST_ACCOUNTS` (default `10`) until `ORDER_WRITE_ENABLED=1`.
  - **Pricing is the bridge's (reply 68):** every line is priced by the resolver (same as /price: special → discount code → price list)
    and written as **base `Price` + `DiscountPrc`** (not a baked net). Matrix cells fall back to their model (IMatrixItems):
    cell special > model special > discount by the cell's code (else the model's) > cell list (else the model's). A special
    wins only when VALID + ACTIVE: `ValidDate <= date <= EndDate` and `SpecialPrices.Active = 0` (the DB flag is inverted: 0 = פעיל);
    `PRICE_SPECIAL_RULE=always|newer` selects older rules; `/price`
    then adds `specialFrom: <model>` when the special came from the model.
  - **H2 (reply 100): prices are server-only.** The client's line `price`/`discountPct` and `orderDiscountPct` are **ignored**
    (a resolved price of 0 is valid; no resolved price → `NO_PRICE`). Only `x-app-role` admin/superadmin sending
    **`priceOverride: true`** may set them; each override is logged and the line has `priceSource: 'override'`. If the app's
    net differs from the bridge's, the response line adds `webNet` and bridge.log records `price differs …`.
  - **H4:** a line `size` must be one of the item's ruler sizes (Supabase `rulers.sizes`, cached 30 min) → else 422 `BAD_SIZE`;
    a size on an item without a ruler is rejected; a ruler with no sizes filled in yet is not checked.
  - Matrix: one line per cell SKU (`cells[].itemkey`); the cell inherits shownOnSite/pack sizes/ignoreStock from its parent.
  - Errors: 422 `ApiError` with codes `NO_ACCOUNT, ACCOUNT_NOT_FOUND, ACCOUNT_INACTIVE, BAD_KIND, NO_LINES, BAD_LINE,
    BAD_SHIPPING, BAD_DISCOUNT, BAD_SIZE, BAD_NOTE, BAD_REF, REF_REUSED, ITEM_NOT_FOUND, ITEM_INACTIVE, ITEM_HIDDEN, NO_PACKING, NO_STOCK, NO_PRICE,
    WRITE_DISABLED`; 400 `BAD_JSON/BAD_REQUEST`; 401 `UNAUTHORIZED`; 403 `FORBIDDEN` (H1); 500 `INTERNAL/SCHEMA`.

## Push events fired by the bridge (POST PUSH_EVENT_URL, header x-push-secret)
- new doc-11 order not made by the app → `agent_order_received` (agentId = Accounts.Agent) + `order_picking` (agentId null)
- new חשבונית/ח.מ-קבלה/ת.משלוח produced from an order → `agent_order_produced` (agentId) + `order_produced` (null)
- body `{ key, agentId, title, body, url }`, Hebrew texts; polled every 60 s; no replay after a restart.

## Rules the bridge enforces (server owns)
- Write only temp orders (Status=0, DocNumber=0, flat Tree=0 lines, LineNum 0, StockID=Stock.ID). Never delete docs.
- Header like the app: ExtraText3 'הזמנת אפליקציה'; PrintStyle = customer card (AccDocRpt) for the doc type, else DocumentsDef default.
- Order unit = carton or bundle (no single units). Item must be active and "מוצג באתר".
- Picking order: **allowed above warehouse-1 stock** (Gil, reply 96); the response adds `overStock: [{ itemKey, stock, units }]` for those lines. `NO_STOCK` only with `ORDER_STOCK_CHECK=1`. Future order: no stock check, no shipping lines.
- Pricing (locked, 91.5% backtest): special price (SpecialPrices header + SpecialPricesMoves price) on the customer,
  else on its central account (AssignKey), latest valid date range, quantity tier; else price list − Discounts %.
  The written price is display-only - Hashavshevet re-fetches prices when the order is issued.
- Real customers are written only when `ORDER_WRITE_ENABLED=1` on the server; until then only account 10 commits (`WRITE_DISABLED`).
