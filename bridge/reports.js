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
export function mergeItemRows(lines, orders) {
  const map = new Map();
  for (const r of lines) {
    map.set(trim(r.k), {
      key: trim(r.k), name: trim(r.name) ?? '', ...moneyOf(r), qty: num(r.qty), returnsQty: num(r.returnsQty),
      ordersCount: 0, invoicesCount: num(r.invoicesCount),
    });
  }
  for (const o of orders) {
    const k = trim(o.k);
    const row = map.get(k) ?? { key: k, name: trim(o.name) ?? '', ...zeroMoney(), qty: 0, returnsQty: 0, ordersCount: 0, invoicesCount: 0 };
    row.ordersCount = num(o.ordersCount);
    map.set(k, row);
  }
  return [...map.values()];
}

// Category rows from item rows; the distinct-document counts come from the (document, item) pairs.
export function foldCategories(items, pairs, cats) {
  const catOf = (k) => cats.get(trim(k)) ?? NO_CATEGORY;
  const map = new Map();
  const rowOf = (name) => {
    if (!map.has(name)) map.set(name, { key: name, name, ...zeroMoney(), qty: 0, returnsQty: 0, orders: new Set(), invoices: new Set() });
    return map.get(name);
  };
  for (const it of items) {
    const c = rowOf(catOf(it.key));
    addMoney(c, it);
    c.qty += it.qty;
    c.returnsQty += it.returnsQty;
  }
  for (const p of pairs) (p.isOrder ? rowOf(catOf(p.k)).orders : rowOf(catOf(p.k)).invoices).add(p.doc);
  return [...map.values()].map(({ orders, invoices, ...c }) => ({ ...c, ordersCount: orders.size, invoicesCount: invoices.size }));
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
export function buildReport({ by, rows, header, stats, shipping, discount = 0, capped = false, limit = ROW_LIMIT, warnPct = WARN_PCT }) {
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
    let capped = lines.length >= ITEM_CEILING || orders.length >= ITEM_CEILING;
    let rows = mergeItemRows(lines, orders);
    if (by === 'category') {
      const pairs = await step(() => docItemPairs(range, scope));
      capped ||= pairs.length >= PAIR_CEILING;
      rows = foldCategories(rows, pairs, await itemCategories());
    }
    return buildReport({ by, rows, header, stats, shipping, discount, capped });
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
    + ` ms=${Date.now() - started}`);
  if (!value.checks.totalsMatchStats) log.error('report sales: totals do NOT match /stats for this range + scope');
  return value;
}
