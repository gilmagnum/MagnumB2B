// Sales report (דוח מכר) for the manager screen: GET /reports/sales (LOCAL replies 169-175).
// Read-only, 'ro' login. The sales definition is /stats' own, IMPORTED from stats.js (never copied):
// same documents (STAT_DOCS), same net-of-VAT expression, same ValueDate window, same scope filter,
// cancelled documents excluded, Status 0 (temp) documents counted - exactly as /stats does.
// There is NO SortGroup filter here, because totals() in stats.js has none.
//
// Two kinds of breakdown:
//   header level (agent | customer | month): one row per document, never joined to lines.
//   line level   (item | category): sums of StockMoves lines; what the lines do not explain of the
//     document totals is shown, never hidden: SHIPPING (M1001/M1002 lines) and UNASSIGNED (document
//     total minus all lines = document discount, rounding, lines outside Tree 0/1).
import { query, sql } from './db.js';
import {
  STAT_DOCS, MAX_DAYS, SHIPPING, StatsError, parseDay, scopeFilter, totals, itemCategories, agentNames,
} from './stats.js';

export const ROW_LIMIT = 1000; // rows returned; totals are always over all data
const ITEM_CEILING = 20000; // hard ceiling on the internal per-item aggregate
const PAIR_CEILING = 300000; // hard ceiling on (document, item) pairs for the category counts
const WAIT_MS = 5000; // a second report waits this long for the single slot, then 429
const BUDGET_MS = 30_000; // no further query of a report starts after this long (503)
const CACHE_MS = 60_000;
const CACHE_MAX = 20;
const TOLERANCE = 0.01; // on unrounded sums
const WARN_PCT = Number(process.env.REPORT_UNEXPLAINED_WARN_PCT || 1); // set after the off-hours measurement

export const BYS = ['agent', 'customer', 'item', 'category', 'month'];
const SCOPES = ['all', 'agent', 'account'];
const PARAMS = ['from', 'to', 'by', 'scope', 'agent', 'account', 'central', 'fresh'];
const NO_CATEGORY = 'ללא קטגוריה';

export class ReportError extends StatsError {}
const bad = (message) => new ReportError(400, 'BAD_REQUEST', message);

const round2 = (n) => Math.round(((n ?? 0) + Number.EPSILON) * 100) / 100;
const trim = (v) => (typeof v === 'string' ? v.trim() : v);
const inList = (ids) => ids.map(Number).join(',');
const SALES = inList(STAT_DOCS.sales);
const RETURNS = inList(STAT_DOCS.returns);
const ORDERS = inList(STAT_DOCS.orders);
const SHIP = SHIPPING.map((k) => `'${k}'`).join(',');
const NET = 's.TFtal / (1 + ISNULL(s.VatPrc, 0) / 100)'; // = the expression in stats.js totals()
const DOC_SIGN = 'CASE WHEN s.TFtal < 0 THEN -1 ELSE 1 END'; // a return's lines follow their document's sign
const RANGE = 's.ValueDate >= @from AND s.ValueDate < DATEADD(day, 1, @to)';
const LIVE = 'ISNULL(s.DocCancel, 0) = 0';
const ITEM_LINES = `m.Tree IN (0, 1) AND m.ItemKey NOT IN (${SHIP})`;

// --- request ------------------------------------------------------------------------------
// Closed lists only; anything unknown, repeated or out of place is a 400. Pure (tested).
export function parseReportParams(q) {
  for (const name of new Set(q.keys())) {
    if (!PARAMS.includes(name)) throw bad(`פרמטר לא מוכר: ${name}`);
    if (q.getAll(name).length > 1) throw bad(`פרמטר כפול: ${name}`);
  }
  const by = q.get('by');
  if (!BYS.includes(by)) throw bad('by לא תקין');
  const scope = q.get('scope') ?? 'all';
  if (!SCOPES.includes(scope)) throw bad('scope לא תקין');
  const agentRaw = q.get('agent');
  const account = q.get('account')?.trim() || undefined;
  if (scope === 'agent' ? !/^[1-9]\d{0,8}$/.test(agentRaw ?? '') : agentRaw !== null) throw bad('agent רק עם scope=agent, מספר חיובי');
  if (scope === 'account' ? !account : q.get('account') !== null) throw bad('account רק עם scope=account');
  for (const flag of ['central', 'fresh']) if (q.get(flag) !== null && q.get(flag) !== '1') throw bad(`${flag} לא תקין`);
  const central = q.get('central') === '1';
  if (central && by !== 'customer') throw bad('central רק עם by=customer');
  const from = parseDay(q.get('from'), 'from');
  const to = parseDay(q.get('to'), 'to');
  if (to < from) throw bad('to לפני from');
  if ((to - from) / 86_400_000 > MAX_DAYS) throw bad(`טווח עד ${MAX_DAYS} יום`);
  return {
    by, central, fresh: q.get('fresh') === '1', fromText: q.get('from'), toText: q.get('to'),
    range: { from, to },
    scope: { scope, account, agent: scope === 'agent' ? Number(agentRaw) : undefined },
  };
}

