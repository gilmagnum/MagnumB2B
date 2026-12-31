// node --test test/reports.test.js  (pure, no database)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseReportParams, mergeItemRows, foldCategories, foldModels, buildModelMap, normKey, buildReport, budget, BYS, ROW_LIMIT,
} from '../bridge/reports.js';

const q = (s) => new URLSearchParams(s);
const bad = (s, why) => assert.throws(() => parseReportParams(q(s)), (e) => e.status === 400, why ?? s);
const BASE = 'from=2026-01-01&to=2026-03-31';

test('params: closed lists; unknown, repeated or misplaced parameters are a 400', () => {
  for (const by of BYS) assert.equal(parseReportParams(q(`${BASE}&by=${by}`)).by, by);
  const p = parseReportParams(q(`${BASE}&by=customer&scope=agent&agent=7&central=1`));
  assert.deepEqual(p.scope, { scope: 'agent', account: undefined, agent: 7 });
  assert.equal(p.central, true);
  assert.deepEqual(parseReportParams(q(`${BASE}&by=item&scope=account&account=10`)).scope, { scope: 'account', account: '10', agent: undefined });

  bad(`${BASE}`, 'by missing');
  bad(`${BASE}&by=warehouse`);
  bad(`${BASE}&by=item&scope=everyone`);
  bad(`${BASE}&by=item&sort=name`, 'unknown parameter');
  bad(`${BASE}&by=item&by=agent`, 'repeated parameter');
  bad(`${BASE}&by=item&from=2026-02-01`, 'repeated from');
  bad(`${BASE}&by=item&agent=7`, 'agent without scope=agent');
  bad(`${BASE}&by=item&scope=agent`, 'scope=agent without agent');
  bad(`${BASE}&by=item&scope=agent&agent=0`);
  bad(`${BASE}&by=item&scope=agent&agent=7 OR 1=1`);
  bad(`${BASE}&by=item&account=10`, 'account without scope=account');
  bad(`${BASE}&by=item&scope=account`, 'scope=account without account');
  bad(`${BASE}&by=item&scope=account&account=10&agent=7`);
  bad(`${BASE}&by=item&central=1`, 'central only with by=customer');
  bad(`${BASE}&by=customer&central=yes`);
  bad('from=2026-03-31&to=2026-01-01&by=item', 'to before from');
  bad('from=2023-01-01&to=2026-01-01&by=item', 'over MAX_DAYS');
  bad('from=1.1.2026&to=2026-01-01&by=item');
});

const row = (key, salesNet, extra = {}) => ({
  key, name: `n${key}`, salesNet, returnsNet: 0, salesGross: salesNet * 1.18, qty: 1, returnsQty: 0, ordersCount: 0, invoicesCount: 1, ...extra,
});
const sumOf = (list, f) => list.reduce((a, r) => a + r[f], 0);

test('header level: fixed sort with key tie-break; rows with no sales stay; Σ rows = totals', () => {
  const rows = [row('b', 100), row('a', 100), row('c', 300), row('d', 0, { returnsNet: 40, salesGross: 0, invoicesCount: 0, ordersCount: 2 })];
  const header = { salesNet: 500, returnsNet: 40, salesGross: 590, qty: 4, returnsQty: 0, ordersCount: 2, invoicesCount: 3 };
  const r = buildReport({ by: 'customer', rows, header, stats: { sales: 500, returns: 40, ordersCount: 2 } });
  assert.deepEqual(r.rows.map((x) => x.key), ['c', 'a', 'b', 'd']);
  assert.equal(r.rows[3].net, -40); // returns only, no sales: still a row
  assert.equal(r.truncated, false);
  assert.deepEqual(r.special, []);
  assert.deepEqual(r.checks, { totalsMatchStats: true, rowsSumToTotals: true });
  for (const f of ['salesNet', 'returnsNet', 'net', 'salesGross']) assert.ok(Math.abs(sumOf(r.rows, f) - r.totals[f]) < 0.01, f);
  assert.equal(sumOf(r.rows, 'ordersCount'), r.totals.ordersCount);
  assert.equal(r.reconciliation, undefined);
});

test('month: sorted by key ascending', () => {
  const rows = [row('2026-03', 5), row('2026-01', 9), row('2026-02', 1)];
  const header = { salesNet: 15, returnsNet: 0, salesGross: 17.7, qty: 3, returnsQty: 0, ordersCount: 0, invoicesCount: 3 };
  const r = buildReport({ by: 'month', rows, header, stats: { sales: 15, returns: 0, ordersCount: 0 } });
  assert.deepEqual(r.rows.map((x) => x.key), ['2026-01', '2026-02', '2026-03']);
});

