// HTTP API for the web app (shared/contract.md). Plain node:http, no extra dependencies.
//   node bridge/server.js            (npm start)
// Env (.env.local): BRIDGE_TOKEN (required), BRIDGE_HOST (default 127.0.0.1), BRIDGE_PORT (default 8787).
// Binds to localhost by default: exposing it (e.g. a tunnel for Vercel) is a separate, deliberate step.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { read, writeOrder, resolvePrices, OrderError, closeAll } from './index.js';
import { warmPriceCache } from './pricing.js';
import { ORDER_DOCUMENT_IDS, orderWriteEnabled, writeTestAccounts, ROOT, CUSTOMER_SORT_GROUPS } from './config.js';
import { syncCatalog, lastSyncedAt, syncStock } from './sync.js';
import { finishPicking, approveSurplus, PickingError } from './picking.js';
import { startEventPoller } from './events.js';
import { getBalance, getStats, StatsError } from './stats.js';
import { getSalesReport } from './reports.js';

const TOKEN = process.env.BRIDGE_TOKEN;
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const ITEMS_TTL_MS = 60_000;
const MAX_BODY = 1_000_000;
const SYNC_INTERVAL_MIN = Number(process.env.SYNC_INTERVAL_MIN ?? 120); // 0 = no scheduled sync
// Scheduled syncs are skipped during working hours (server local time, "from-to"); POST /sync always works.
const SYNC_QUIET_HOURS = (process.env.SYNC_QUIET_HOURS ?? '7-19').split('-').map(Number);

if (!TOKEN || TOKEN.length < 24) {
  console.error('BRIDGE_TOKEN missing or shorter than 24 chars - set it in .env.local');
  process.exit(1);
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// --- item shaping (contract type Item) ---------------------------------------------
const toItem = (i) => ({
  itemkey: i.itemKey,
  itemName: i.name,
  foreignName: i.foreignName || undefined,
  price: i.price,
  barcode: i.barCode || undefined,
  brand: i.brand || undefined,
  categoryMain: i.mainCategory || undefined,
  categorySub: i.subCategory || undefined,
  season: i.season || undefined,
  rulerCode: i.sizeRulerCode || undefined,
  color: i.color || undefined,
  perCarton: i.perCarton || undefined,
  perBundle: i.perPack || undefined,
  shownOnSite: i.shownOnSite,
  ignoreStock: i.ignoreStock,
  isMatrix: i.isMatrix,
  isCartonSizeItem: Boolean(i.cartonSizeItem), // NoteID 26 'פריט קרטון מידה': each carton is one size
  stock: i.stock ?? 0,
});

// The full catalog read is ~1s (12k items + extra fields), so it is cached briefly.
let itemsCache;
async function allItems() {
  if (!itemsCache || Date.now() - itemsCache.at > ITEMS_TTL_MS) {
    itemsCache = { at: Date.now(), items: read.getItems() };
    itemsCache.items.catch(() => (itemsCache = undefined));
  }
  return itemsCache.items;
}

// --- catalog sync (single flight: a running sync is shared, never started twice) -------
let syncRun;
let lastSync;
function runSync(trigger) {
  syncRun ??= syncCatalog()
    .then((result) => (lastSync = { ...result, trigger, at: new Date().toISOString() }))
    .catch((err) => {
      lastSync = { error: err.message, trigger, at: new Date().toISOString() };
      throw err;
    })
    .finally(() => (syncRun = undefined));
  return syncRun;
}

const toPriceResult = (itemkey, accountKey, qty, p) => ({
  itemkey,
  accountKey,
  qty,
  unitPrice: p.price,
  discountPct: p.discountPrc,
  netUnitPrice: Math.round(p.price * (1 - p.discountPrc / 100) * 100) / 100,
  source: p.source === 'discount' || p.source === 'base' ? 'pricelist' : p.source,
});

// Optional YYYY-MM-DD query parameter -> Date (UTC midnight), or 400.
function parseDayParam(value, name) {
  if (!value) return undefined;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime())) throw new HttpError(400, 'BAD_REQUEST', `${name} לא תקין (YYYY-MM-DD)`);
  return d;
}