// --- queries ------------------------------------------------------------------------------
const rangeParams = (range) => ({ from: { type: sql.Date, value: range.from }, to: { type: sql.Date, value: range.to } });

// One row per document, grouped by a fixed key expression. The WHERE is totals()' own.
// qty / returnsQty come from the document's own item lines (correlated, never a join that could
// multiply the header amounts).
const HEADER_KEYS = {
  all: { key: 's.ID', name: "''" }, // the totals row: aggregated without GROUP BY
  agent: { key: 'ISNULL(a.Agent, 0)', name: "''" },
  customer: { key: 's.AccountKey', name: 'ISNULL(a.FullName, s.AccountName)' },
  central: { key: "ISNULL(NULLIF(LTRIM(RTRIM(a.AssignKey)), ''), s.AccountKey)", name: 'ISNULL(a.FullName, s.AccountName)' },
  month: { key: 'CONVERT(char(7), s.ValueDate, 126)', name: "''" },
};
async function headerRows(kind, range, scope, { top } = {}) {
  const params = rangeParams(range);
  const where = scopeFilter(scope, params);
  const k = HEADER_KEYS[kind];
  const named = kind === 'customer' || kind === 'central';
  const all = kind === 'all';
  return query(
    `SELECT ${top ? `TOP ${Number(top)}` : ''} ${all ? "'ALL'" : 'x.k'} AS k, ${named ? 'MAX(ISNULL(c.FullName, x.name))' : 'MAX(x.name)'} AS name,
            SUM(x.salesNet) AS salesNet, SUM(x.returnsNet) AS returnsNet, SUM(x.salesGross) AS salesGross,
            SUM(x.qty) AS qty, SUM(x.returnsQty) AS returnsQty,
            SUM(x.isOrder) AS ordersCount, SUM(x.isSale) AS invoicesCount
     FROM (
       SELECT ${k.key} AS k, ${k.name} AS name,
              CASE WHEN s.DocumentID IN (${SALES}) THEN ${NET} ELSE 0 END AS salesNet,
              CASE WHEN s.DocumentID IN (${RETURNS}) THEN ABS(${NET}) ELSE 0 END AS returnsNet,
              CASE WHEN s.DocumentID IN (${SALES}) THEN s.TFtal ELSE 0 END AS salesGross,
              CASE WHEN s.DocumentID IN (${SALES}) THEN ISNULL(l.q, 0) ELSE 0 END AS qty,
              CASE WHEN s.DocumentID IN (${RETURNS}) THEN ISNULL(l.q, 0) * ${DOC_SIGN} ELSE 0 END AS returnsQty,
              CASE WHEN s.DocumentID IN (${ORDERS}) THEN 1 ELSE 0 END AS isOrder,
              CASE WHEN s.DocumentID IN (${SALES}) THEN 1 ELSE 0 END AS isSale
       FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
       OUTER APPLY (SELECT SUM(m.Quantity) AS q FROM StockMoves m
                    WHERE m.StockID = s.ID AND s.DocumentID IN (${SALES},${RETURNS}) AND ${ITEM_LINES}) l
       WHERE ${RANGE} AND s.DocumentID IN (${SALES},${RETURNS},${ORDERS}) AND ${LIVE}${where}
     ) x
     ${named ? 'LEFT JOIN Accounts c ON c.AccountKey = x.k' : ''}
     ${all ? '' : `GROUP BY x.k ORDER BY ${kind === 'month' ? 'x.k ASC' : 'SUM(x.salesNet) DESC, x.k ASC'}`}`,
    params,
  );
}