test('totals are over all data, not the returned rows; the identity is not claimed when truncated', () => {
  const rows = Array.from({ length: 5 }, (_, i) => row(`k${i}`, 10 * (i + 1)));
  const header = { salesNet: 150, returnsNet: 0, salesGross: 177, qty: 5, returnsQty: 0, ordersCount: 0, invoicesCount: 5 };
  const r = buildReport({ by: 'agent', rows, header, stats: { sales: 150, returns: 0, ordersCount: 0 }, limit: 3 });
  assert.equal(r.rows.length, 3);
  assert.equal(r.truncated, true);
  assert.equal(r.totals.salesNet, 150);
  assert.equal(r.checks.rowsSumToTotals, null);
  assert.equal(ROW_LIMIT, 1000);
});

test('a mismatch with /stats is reported, never papered over', () => {
  const header = { salesNet: 100, returnsNet: 0, salesGross: 118, qty: 1, returnsQty: 0, ordersCount: 3, invoicesCount: 1 };
  const ok = { by: 'agent', rows: [row('1', 100)], header };
  assert.equal(buildReport({ ...ok, stats: { sales: 100, returns: 0, ordersCount: 3 } }).checks.totalsMatchStats, true);
  assert.equal(buildReport({ ...ok, stats: { sales: 100.5, returns: 0, ordersCount: 3 } }).checks.totalsMatchStats, false);
  assert.equal(buildReport({ ...ok, stats: { sales: 100, returns: 0, ordersCount: 4 } }).checks.totalsMatchStats, false);
});

