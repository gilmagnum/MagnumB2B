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

test('receipts interleave within the orders page range (reply 141)', async () => {
  const { receiptRange, mergeByIdDesc } = await import('../bridge/read.js');
  const o = (id) => ({ stockId: id });
  // first page, full: receipts newer than the page's oldest order, no upper bound
  assert.deepEqual(receiptRange([o(90), o(80), o(70)], { limit: 3, offset: 0 }), { maxId: undefined, minId: 70, none: false });
  // middle page: strictly inside the page
  assert.deepEqual(receiptRange([o(60), o(50), o(40)], { limit: 3, offset: 3 }), { maxId: 61, minId: 40, none: false });
  // last (short) page: everything older too
  assert.deepEqual(receiptRange([o(30)], { limit: 3, offset: 6 }), { maxId: 31, minId: undefined, none: false });
  // no orders at all on the first page: all receipts; past the end: none
  assert.deepEqual(receiptRange([], { limit: 3, offset: 0 }), { maxId: undefined, minId: undefined, none: false });
  assert.equal(receiptRange([], { limit: 3, offset: 9 }).none, true);
  assert.deepEqual(mergeByIdDesc([o(90), o(70)], [o(95), o(80)]).map((r) => r.stockId), [95, 90, 80, 70]);
});