// --- routes ------------------------------------------------------------------------
// Short-lived cache for polled reads (reply 81): same key within ttl -> the same promise, no DB hit.
// A failed read is not kept. clear() after writes that change the result.
// Stale fallback (reply 83): when the DB doesn't answer within staleAfterMs and a good result from
// the last staleMaxMs exists, that result is served at once (logged); the query keeps running and
// refreshes the cache when it finishes. A loaded office-PC DB then shows a slightly old list
// instead of an error.
function shortCache(ttlMs, { staleAfterMs = 8000, staleMaxMs = 30 * 60_000, persistFile } = {}) {
  const entries = new Map();
  const good = new Map();
  // persistFile: the last good results survive a bridge restart (a restart during a DB stall would
  // otherwise lose the fallback). Written at most every 10 s.
  if (persistFile) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(persistFile, 'utf8')))) good.set(k, v);
    } catch {}
    let timer;
    const save = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        try {
          fs.writeFileSync(persistFile, JSON.stringify(Object.fromEntries(good)));
        } catch (err) {
          console.error(`cache save failed: ${err.message}`);
        }
      }, 10_000).unref();
    };
    const set = good.set.bind(good);
    good.set = (k, v) => {
      set(k, v);
      save();
      return good;
    };
  }
  return {
    get(keyText, load) {
      const hit = entries.get(keyText);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      const fresh = load();
      entries.set(keyText, { at: Date.now(), value: fresh });
      fresh.then((data) => good.set(keyText, { at: Date.now(), data }), () => entries.delete(keyText));
      if (entries.size > 200) entries.delete(entries.keys().next().value);
      if (good.size > 200) good.delete(good.keys().next().value);
      const last = good.get(keyText);
      if (!last || Date.now() - last.at > staleMaxMs) return fresh;
      let settled = false;
      const stale = () => {
        if (!settled) console.log(`serving cached result (${Math.round((Date.now() - last.at) / 1000)} s old): DB slow`);
        settled = true;
        return last.data;
      };
      return Promise.race([
        fresh.then((data) => { settled = true; return data; }, stale),
        new Promise((resolve) => setTimeout(() => resolve(settled ? last.data : stale()), staleAfterMs).unref()),
      ]);
    },
    clear: () => entries.clear(), // the stale fallback (good) is kept on purpose
  };
}
const queueCache = shortCache(30_000, { staleMaxMs: 12 * 60 * 60_000, persistFile: path.join(ROOT, 'logs', 'cache-picking-queue.json') });
const docCache = shortCache(15_000);