// Item lines of the sales and return documents. shipping: the M1001/M1002 lines instead (one row).
async function lineRows(range, scope, { shipping = false } = {}) {
  const params = rangeParams(range);
  const where = scopeFilter(scope, params);
  return query(
    `SELECT TOP ${ITEM_CEILING} ${shipping ? "'SHIPPING'" : 'x.k'} AS k, MAX(x.name) AS name,
            SUM(x.salesNet) AS salesNet, SUM(x.returnsNet) AS returnsNet, SUM(x.salesGross) AS salesGross,
            SUM(x.qty) AS qty, SUM(x.returnsQty) AS returnsQty, COUNT(DISTINCT x.saleDoc) AS invoicesCount
     FROM (
       SELECT m.ItemKey AS k, m.ItemName AS name,
              CASE WHEN s.DocumentID IN (${SALES}) THEN m.TFtal ELSE 0 END AS salesNet,
              CASE WHEN s.DocumentID IN (${RETURNS}) THEN m.TFtal * ${DOC_SIGN} ELSE 0 END AS returnsNet,
              CASE WHEN s.DocumentID IN (${SALES}) THEN m.TFtal * (1 + ISNULL(s.VatPrc, 0) / 100) ELSE 0 END AS salesGross,
              CASE WHEN s.DocumentID IN (${SALES}) THEN m.Quantity ELSE 0 END AS qty,
              CASE WHEN s.DocumentID IN (${RETURNS}) THEN m.Quantity * ${DOC_SIGN} ELSE 0 END AS returnsQty,
              CASE WHEN s.DocumentID IN (${SALES}) THEN s.ID END AS saleDoc
       FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
       JOIN StockMoves m ON m.StockID = s.ID
       WHERE ${RANGE} AND s.DocumentID IN (${SALES},${RETURNS}) AND ${LIVE}${where}
         AND m.Tree IN (0, 1) AND m.ItemKey ${shipping ? '' : 'NOT '}IN (${SHIP})
     ) x
     ${shipping ? '' : 'GROUP BY x.k ORDER BY SUM(x.salesNet) DESC, x.k ASC'}`,
    params,
  );
}

// Orders (6 / 11) that contain each item: the per-item ordersCount, and items ordered but not sold.
async function orderItemRows(range, scope) {
  const params = rangeParams(range);
  const where = scopeFilter(scope, params);
  return query(
    `SELECT TOP ${ITEM_CEILING} m.ItemKey AS k, MAX(m.ItemName) AS name, COUNT(DISTINCT s.ID) AS ordersCount
     FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
     JOIN StockMoves m ON m.StockID = s.ID
     WHERE ${RANGE} AND s.DocumentID IN (${ORDERS}) AND ${LIVE}${where} AND ${ITEM_LINES}
     GROUP BY m.ItemKey`,
    params,
  );
}

// (document, item) pairs of sales and order documents: a category's distinct-document counts
// cannot be derived from its items' counts (one document holds many items of a category).
async function docItemPairs(range, scope) {
  const params = rangeParams(range);
  const where = scopeFilter(scope, params);
  return query(
    `SELECT DISTINCT TOP ${PAIR_CEILING} s.ID AS doc, CASE WHEN s.DocumentID IN (${ORDERS}) THEN 1 ELSE 0 END AS isOrder, m.ItemKey AS k
     FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
     JOIN StockMoves m ON m.StockID = s.ID
     WHERE ${RANGE} AND s.DocumentID IN (${SALES},${ORDERS}) AND ${LIVE}${where} AND ${ITEM_LINES}`,
    params,
  );
}