test('line level: SHIPPING + UNASSIGNED close the sum over ALL rows; the discount check is independent', () => {
  // documents: lines 900 (items) + 50 (shipping) = 950, 10% document discount -> header 855 net
  const rows = [row('A', 600), row('B', 300)];
  const header = { salesNet: 855, returnsNet: 0, salesGross: 855 * 1.18, qty: 2, returnsQty: 0, ordersCount: 4, invoicesCount: 2 };
  const stats = { sales: 855, returns: 0, ordersCount: 4 };
  const shipping = { salesNet: 50, returnsNet: 0, salesGross: 59 };
  const r = buildReport({ by: 'item', rows, header, stats, shipping, discount: 95 });
  const [ship, un] = r.special;
  assert.equal(ship.key, 'SHIPPING');
  assert.equal(un.key, 'UNASSIGNED');
  assert.equal(un.salesNet, -95);
  for (const f of ['salesNet', 'returnsNet', 'net', 'salesGross']) {
    assert.ok(Math.abs(sumOf(r.rows, f) + sumOf(r.special, f) - r.totals[f]) < 0.02, f);
  }
  // the whole of UNASSIGNED is the expected discount -> nothing unexplained
  assert.deepEqual(r.reconciliation, { unassignedPct: -11.11, expectedDiscountPct: -11.11, unexplainedPct: 0, warn: false });
  assert.equal(r.checks.rowsSumToTotals, null);

  // a line query that lost 100 of sales: the sum still closes, but the independent check flags it
  const broken = buildReport({ by: 'item', rows: [row('A', 500), row('B', 300)], header, stats, shipping, discount: 95 });
  assert.equal(broken.special[1].salesNet, 5);
  assert.equal(broken.reconciliation.unexplainedPct, 11.7);
  assert.equal(broken.reconciliation.warn, true);

  // truncated: special is still computed over all rows, so rows + special no longer equal totals
  const cut = buildReport({ by: 'item', rows, header, stats, shipping, discount: 95, limit: 1 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.special[1].salesNet, -95);
  assert.equal(cut.rows.length, 1);
});

test('an internal ceiling marks the report truncated', () => {
  const header = { salesNet: 10, returnsNet: 0, salesGross: 11.8, qty: 1, returnsQty: 0, ordersCount: 0, invoicesCount: 1 };
  const r = buildReport({ by: 'item', rows: [row('A', 10)], header, stats: { sales: 10, returns: 0, ordersCount: 0 }, shipping: undefined, capped: true });
  assert.equal(r.truncated, true);
});

test('items: an item that was only ordered, or only returned, still gets a row', () => {
  const lines = [
    { k: 'A ', name: 'פריט א', salesNet: 100, returnsNet: 0, salesGross: 118, qty: 5, returnsQty: 0, invoicesCount: 2 },
    { k: 'R', name: 'פריט ר', salesNet: 0, returnsNet: 30, salesGross: 0, qty: 0, returnsQty: 2, invoicesCount: 0 },
  ];
  const orders = [{ k: 'A', name: 'פריט א', ordersCount: 3 }, { k: 'O', name: 'פריט ו', ordersCount: 1 }];
  const rows = mergeItemRows(lines, orders);
  assert.deepEqual(rows.map((r) => [r.key, r.salesNet, r.returnsNet, r.ordersCount, r.invoicesCount]),
    [['A', 100, 0, 3, 2], ['R', 0, 30, 0, 0], ['O', 0, 0, 1, 0]]);
});

test('categories: money sums from items; document counts are distinct documents, not Σ items', () => {
  const items = mergeItemRows(
    [
      { k: 'A', name: 'a', salesNet: 100, returnsNet: 0, salesGross: 118, qty: 5, returnsQty: 0, invoicesCount: 1 },
      { k: 'B', name: 'b', salesNet: 50, returnsNet: 10, salesGross: 59, qty: 2, returnsQty: 1, invoicesCount: 1 },
      { k: 'X', name: 'x', salesNet: 7, returnsNet: 0, salesGross: 8.26, qty: 1, returnsQty: 0, invoicesCount: 1 },
    ],
    [{ k: 'A', name: 'a', ordersCount: 1 }, { k: 'B', name: 'b', ordersCount: 1 }],
  );
  const cats = new Map([['A', 'מגבות'], ['B', 'מגבות']]);
  // invoice 1 holds both A and B (one invoice for the category, not two); order 9 holds both too
  const pairs = [
    { doc: 1, isOrder: 0, k: 'A' }, { doc: 1, isOrder: 0, k: 'B' }, { doc: 2, isOrder: 0, k: 'X' },
    { doc: 9, isOrder: 1, k: 'A' }, { doc: 9, isOrder: 1, k: 'B' },
  ];
  const out = foldCategories(items, pairs, cats);
  const towels = out.find((c) => c.key === 'מגבות');
  assert.deepEqual([towels.salesNet, towels.returnsNet, towels.qty, towels.returnsQty, towels.ordersCount, towels.invoicesCount], [150, 10, 7, 1, 1, 1]);
  const none = out.find((c) => c.key === 'ללא קטגוריה');
  assert.deepEqual([none.salesNet, none.ordersCount, none.invoicesCount], [7, 0, 1]);
});

test('time budget: no further query starts once the report is over it', async () => {
  let t = 0;
  const step = budget(1000, () => t);
  assert.equal(await step(async () => 'a'), 'a');
  t = 1000;
  assert.equal(await step(async () => 'b'), 'b');
  t = 1001;
  let ran = false;
  await assert.rejects(step(async () => { ran = true; }), (e) => e.status === 503 && e.code === 'REPORT_TIMEOUT');
  assert.equal(ran, false);
});

// --- variants -> model (reply 180) ---------------------------------------------------------------
const ITEMS = ['M1', 'M1-S', 'M1-L', 'M2', 'N1', 'N1-RED', 'TOP', 'MID', 'LEAF', 'CA', 'CB', 'SOLO', 'TWO', 'PA', 'PB', 'ORPHAN']
  .map((k) => ({ ItemKey: k, ItemName: `שם ${k}` }));
const MODELS = buildModelMap(
  [
    { ItemKey: 'M1-S ', FItemKey: 'M1' }, { ItemKey: 'm1-l', FItemKey: 'M1' }, // matrix cells of M1 (padding / case differ)
    { ItemKey: 'TWO', FItemKey: 'PB' }, { ItemKey: 'TWO', FItemKey: 'PA' }, // two matrix fathers -> the smallest key
    { ItemKey: 'ORPHAN', FItemKey: 'GONE' }, // father is not an item
    { ItemKey: 'LEAF', FItemKey: 'MID' },
  ],
  [
    { KeF: 'N1-RED', Note: ' N1 ' }, // parent-SKU note
    { KeF: 'M1-S', Note: 'M2' }, // a matrix cell that ALSO carries the note -> the note is ignored
    { KeF: 'ORPHAN', Note: 'M2' }, // still a matrix cell -> the note is ignored, no parent
    { KeF: 'MID', Note: 'TOP' }, // chain: LEAF -> MID -> TOP
    { KeF: 'CA', Note: 'CB' }, { KeF: 'CB', Note: 'CA' }, // cycle
    { KeF: 'SOLO', Note: 'SOLO' }, // points at itself
  ],
  ITEMS,
);

test('model map: exactly one parent per item; chains, cycles and missing parents are defined', () => {
  const m = (k) => MODELS.modelOf(k).key;
  assert.equal(m('M1-S'), 'M1');
  assert.equal(m('M1-L'), 'M1'); // case-insensitive, as SQL compares
  assert.equal(m('M1'), 'M1');
  assert.equal(m('N1-RED'), 'N1');
  assert.equal(m('TWO'), 'PA'); // deterministic tie-break
  assert.equal(m('ORPHAN'), 'ORPHAN'); // parent absent from Items -> itself
  assert.equal(m('LEAF'), 'TOP'); // followed to the top
  assert.equal(m('MID'), 'TOP');
  assert.equal(m('CA'), 'CA'); // a cycle: each stays itself
  assert.equal(m('CB'), 'CB');
  assert.equal(m('SOLO'), 'SOLO');
  assert.equal(m('NOT-IN-ITEMS'), 'NOT-IN-ITEMS');
  assert.equal(MODELS.modelOf('M1-S').name, 'שם M1');
});

const line = (k, salesNet, qty, extra = {}) => ({ k, name: `וריאנט ${k}`, salesNet, returnsNet: 0, salesGross: salesNet * 1.18, qty, returnsQty: 0, invoicesCount: 1, ...extra });

test('by=item rolls variants up to the model: sums, the model name, DISTINCT document counts', () => {
  const variants = mergeItemRows(
    [line('M1-S', 100, 2), line('M1-L', 50, 1, { returnsNet: 10, returnsQty: 1 }), line('M2', 30, 3), line('TWO', 40, 4), line('ORPHAN', 5, 1)],
    [{ k: 'M1-S', name: 'x', ordersCount: 1 }, { k: 'M1-L', name: 'x', ordersCount: 1 }, { k: 'N1-RED', name: 'וריאנט N1-RED', ordersCount: 2 }],
    normKey,
  );
  const pairs = [
    { doc: 1, isOrder: 0, k: 'M1-S' }, { doc: 1, isOrder: 0, k: 'M1-L' }, // ONE invoice spanning two variants
    { doc: 2, isOrder: 0, k: 'M2' }, { doc: 3, isOrder: 0, k: 'TWO' }, { doc: 4, isOrder: 0, k: 'ORPHAN' },
    { doc: 9, isOrder: 1, k: 'M1-S' }, { doc: 9, isOrder: 1, k: 'M1-L' }, // ONE order spanning two variants
    { doc: 10, isOrder: 1, k: 'N1-RED' }, { doc: 11, isOrder: 1, k: 'N1-RED' },
  ];
  const rows = foldModels(variants, pairs, MODELS);
  const get = (k) => rows.find((r) => r.key === k);
  assert.deepEqual(rows.map((r) => r.key).sort(), ['M1', 'M2', 'N1', 'ORPHAN', 'PA']);

  const m1 = get('M1'); // the model itself was not a sold line: the name comes from Items
  assert.deepEqual([m1.name, m1.salesNet, m1.returnsNet, m1.qty, m1.returnsQty, m1.invoicesCount, m1.ordersCount],
    ['שם M1', 150, 10, 3, 1, 1, 1]);
  assert.equal(get('N1').ordersCount, 2); // ordered only, never sold: still a row, under the model
  assert.equal(get('N1').name, 'שם N1');
  assert.equal(get('ORPHAN').name, 'שם ORPHAN'); // no model: itself, named from Items like every row

  // a child with two candidate parents is counted ONCE: nothing is doubled, nothing is lost
  assert.equal(get('PA').salesNet, 40);
  assert.equal(get('PB'), undefined);
  for (const f of ['salesNet', 'returnsNet', 'salesGross', 'qty', 'returnsQty']) {
    assert.ok(Math.abs(sumOf(rows, f) - sumOf(variants, f)) < 1e-9, f);
  }

  // same lines, same header: SHIPPING, UNASSIGNED and the reconciliation are identical before / after the roll-up
  const header = { salesNet: 230, returnsNet: 10, salesGross: 271.4, qty: 11, returnsQty: 1, ordersCount: 3, invoicesCount: 4 };
  const common = { by: 'item', header, stats: { sales: 230, returns: 10, ordersCount: 3 }, shipping: { salesNet: 4, returnsNet: 0, salesGross: 4.72 }, discount: 0 };
  const before = buildReport({ ...common, rows: variants });
  const after = buildReport({ ...common, rows, variants: variants.length });
  assert.deepEqual(after.special, before.special);
  assert.deepEqual(after.reconciliation, before.reconciliation);
  assert.deepEqual(after.totals, before.totals);
  assert.equal(after.groups, 5);
  assert.equal(after.variants, 6);
  assert.deepEqual(Object.keys(after.rows[0]), Object.keys(before.rows[0])); // the row shape did not change
});

test('by=category is untouched by the roll-up: variants keep their own category', () => {
  const variants = mergeItemRows([line('M1-S', 100, 2), line('M1-L', 50, 1)], []);
  const cats = new Map([['M1-S', 'מגבות'], ['M1-L', 'חלוקים']]); // the cell's own category differs from its sibling's
  const out = foldCategories(variants, [{ doc: 1, isOrder: 0, k: 'M1-S' }, { doc: 1, isOrder: 0, k: 'M1-L' }], cats);
  assert.deepEqual(out.map((c) => [c.key, c.salesNet, c.invoicesCount]).sort(), [['חלוקים', 50, 1], ['מגבות', 100, 1]]);
});

test('item rows that fold into one key are ADDED, never overwritten (reply 181, fix 1)', () => {
  const three = [line('AB1', 100, 1), line('ab1', 40, 2, { returnsNet: 3, returnsQty: 1 }), line(' AB1', 7, 4)];
  // by=item: case and padding fold -> one row holding all the money
  const [one, ...rest] = mergeItemRows(three, [{ k: 'Ab1 ', name: 'x', ordersCount: 2 }, { k: 'AB1', name: 'x', ordersCount: 1 }], normKey);
  assert.equal(rest.length, 0);
  assert.deepEqual([one.key, one.salesNet, one.returnsNet, one.qty, one.returnsQty, one.ordersCount], ['AB1', 147, 3, 7, 1, 3]);
  assert.ok(Math.abs(one.salesGross - 147 * 1.18) < 1e-9);
  // by=category (exact trimmed keys): 'AB1' and ' AB1' fold, 'ab1' stays - and still nothing is lost
  const exact = mergeItemRows(three, []);
  assert.deepEqual(exact.map((r) => [r.key, r.salesNet]), [['AB1', 107], ['ab1', 40]]);
  assert.equal(sumOf(exact, 'salesNet'), 147);
  // through the whole roll-up
  const rows = foldModels(mergeItemRows(three, [], normKey), [], buildModelMap([], [], [{ ItemKey: 'AB1', ItemName: 'שם' }]));
  assert.deepEqual(rows.map((r) => [r.key, r.salesNet, r.name]), [['AB1', 147, 'שם']]);
});

test('a matrix row with no real father does not make the item a cell (reply 181, fix 2)', () => {
  const items = ['V', 'M', 'T', 'E', 'T2', 'C', 'X'].map((k) => ({ ItemKey: k, ItemName: k }));
  const map = buildModelMap(
    [
      { ItemKey: 'V', FItemKey: 'M' },
      { ItemKey: 'M', FItemKey: 'M' }, // points at itself
      { ItemKey: 'E', FItemKey: '  ' }, // empty father
      { ItemKey: 'C', FItemKey: 'GONE' }, // a real cell whose father is not an item
    ],
    [{ KeF: 'M', Note: 'T' }, { KeF: 'E', Note: 'T2' }, { KeF: 'C', Note: 'X' }],
    items,
  );
  assert.equal(map.modelOf('V').key, 'T'); // V -> M -> T: to the top
  assert.equal(map.modelOf('M').key, 'T');
  assert.equal(map.modelOf('E').key, 'T2');
  assert.equal(map.modelOf('C').key, 'C'); // still a cell: its note stays ignored
});

test('the model name is always Items.ItemName, whichever row comes first (reply 181, fix 3)', () => {
  const sold = [
    { k: 'M1', name: 'שם מהמסמך', salesNet: 10, returnsNet: 0, salesGross: 11.8, qty: 1, returnsQty: 0, invoicesCount: 1 },
    line('M1-S', 20, 1),
  ];
  for (const lines of [sold, [...sold].reverse()]) {
    const rows = foldModels(mergeItemRows(lines, [], normKey), [], MODELS);
    assert.deepEqual(rows.map((r) => [r.key, r.name, r.salesNet]), [['M1', 'שם M1', 30]]);
  }
  // an item without variants is named from Items too; only one missing from Items keeps its line name
  const solo = foldModels(mergeItemRows([line('M2', 5, 1), line('ZZ', 6, 1)], [], normKey), [], MODELS);
  assert.deepEqual(solo.map((r) => [r.key, r.name]), [['M2', 'שם M2'], ['ZZ', 'וריאנט ZZ']]);
});