const routes = [
  ['GET', /^\/health$/, async () => ({ ok: true }), { public: true }],

  ['GET', /^\/items$/, async ({ query }) => {
    let items = await allItems();
    if (query.get('shownOnSite') === '1') items = items.filter((i) => i.shownOnSite);
    const category = query.get('category');
    if (category) items = items.filter((i) => i.subCategory === category || i.mainCategory === category);
    const search = query.get('search')?.trim().toLowerCase();
    if (search) {
      items = items.filter((i) =>
        [i.itemKey, i.name, i.foreignName, i.barCode].some((v) => v && String(v).toLowerCase().includes(search)),
      );
    }
    return items.map(toItem);
  }],

  ['GET', /^\/items\/([^/]+)$/, async ({ params: [itemKey] }) => {
    const item = await read.getItem(itemKey);
    if (!item || !item.active) throw new HttpError(404, 'ITEM_NOT_FOUND', `הפריט ${itemKey} לא נמצא`);
    const result = toItem(item);
    if (item.isMatrix) result.cells = await read.getMatrixCells(item.itemKey);
    return result;
  }],

  ['GET', /^\/customers$/, async ({ query }) => {
    // agent=0 or missing = all customers (admin); q = name/account key contains.
    // Order: (numeric q) exact key > key starts with > key contains > rest, then active
    // (activity in the last 365 days) before dormant, then name.
    const agent = Number(query.get('agent') || 0);
    const q = query.get('q')?.trim() || undefined;
    const [rows, activity] = await Promise.all([read.getAccounts({ agent, q }), read.getLastActivity()]);
    const cutoff = Date.now() - 365 * 86_400_000;
    const numeric = Boolean(q && /^\d+$/.test(q));
    const keyRank = (k) => (!numeric ? 3 : k === q ? 0 : k.startsWith(q) ? 1 : k.includes(q) ? 2 : 3);
    return rows
      .map((a) => {
        const accountKey = a.AccountKey.trim();
        const last = activity.get(accountKey);
        return {
          accountKey,
          fullName: a.FullName?.trim(),
          agent: a.Agent || undefined,
          discountCode: a.DiscountCode ? String(a.DiscountCode) : undefined,
          totalDiscountPct: a.TFtalDiscount || 0,
          forPicking: !/לא לליקוט/.test(a.FullName ?? ''),
          lastActivity: last instanceof Date ? last.toISOString().slice(0, 10) : undefined,
          active: Boolean(last instanceof Date && last.getTime() >= cutoff),
          rank: keyRank(accountKey),
        };
      })
      .sort((x, y) => x.rank - y.rank || Number(y.active) - Number(x.active)
        || (x.fullName ?? '').localeCompare(y.fullName ?? '', 'he'))
      .map(({ rank, ...customer }) => customer);
  }],

  ['GET', /^\/stock\/([^/]+)$/, async ({ params: [itemKey] }) => {
    const item = await read.getItem(itemKey);
    if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', `הפריט ${itemKey} לא נמצא`);
    if (!item.isMatrix) return { itemkey: item.itemKey, qty: item.stock ?? 0 };
    const cells = await read.getMatrixCells(item.itemKey);
    return {
      itemkey: item.itemKey,
      qty: cells.reduce((sum, c) => sum + c.stock, 0),
      cells: cells.map((c) => ({ itemkey: c.itemkey, qty: c.stock })),
    };
  }],

  ['GET', /^\/price$/, async ({ query, caller }) => {
    const accountKey = query.get('account')?.trim();
    const itemKey = query.get('item')?.trim();
    const qty = Number(query.get('qty') ?? 0);
    if (!accountKey || !itemKey) throw new HttpError(400, 'BAD_REQUEST', 'חסרים לקוח או פריט');
    await assertOwns(caller, accountKey);
    const p = (await resolvePrices(accountKey, [itemKey], { quantities: { [itemKey]: qty } })).get(itemKey);
    if (!p) throw new HttpError(404, 'ITEM_NOT_FOUND', `הפריט ${itemKey} לא נמצא`);
    return toPriceResult(itemKey, accountKey, qty, p);
  }],

  // Orders (doc 6/11) + documents produced from them. agent=0/missing = all (admin).
  ['GET', /^\/documents$/, async ({ query, caller }) => {
    const status = query.get('status') ?? 'all';
    if (!['all', 'open', 'produced'].includes(status)) throw new HttpError(400, 'BAD_REQUEST', 'סטטוס לא תקין');
    const filter = {
      agent: listAgent(caller, query), // H1: role agent = always their own number
      account: query.get('account')?.trim() || undefined, // exact customer, wins over q
      from: parseDayParam(query.get('from'), 'from'),
      to: parseDayParam(query.get('to'), 'to'),
      q: query.get('q')?.trim() || undefined,
    };
    const limit = Math.min(Math.max(Number(query.get('limit') ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(query.get('offset') ?? 0) || 0, 0);
    // envelope=1 -> { rows, truncated: { orders, receipts } } instead of the bare array (reply 167):
    // orders = more orders exist beyond this page; receipts = the receipts ceiling was hit.
    const envelope = query.get('envelope') === '1';
    const page = await read.getDocuments({ ...filter, status, limit, offset, withTruncated: true });
    const orders = page.rows;
    // receiptsFailed: the receipts read failed, so rows hold orders only ("nothing cut" != "read failed").
    const out = (rows, receiptsTruncated = false, receiptsFailed = false) => (
      envelope ? { rows, truncated: { orders: page.truncated, receipts: receiptsTruncated }, receiptsFailed } : rows);
    // Receipts and credits (replies 141 / 145): only here, never in the picking queue; not subject to
    // the order status filter; interleaved by ID. receipts=0 leaves them out. Money data, so only
    // managers (by the query's agent) and agents (their own number, forced above); pickers / unknown never.
    if (query.get('receipts') === '0' || !(caller.unrestricted || caller.role === 'agent')) return out(orders);
    // Past the last orders page: the last page (which knew no more orders follow) already took every older receipt.
    if (offset > 0 && !orders.length) return out(orders);
    // A receipts failure must never take the orders list down with it.
    try {
      // Page k owns the receipts between its own lowest order and the previous page's lowest order.
      const prev = offset > 0 ? await read.getDocuments({ ...filter, status, limit: 1, offset: offset - 1 }) : [];
      const range = read.receiptRange(orders, { limit, offset, prevMinId: prev[0]?.stockId, hasMore: page.truncated });
      if (range.none) return out(orders);
      const receipts = await read.getReceipts({ ...filter, minId: range.minId, maxId: range.maxId });
      return out(read.mergeByIdDesc(orders, receipts.rows), receipts.truncated);
    } catch (e) {
      console.error(`receipts read failed: ${e.message}`);
      return out(orders, false, true);
    }
  }],

  // Picking queue (read-only). state=waiting (default) | picked; agent=0/missing = all.
  ['GET', /^\/picking\/queue$/, async ({ query, caller }) => {
    const state = query.get('state') ?? 'waiting';
    if (!['waiting', 'picked'].includes(state)) throw new HttpError(400, 'BAD_REQUEST', 'מצב לא תקין');
    // Cached 30 s per exact query (pickers poll it); cleared by any order write or finish.
    const filter = {
      agent: listAgent(caller, query), // H1: role agent = always their own number
      account: query.get('account')?.trim() || undefined,
      q: query.get('q')?.trim() || undefined,
    };
    // includeProducedToday=1 (manager, picked tab - reply 86): also the picked orders produced today.
    const withProduced = state === 'picked' && query.get('includeProducedToday') === '1';
    return queueCache.get(`${filter.agent}|${query.toString()}`, async () => {
      const queue = await read.getPickingQueue({ ...filter, state, limit: query.get('limit') ?? 200, offset: query.get('offset') ?? 0 });
      if (!withProduced) return queue;
      const seen = new Set(queue.map((d) => d.stockId));
      return [...queue, ...(await read.getProducedToday(filter)).filter((d) => !seen.has(d.stockId))];
    });
  }],

  // Status of many documents in one query: { stockIds: number[] (<= 500) } -> { [id]: open|produced|gone }
  ['POST', /^\/documents\/status$/, async ({ body, caller }) => {
    const ids = Array.isArray(body?.stockIds) ? body.stockIds : [];
    if (!ids.length) throw new HttpError(400, 'BAD_REQUEST', 'חסרים מספרי מסמכים');
    if (ids.length > 500) throw new HttpError(400, 'BAD_REQUEST', 'עד 500 מסמכים בבקשה');
    // H1: an agent may only ask about their own customers' documents (unknown ids are fine: 'gone').
    if (caller.role === 'agent') {
      const owners = await read.getDocumentAgents(ids);
      if (!caller.agent || [...owners.values()].some((a) => a !== caller.agent)) throw FORBIDDEN_ACCOUNT();
    }
    return read.getDocumentStatuses(ids);
  }],

  // Finish picking (WRITES to Hashavshevet): marker, shortages, notes. ?dryRun=1 = rolled back.
  ['POST', /^\/picking\/(\d+)\/finish$/, async ({ params: [stockId], query, body }) => {
    try {
      const result = await finishPicking(stockId, body, { dryRun: query.get('dryRun') === '1' });
      queueCache.clear();
      docCache.clear();
      return result;
    } catch (err) {
      if (err instanceof PickingError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  }],

  // Manager approval of a picker's surplus (WRITES, reply 118): the only path that increases a line.
  // { approver, lines: [{ itemkey, size?, ordered, newQty }] } -> { ok, stockId, lines: [{ itemkey, size?, from, to }] }.
  ['POST', /^\/picking\/(\d+)\/approve-surplus$/, async ({ params: [stockId], query, body, caller }) => {
    if (!['admin', 'superadmin'].includes(caller.role)) throw new HttpError(403, 'FORBIDDEN', 'אישור עודף למנהל בלבד');
    try {
      const result = await approveSurplus(stockId, body, { dryRun: query.get('dryRun') === '1' });
      queueCache.clear();
      docCache.clear();
      return result;
    } catch (err) {
      if (err instanceof PickingError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  }],

  // Diagnostic (reply 123), managers only: accounts per sort group (customer-list rules) + sample names.
  ['GET', /^\/customers\/groups$/, async ({ query, caller }) => {
    if (!caller.unrestricted) throw new HttpError(403, 'FORBIDDEN', 'למנהל בלבד');
    const groups = (query.get('groups') || CUSTOMER_SORT_GROUPS.join(',')).split(',');
    return read.getSortGroupSummary(groups);
  }],

  // Diagnostic (reply 89): the candidate "inactive" flags of ONE account - one indexed row.
  ['GET', /^\/customers\/([^/]+)\/flags$/, async ({ params: [accountKey], caller }) => {
    if (!caller.unrestricted) throw new HttpError(403, 'FORBIDDEN', 'למנהל בלבד');
    const [a] = await read.getAccountFlags(decodeURIComponent(accountKey));
    if (!a) throw new HttpError(404, 'ACCOUNT_NOT_FOUND', `הלקוח ${accountKey} לא נמצא`);
    return a;
  }],

  // Customer balance (open A/R). ?agent=:id -> 403 unless it's that agent's customer.
  ['GET', /^\/customers\/([^/]+)\/balance$/, async ({ params: [accountKey], query, caller }) => {
    await assertOwns(caller, accountKey);
    const b = await getBalance(accountKey);
    if (!b) throw new HttpError(404, 'ACCOUNT_NOT_FOUND', `הלקוח ${accountKey} לא נמצא`);
    const agent = Number(query.get('agent') || 0);
    if (agent && b.agent !== agent) throw new HttpError(403, 'FORBIDDEN', 'הלקוח אינו משויך לסוכן');
    return b;
  }],

  // Dashboard aggregates. scope=account|agent|all, from/to YYYY-MM-DD, compare=1. agent=:id (agent user):
  // scope=all -> 403, scope=account -> 403 unless that agent's customer, scope=agent -> own id only.
  // Caller (reply 175 C): unrestricted roles -> anything; role agent -> their own number, forced
  // (so scope=all is refused and scope=account only for their own customer); anyone else -> 403.
  ['GET', /^\/stats$/, async ({ query, caller }) => {
    const scope = query.get('scope') ?? 'all';
    const account = query.get('account')?.trim() || undefined;
    const agent = statsAgent(caller, query);
    if (agent) {
      if (scope === 'all') throw new HttpError(403, 'FORBIDDEN', 'סוכן אינו רשאי לראות את כל הנתונים');
      if (scope === 'account') {
        const b = account && (await getBalance(account));
        if (!b || b.agent !== agent) throw new HttpError(403, 'FORBIDDEN', 'הלקוח אינו משויך לסוכן');
      }
    }
    try {
      return await getStats({
        scope, account, agent, from: query.get('from'), to: query.get('to'), compare: query.get('compare') === '1', central: query.get('central') === '1',
      });
    } catch (err) {
      if (err instanceof StatsError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  }],

  // Sales report for the manager screen (replies 169-175): unrestricted roles only.
  ['GET', /^\/reports\/sales$/, async ({ query, caller }) => {
    if (!caller.unrestricted) throw new HttpError(403, 'FORBIDDEN', 'אין הרשאה');
    try {
      return await getSalesReport(query, { role: caller.role });
    } catch (err) {
      if (err instanceof StatsError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  }],

  // Size-ruler usage for the admin rulers screen (reply 40). Cached 12 h on the bridge.
  ['GET', /^\/rulers\/usage$/, async () => read.getRulerUsage()],

  // One document + lines for export. ?agent=:id = only if the customer is that agent's (else 404).
  ['GET', /^\/documents\/(\d+)$/, async ({ params: [stockId], query, caller }) => {
    // 15 s cache + the same stale fallback as the queue (the picking screen opens it repeatedly).
    const doc = await docCache.get(String(Number(stockId)), () => read.getDocument(stockId));
    const agent = Number(query.get('agent') || 0);
    const notFound = () => new HttpError(404, 'DOC_NOT_FOUND', `מסמך ${stockId} לא נמצא`);
    if (!doc || (agent && doc.agent !== agent)) throw notFound();
    // H1: an agent only their customers' documents; a picker only open picking orders/transfers.
    if (caller.role === 'agent' && (!caller.agent || doc.agent !== caller.agent)) throw notFound();
    // picker and any non-unrestricted, non-agent caller (missing / unknown role): open picking docs only.
    if (!caller.unrestricted && caller.role !== 'agent' && !(doc.status === 'open' && [11, 19].includes(doc.documentId))) {
      throw notFound();
    }
    return doc;
  }],

  // Bulk customer prices for the catalog grid: { account, items: [{ itemkey, qty? }] } -> PriceResult[]
  ['POST', /^\/prices$/, async ({ body, caller }) => {
    const accountKey = body?.account?.trim?.();
    const items = Array.isArray(body?.items) ? body.items.filter((i) => i?.itemkey) : [];
    if (!accountKey || !items.length) throw new HttpError(400, 'BAD_REQUEST', 'חסרים לקוח או פריטים');
    await assertOwns(caller, accountKey);
    if (items.length > 500) throw new HttpError(400, 'BAD_REQUEST', 'עד 500 פריטים בבקשה');
    const quantities = Object.fromEntries(items.map((i) => [String(i.itemkey).trim(), Number(i.qty ?? 0)]));
    const prices = await resolvePrices(accountKey, Object.keys(quantities), { quantities });
    return [...prices].map(([itemkey, p]) => toPriceResult(itemkey, accountKey, quantities[itemkey], p));
  }],

  // Full catalog refresh Hashavshevet -> Supabase. Waits for the result (a few seconds).
  ['POST', /^\/sync$/, async () => {
    try {
      return await runSync('api');
    } catch (err) {
      throw new HttpError(502, 'SYNC_FAILED', `הסנכרון נכשל: ${err.message}`);
    }
  }],
  ['GET', /^\/sync$/, async () => ({ running: Boolean(syncRun), last: lastSync ?? null })],

  // ?dryRun=1 validates and writes inside a rolled-back transaction (nothing saved).
  ['POST', /^\/orders$/, async ({ query, body, caller }) => {
    if (!body || typeof body !== 'object') throw new HttpError(400, 'BAD_REQUEST', 'גוף הבקשה חסר');
    if (body.accountKey) await assertOwns(caller, body.accountKey);
    const dryRun = query.get('dryRun') === '1';
    const result = await writeOrder(
      {
        accountKey: body.accountKey,
        orderKind: body.orderKind ?? 'picking',
        remarks: body.remarks,
        note: body.note, // agent's order note -> Stock.Remarks line 1 (reply 70/77)
        clientRef: body.clientRef, // one-time idempotency key (reply 130)
        orderDiscountPct: body.orderDiscountPct,
        lines: body.lines,
        shipping: body.shipping,
      },
      {
        commit: !dryRun,
        // H2: client prices only for a manager who explicitly asks (body.priceOverride === true).
        priceOverride: body.priceOverride === true && ['admin', 'superadmin'].includes(caller.role) ? caller.role : false,
      },
    );
    if (!dryRun) {
      queueCache.clear();
      docCache.clear();
    }
    return {
      stockId: dryRun ? null : result.orderId,
      dryRun,
      documentId: result.documentId,
      totals: result.totals,
      lines: result.lines,
      ...(result.overStock && { overStock: result.overStock }), // lines over warehouse-1 stock (allowed, reply 96)
      ...(result.duplicate && { duplicate: true, status: result.status }), // a resend of an already-written clientRef
    };
  }],
];

// --- H1: who is calling (reply 100) -------------------------------------------------
// The web proxy (the only holder of BRIDGE_TOKEN) sends x-app-role (agent | picker | admin |
// superadmin | '') and x-app-agent (a number or ''). DEFAULT-DENY (security re-review, reply 108):
// only admin / superadmin / system are unrestricted ('system' = scripts / the operator, sent
// explicitly); agent = own customers; picker and anything else (missing, '', unknown) = least
// privilege: no customer-scoped data, open picking documents only.
const UNRESTRICTED_ROLES = new Set(['admin', 'superadmin', 'system']);
function callerOf(req) {
  const role = String(req.headers['x-app-role'] ?? '').trim().toLowerCase();
  return { role, agent: Number(req.headers['x-app-agent']) || 0, unrestricted: UNRESTRICTED_ROLES.has(role) };
}
// List routes (/documents, /picking/queue): role agent always gets their own number, whatever the
// query says (hardening, reply 143); an agent without a number gets 403. Others: the query's agent.
function listAgent(caller, query) {
  if (caller.role !== 'agent') return Number(query.get('agent') || 0);
  if (!caller.agent) throw new HttpError(403, 'FORBIDDEN', 'אין הרשאה');
  return caller.agent;
}
// /stats: whose numbers the caller may see. Unrestricted -> the query's agent (0 = everyone);
// agent -> always their own number; picker / missing / unknown role -> 403.
function statsAgent(caller, query) {
  if (caller.unrestricted) return Number(query.get('agent') || 0);
  if (caller.role !== 'agent' || !caller.agent) throw new HttpError(403, 'FORBIDDEN', 'אין הרשאה');
  return caller.agent;
}
const FORBIDDEN_ACCOUNT = () => new HttpError(403, 'FORBIDDEN', 'הלקוח אינו משויך לסוכן');
// Customer-scoped routes: unrestricted roles all; an agent only their own customers (Accounts.Agent);
// everyone else never.
async function assertOwns(caller, accountKey) {
  if (caller.unrestricted) return;
  if (caller.role !== 'agent') throw new HttpError(403, 'FORBIDDEN', 'אין הרשאה');
  const owner = await read.getAccountAgent(accountKey);
  if (!caller.agent || owner !== caller.agent) throw FORBIDDEN_ACCOUNT();
}

// --- plumbing ----------------------------------------------------------------------
function authorized(req) {
  const header = req.headers.authorization ?? '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'TOO_LARGE', 'הבקשה גדולה מדי');
    chunks.push(chunk);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'JSON לא תקין');
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, 'http://bridge');
  let status = 500;
  try {
    const match = routes
      .map(([method, pattern, handler, opts]) => ({ method, m: url.pathname.match(pattern), handler, opts }))
      .find((r) => r.m && r.method === req.method);
    if (!match) throw new HttpError(404, 'NOT_FOUND', 'נתיב לא קיים');
    if (!match.opts?.public && !authorized(req)) throw new HttpError(401, 'UNAUTHORIZED', 'אין הרשאה');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    const params = match.m.slice(1).map(decodeURIComponent);
    const result = await match.handler({ query: url.searchParams, params, body, caller: callerOf(req) });
    status = 200;
    send(res, status, result);
  } catch (err) {
    if (err instanceof HttpError) status = err.status;
    else if (err instanceof OrderError) status = err.code === 'SCHEMA' ? 500 : 422;
    else console.error(err);
    const message = status === 500 && !(err instanceof OrderError) ? 'שגיאת שרת' : err.message;
    send(res, status, { error: { code: err.code ?? 'INTERNAL', message } });
  } finally {
    console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} ${status} ${Date.now() - started}ms`);
  }
});

server.listen(PORT, HOST, () => {
  if (SYNC_INTERVAL_MIN > 0 && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    // Checked every 15 min: sync only off-peak, and only when the last sync (any trigger,
    // read from Supabase) is older than the interval - so restarts don't re-sync.
    const [quietFrom, quietTo] = SYNC_QUIET_HOURS;
    const tick = async () => {
      const hour = new Date().getHours();
      if (hour >= quietFrom && hour < quietTo) return;
      try {
        const last = await lastSyncedAt();
        if (last && Date.now() - last.getTime() < SYNC_INTERVAL_MIN * 60_000) return;
        const r = await runSync('schedule');
        console.log(`sync ok: ${r.items} items, ${r.variants} cells, ${r.deactivated} deactivated, ${r.ms}ms`);
      } catch (err) {
        console.error(`sync failed: ${err.message}`);
      }
    };
    tick();
    setInterval(tick, 15 * 60_000).unref();
    console.log(`catalog sync every ${SYNC_INTERVAL_MIN} min, not between ${quietFrom}:00-${quietTo}:00`);
  } else {
    console.log('catalog sync schedule off (SYNC_INTERVAL_MIN=0 or Supabase env missing)');
  }
  // Stock refresh (reply 51): Items.Quantity -> Supabase items.stock, all day (cheap: one Items read).
  const stockMin = Number(process.env.STOCK_SYNC_MIN ?? 30);
  if (stockMin > 0 && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    let stockRunning = false;
    let lastSkip;
    // Reply 99: skip the all-items stock read (the bridge's heaviest query) when no Stock / StockMoves
    // row was added since the last good sync; a full sync still runs at least every STOCK_FORCE_MIN (120).
    const forceMs = Number(process.env.STOCK_FORCE_MIN || 120) * 60_000;
    let lastSig;
    let lastFullAt = 0;
    const stockTick = async () => {
      if (stockRunning) return;
      stockRunning = true;
      try {
        const sig = await read.getStockSignature().catch(() => null);
        if (sig && sig === lastSig && Date.now() - lastFullAt < forceMs) {
          console.log(`stock sync skipped: no new documents since the last sync (${sig})`);
          return;
        }
        const r = await syncStock();
        if (r.skipped) {
          if (lastSkip !== r.skipped) console.log(`stock sync skipped: ${r.skipped}`);
          lastSkip = r.skipped;
        } else {
          lastSkip = undefined;
          lastSig = sig;
          lastFullAt = Date.now();
          console.log(`stock sync ok: ${r.items} items, ${r.ms}ms`);
        }
      } catch (err) {
        console.error(`stock sync failed: ${err.message}`);
      } finally {
        stockRunning = false;
      }
    };
    stockTick();
    setInterval(stockTick, stockMin * 60_000).unref();
    console.log(`stock sync every ${stockMin} min`);
  }
  startEventPoller();
  // Warm the warehouse-stock map (one all-items read) so the first product/document request doesn't
  // wait, then the price cache (reply 81) - both on the single background connection, one after the other.
  read.getWarehouseStock()
    .catch((err) => console.error(`warehouse stock read failed: ${err.message}`))
    .then(() => warmPriceCache())
    .catch((err) => console.error(`price cache load failed: ${err.message}`));
  console.log(`bridge listening on http://${HOST}:${PORT} (order kinds: ${Object.keys(ORDER_DOCUMENT_IDS).join(', ')})`);
  console.log(`writes: ${orderWriteEnabled() ? 'ENABLED for all accounts' : `test accounts only (${[...writeTestAccounts()].join(',')})`}`);
});

const shutdown = () => server.close(() => closeAll().finally(() => process.exit(0)));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