// Independent yardstick for UNASSIGNED (reply 175, fix 2): the document discount the lines imply,
// Σ over sales documents of (all Tree 0/1 lines) x Stock.DiscountPrc.
async function expectedDiscount(range, scope) {
  const params = rangeParams(range);
  const where = scopeFilter(scope, params);
  const [r] = await query(
    `SELECT SUM(ISNULL(l.t, 0) * ISNULL(s.DiscountPrc, 0) / 100) AS discount
     FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
     OUTER APPLY (SELECT SUM(m.TFtal) AS t FROM StockMoves m WHERE m.StockID = s.ID AND m.Tree IN (0, 1)) l
     WHERE ${RANGE} AND s.DocumentID IN (${SALES}) AND ${LIVE}${where}`,
    params,
  );
  return r?.discount ?? 0;
}

// --- variants -> model (reply 180) -----------------------------------------------------------
// by=item shows one row per MODEL. A variant's parent comes from the same two sources the stock
// roll-up uses (read.js CHILDREN_SQL): a matrix cell's father (IMatrixItems.FItemKey), or the
// "parent SKU" note (ExtraNotes 36). Those two can disagree, so each item gets exactly ONE parent:
//   1. a matrix cell -> its matrix father; the note is ignored for cells;
//   2. otherwise -> its note-36 parent;
//   3. several candidates inside one source -> the smallest key (fixed tie-break);
//   4. a parent that is not an item (absent from Items) or is the item itself -> no parent;
//   5. chains are followed to the top (a parent that is itself a variant), a cycle -> the item stays itself.
// Keys are matched trimmed and case-insensitively, as SQL Server compares them.
export const normKey = (k) => String(k ?? '').trim().toUpperCase();
const MAX_HOPS = 5;

/** matrix: [{ ItemKey, FItemKey }], notes: [{ KeF, Note }], items: [{ ItemKey, ItemName }]
 *  -> { modelOf(itemKey) -> { key, name? }, size } - key is the model's own spelling in Items. */
export function buildModelMap(matrix, notes, items) {
  const known = new Map(items.map((i) => [normKey(i.ItemKey), { key: String(i.ItemKey).trim(), name: (i.ItemName ?? '').trim() }]));
  const pick = (map, child, parent) => {
    const c = normKey(child);
    const p = normKey(parent);
    if (!c || !p || c === p || !known.has(p)) return;
    if (!map.has(c) || p < map.get(c)) map.set(c, p);
  };
  // A cell = a matrix row with a real father: a non-empty FItemKey that differs from ItemKey. A row
  // pointing at nothing or at itself does not make the item a cell, so its note is still read
  // (reply 181, fix 2). A cell whose father is missing from Items stays a cell: its note is ignored.
  const isCell = new Set(matrix.filter((r) => normKey(r.FItemKey) && normKey(r.FItemKey) !== normKey(r.ItemKey)).map((r) => normKey(r.ItemKey)));
  const cells = new Map();
  for (const r of matrix) pick(cells, r.ItemKey, r.FItemKey);
  const byNote = new Map();
  for (const r of notes) if (!isCell.has(normKey(r.KeF))) pick(byNote, r.KeF, r.Note);
  const parentOf = (c) => cells.get(c) ?? byNote.get(c);
  const top = new Map();
  const resolve = (start) => {
    if (top.has(start)) return top.get(start);
    const seen = new Set([start]);
    let cur = start;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const p = parentOf(cur);
      if (!p) break;
      if (seen.has(p)) { cur = start; break; } // cycle: the item stays itself
      seen.add(p);
      cur = p;
    }
    if (parentOf(cur) && cur !== start) cur = start; // deeper than MAX_HOPS: do not guess
    top.set(start, cur);
    return cur;
  };
  return {
    size: cells.size + byNote.size,
    modelOf(itemKey) {
      const n = normKey(itemKey);
      const m = resolve(n);
      // Always the Items entry (key spelling + name) when there is one, whichever row arrives first.
      return known.get(m) ?? { key: String(itemKey).trim() };
    },
  };
}

// The three small tables behind the map; cached 1 h (they change when the catalogue does).
let modelCache;
async function modelMap() {
  if (!modelCache || Date.now() - modelCache.at > 3600_000) {
    const map = (async () => buildModelMap(
      await query('SELECT ItemKey, FItemKey FROM IMatrixItems'),
      await query("SELECT KeF, Note FROM ExtraNotes WHERE NoteID = 36 AND LTRIM(RTRIM(ISNULL(Note, ''))) <> ''"),
      await query('SELECT ItemKey, ItemName FROM Items'),
    ))();
    modelCache = { at: Date.now(), map };
    map.catch(() => (modelCache = undefined));
  }
  return modelCache.map;
}

