// node --test test/stock.test.js  (pure, no database)
import test from 'node:test';
import assert from 'node:assert/strict';
import { rollUpStock } from '../bridge/read.js';

test('parent stock = max(own, 0) + sum of non-negative children', () => {
  const own = new Map([['P', -16784], ['C1', 10], ['C2', -3], ['C3', 5], ['Q', 7], ['S', -2]]);
  const children = new Map([['P', new Set(['C1', 'C2', 'C3'])], ['Q', new Set(['C9'])]]);
  const out = rollUpStock(own, children, (k) => own.get(k));
  assert.equal(out.get('P'), 15); // negative own and negative child ignored
  assert.equal(out.get('Q'), 7); // child without stock adds nothing
  assert.equal(out.get('S'), -2); // no children: own balance kept as-is
  assert.equal(out.get('C2'), -3); // children keep their own balance
});

test('receipts tile the ID axis across order pages with no gaps (replies 141 / 143)', async () => {
  const { receiptRange, mergeByIdDesc } = await import('../bridge/read.js');
  const o = (id) => ({ stockId: id });
  const orderIds = [90, 80, 70, 60, 50, 40, 30]; // pages of 3: [90,80,70] [60,50,40] [30]
  const receiptIds = [95, 85, 65, 55, 35, 20]; // 65 sits BETWEEN page 1 (min 70) and page 2 (max 60)
  const limit = 3;
  const shown = [];
  for (let offset = 0; offset <= 9; offset += limit) {
    const page = orderIds.slice(offset, offset + limit).map(o);
    const r = receiptRange(page, { limit, offset, prevMinId: offset > 0 ? orderIds[offset - 1] : undefined });
    if (r.none) continue;
    shown.push(...receiptIds.filter((id) => (r.minId === undefined || id > r.minId) && (r.maxId === undefined || id < r.maxId)));
  }
  assert.deepEqual(shown, receiptIds); // every receipt exactly once, in order

  assert.deepEqual(receiptRange([o(90), o(80), o(70)], { limit: 3, offset: 0 }), { maxId: undefined, minId: 70, none: false });
  assert.deepEqual(receiptRange([o(60), o(50), o(40)], { limit: 3, offset: 3, prevMinId: 70 }), { maxId: 70, minId: 40, none: false });
  assert.deepEqual(receiptRange([o(30)], { limit: 3, offset: 6, prevMinId: 40 }), { maxId: 40, minId: undefined, none: false });
  // an exactly-full last page: the next (empty) page still returns everything older
  assert.deepEqual(receiptRange([], { limit: 3, offset: 3, prevMinId: 70 }), { maxId: 70, minId: undefined, none: false });
  // no orders at all: page 1 gets all receipts; far past the end: none
  assert.deepEqual(receiptRange([], { limit: 3, offset: 0 }), { maxId: undefined, minId: undefined, none: false });
  assert.equal(receiptRange([], { limit: 3, offset: 9, prevMinId: undefined }).none, true);
  assert.deepEqual(mergeByIdDesc([o(90), o(70)], [o(95), o(80)]).map((r) => r.stockId), [95, 90, 80, 70]);
});

test('doc-id lists: an empty env value means none, unset means the default (reply 147)', async () => {
  const { idList } = await import('../bridge/read.js');
  assert.deepEqual(idList(undefined, '3,73'), [3, 73]);
  assert.deepEqual(idList('', '3,73'), []); // CREDIT_DOC_IDS= -> no credit rows
  assert.deepEqual(idList(' ', '3,73'), []);
  assert.deepEqual(idList('0', '3,73'), []); // never DocumentID IN (0)
  assert.deepEqual(idList('31, 43,,x,-2,0,1.5', '31'), [31, 43]);
});

test('capRows: limit + 1 fetched rows tell whether the list is cut (reply 167)', async () => {
  const { capRows } = await import('../bridge/read.js');
  const r = (n) => Array.from({ length: n }, (_, i) => ({ ID: i + 1 }));
  assert.deepEqual(capRows(r(0), 3), { rows: [], truncated: false });
  assert.deepEqual(capRows(r(2), 3), { rows: r(2), truncated: false });
  assert.deepEqual(capRows(r(3), 3), { rows: r(3), truncated: false }); // exactly limit: not truncated
  assert.deepEqual(capRows(r(4), 3), { rows: r(3), truncated: true }); // limit + 1: truncated, returns limit

  // with hasMore known, an exactly-full LAST page takes everything older (no empty next page needed)
  const { receiptRange } = await import('../bridge/read.js');
  const o = (id) => ({ stockId: id });
  assert.deepEqual(receiptRange([o(90), o(80), o(70)], { limit: 3, offset: 0, hasMore: false }), { maxId: undefined, minId: undefined, none: false });
  assert.deepEqual(receiptRange([o(90), o(80), o(70)], { limit: 3, offset: 0, hasMore: true }), { maxId: undefined, minId: 70, none: false });
});