// --- shaping (pure, tested) ----------------------------------------------------------------
const MONEY = ['salesNet', 'returnsNet', 'salesGross'];
const num = (v) => Number(v) || 0;
const moneyOf = (r) => ({ salesNet: num(r.salesNet), returnsNet: num(r.returnsNet), salesGross: num(r.salesGross) });
const addMoney = (acc, r) => { for (const f of MONEY) acc[f] += num(r[f]); return acc; };
const zeroMoney = () => ({ salesNet: 0, returnsNet: 0, salesGross: 0 });
const shapeMoney = (m) => ({
  salesNet: round2(m.salesNet), returnsNet: round2(m.returnsNet), net: round2(m.salesNet - m.returnsNet), salesGross: round2(m.salesGross),
});
const bySalesThenKey = (x, y) => y.salesNet - x.salesNet || (String(x.key) < String(y.key) ? -1 : String(x.key) > String(y.key) ? 1 : 0);

// Item rows: sales / returns lines merged with the orders-per-item counts (an item that was only
// ordered, or only returned, still gets a row).
// idOf decides which SQL rows are the same item. SQL may hand back several rows that idOf folds
// together (a leading space, or letter case under a case-sensitive collation): they are ADDED into
// one row, never overwritten (reply 181, fix 1). The first spelling and name seen are shown.
// The counts of folded rows are added too; the line-level breakdowns do not use them (their
// document counts come from the (document, item) pairs).
export function mergeItemRows(lines, orders, idOf = trim) {
  const map = new Map();
  const rowOf = (r) => {
    const id = idOf(r.k);
    if (!map.has(id)) map.set(id, { key: trim(r.k), name: trim(r.name) ?? '', ...zeroMoney(), qty: 0, returnsQty: 0, ordersCount: 0, invoicesCount: 0 });
    return map.get(id);
  };
  for (const r of lines) {
    const row = rowOf(r);
    addMoney(row, r);
    row.qty += num(r.qty);
    row.returnsQty += num(r.returnsQty);
    row.invoicesCount += num(r.invoicesCount);
  }
  for (const o of orders) rowOf(o).ordersCount += num(o.ordersCount);
  return [...map.values()];
}

// Group item rows under a coarser key: money and units are summed; the document counts are the
// DISTINCT documents of the group, taken from the (document, item) pairs - never a sum of the items'
// own counts (one invoice with five sizes of a model is one invoice).
// groupOf(itemKey, itemRow?) -> { id, key, name }.
function foldItems(items, pairs, groupOf) {
  const map = new Map();
  const rowOf = (g) => {
    if (!map.has(g.id)) map.set(g.id, { key: g.key, name: g.name, ...zeroMoney(), qty: 0, returnsQty: 0, orders: new Set(), invoices: new Set() });
    return map.get(g.id);
  };
  for (const it of items) {
    const c = rowOf(groupOf(it.key, it));
    addMoney(c, it);
    c.qty += it.qty;
    c.returnsQty += it.returnsQty;
  }
  for (const p of pairs) {
    const c = rowOf(groupOf(p.k));
    (p.isOrder ? c.orders : c.invoices).add(p.doc);
  }
  return [...map.values()].map(({ orders, invoices, ...c }) => ({ ...c, ordersCount: orders.size, invoicesCount: invoices.size }));
}

// Category rows from item rows (variants keep their own category, exactly as /stats topCategories).
export function foldCategories(items, pairs, cats) {
  return foldItems(items, pairs, (k) => {
    const name = cats.get(trim(k)) ?? NO_CATEGORY;
    return { id: name, key: name, name };
  });
}

// Model rows from item rows (reply 180). Name: always Items.ItemName of the row's key; only an item
// that is not in Items at all falls back to its own name from the lines.
export function foldModels(items, pairs, models) {
  const ownName = new Map(items.map((it) => [normKey(it.key), it.name]));
  return foldItems(items, pairs, (k, it) => {
    const m = models.modelOf(k);
    const id = normKey(m.key);
    return { id, key: m.key, name: m.name || ownName.get(id) || it?.name || '' };
  });
}

/**
 * Pure assembly of the response.
 *   rows        all groups (unrounded), any order
 *   header      the header-level totals row (unrounded): salesNet, returnsNet, salesGross, qty, returnsQty, invoicesCount
 *   stats       totals() of stats.js for the same range + scope (rounded): sales, returns, ordersCount
 *   shipping    the SHIPPING line sums, or undefined for header-level breakdowns
 *   discount    the expected document discount (line level only)
 *   capped      an internal ceiling was hit, so the rows are not all the data
 */
export function buildReport({ by, rows, header, stats, shipping, discount = 0, capped = false, limit = ROW_LIMIT, warnPct = WARN_PCT, variants }) {
  const lineLevel = by === 'item' || by === 'category';
  const sorted = by === 'month' ? [...rows].sort((x, y) => (x.key < y.key ? -1 : 1)) : [...rows].sort(bySalesThenKey);
  const truncated = capped || sorted.length > limit;
  const totals = {
    ...shapeMoney(header), qty: round2(header.qty), returnsQty: round2(header.returnsQty),
    ordersCount: stats.ordersCount, invoicesCount: num(header.invoicesCount),
  };
  // Σ of ALL rows (not only the returned ones), unrounded.
  const sum = sorted.reduce(addMoney, zeroMoney());
  const special = [];
  let reconciliation;
  if (lineLevel) {
    const ship = moneyOf(shipping ?? {});
    const un = { salesNet: header.salesNet - sum.salesNet - ship.salesNet, returnsNet: header.returnsNet - sum.returnsNet - ship.returnsNet, salesGross: header.salesGross - sum.salesGross - ship.salesGross };
    special.push({ key: 'SHIPPING', name: 'משלוח ואריזה', ...shapeMoney(ship) }, { key: 'UNASSIGNED', name: 'לא משויך', ...shapeMoney(un) });
    // UNASSIGNED is a difference, so it always closes the sum; what proves anything is how much of
    // it the document discount explains. Percentages of sales only.
    const pct = (v) => (header.salesNet ? round2((v / header.salesNet) * 100) : 0);
    const unexplained = un.salesNet + discount;
    reconciliation = {
      unassignedPct: pct(un.salesNet), expectedDiscountPct: pct(-discount), unexplainedPct: pct(unexplained),
      warn: Math.abs(pct(unexplained)) > warnPct,
    };
  }
  const checks = {
    // the report's own header query against /stats' totals(): must be the same numbers
    totalsMatchStats: Math.abs(header.salesNet - stats.sales) <= TOLERANCE + 0.005
      && Math.abs(header.returnsNet - stats.returns) <= TOLERANCE + 0.005 && num(header.ordersCount) === stats.ordersCount,
    // header-level: Σ rows = totals when nothing is cut. Line level closes by construction (see reconciliation).
    rowsSumToTotals: truncated || lineLevel ? null
      : MONEY.every((f) => Math.abs(sum[f] - header[f]) <= TOLERANCE),
  };
  return {
    rows: sorted.slice(0, limit).map((r) => ({
      key: r.key, name: r.name, ...shapeMoney(r), qty: round2(r.qty), returnsQty: round2(r.returnsQty),
      ordersCount: num(r.ordersCount), invoicesCount: num(r.invoicesCount),
    })),
    special,
    totals,
    truncated,
    rowLimit: limit,
    checks,
    ...(reconciliation && { reconciliation }),
    // line level: how many groups exist in all, and how many item keys they were folded from
    ...(lineLevel && { groups: sorted.length, ...(variants !== undefined && { variants }) }),
  };
}

// --- one report at a time, short cache -------------------------------------------------------
let busy = false;
const waiters = [];
function acquire() {
  if (!busy) {
    busy = true;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const w = { resolve };
    w.timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(w), 1);
      reject(new ReportError(429, 'REPORT_BUSY', 'דוח אחר רץ כרגע, נסו שוב בעוד רגע'));
    }, WAIT_MS);
    waiters.push(w);
  });
}
function release() {
  const next = waiters.shift();
  if (!next) {
    busy = false;
    return;
  }
  clearTimeout(next.timer);
  next.resolve(); // the slot passes straight to the next waiter
}
const cache = new Map();

// The queries of one report run one after the other (never in parallel), and none starts once the
// report is over its time budget.
export function budget(ms = BUDGET_MS, now = Date.now) {
  const started = now();
  return async (run) => {
    if (now() - started > ms) throw new ReportError(503, 'REPORT_TIMEOUT', 'הדוח ארוך מדי, צמצמו את הטווח');
    return run();
  };
}

async function compute({ by, central, range, scope }) {
  const step = budget();
  const stats = await step(() => totals(range, scope));
  const [h] = await step(() => headerRows('all', range, scope));
  const header = { ...moneyOf(h ?? {}), qty: num(h?.qty), returnsQty: num(h?.returnsQty), ordersCount: num(h?.ordersCount), invoicesCount: num(h?.invoicesCount) };
  if (by === 'item' || by === 'category') {
    const lines = await step(() => lineRows(range, scope));
    const orders = await step(() => orderItemRows(range, scope));
    const [shipping] = await step(() => lineRows(range, scope, { shipping: true }));
    const discount = await step(() => expectedDiscount(range, scope));
    // Both line-level breakdowns fold the same variant rows: by category (unchanged), or by model.
    const pairs = await step(() => docItemPairs(range, scope));
    const capped = lines.length >= ITEM_CEILING || orders.length >= ITEM_CEILING || pairs.length >= PAIR_CEILING;
    // Category keeps exact (trimmed) item keys, as on live, so its output does not move; the model
    // roll-up matches keys case-insensitively, like its parent map.
    const variants = mergeItemRows(lines, orders, by === 'category' ? trim : normKey);
    const rows = by === 'category'
      ? foldCategories(variants, pairs, await itemCategories())
      : foldModels(variants, pairs, await step(() => modelMap()));
    return buildReport({ by, rows, header, stats, shipping, discount, capped, variants: variants.length });
  }
  const raw = await step(() => headerRows(by === 'customer' && central ? 'central' : by, range, scope, { top: ROW_LIMIT + 1 }));
  let names = new Map();
  if (by === 'agent') names = await agentNames(raw.map((r) => r.k).filter(Boolean));
  const rows = raw.map((r) => ({
    key: by === 'agent' ? Number(r.k) : trim(r.k),
    name: by === 'agent' ? (names.get(r.k) ?? (r.k ? '' : 'ללא סוכן')) : by === 'month' ? trim(r.k) : trim(r.name) ?? '',
    ...moneyOf(r), qty: num(r.qty), returnsQty: num(r.returnsQty), ordersCount: num(r.ordersCount), invoicesCount: num(r.invoicesCount),
  }));
  return buildReport({ by, rows, header, stats });
}

/** q: URLSearchParams of the request. role: the caller's role, for the log line only. */
export async function getSalesReport(q, { role = '', log = console } = {}) {
  const p = parseReportParams(q);
  const cacheKey = JSON.stringify([p.by, p.central, p.fromText, p.toText, p.scope]);
  const hit = cache.get(cacheKey);
  if (!p.fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const started = Date.now();
  await acquire();
  let report;
  try {
    report = await compute(p);
  } finally {
    release();
  }
  const value = { period: { from: p.fromText, to: p.toText }, by: p.by, scope: p.scope.scope, ...report };
  cache.set(cacheKey, { at: Date.now(), value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  const days = Math.round((p.range.to - p.range.from) / 86_400_000) + 1;
  // No names, keys or amounts in the log.
  log.log(`report sales role=${role || '-'} by=${p.by} scope=${p.scope.scope} days=${days} rows=${value.rows.length} truncated=${value.truncated}`
    + ` statsMatch=${value.checks.totalsMatchStats}${value.reconciliation ? ` unassignedPct=${value.reconciliation.unassignedPct} unexplainedPct=${value.reconciliation.unexplainedPct}` : ''}`
    + (value.groups !== undefined ? ` groups=${value.groups} variants=${value.variants}` : '')
    + ` ms=${Date.now() - started}`);
  if (!value.checks.totalsMatchStats) log.error('report sales: totals do NOT match /stats for this range + scope');
  return value;
}
