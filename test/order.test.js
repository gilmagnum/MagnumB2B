// node --test test/order.test.js  (pure, no database)
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeOrder, duplicateResult, REF_FIELD } from '../bridge/writeOrder.js';

test('clientRef: a malformed ref is rejected before anything is read or written', async () => {
  for (const clientRef of ['short', 'has space 12345', 'x'.repeat(65), 12345678, 'עברית-12345']) {
    await assert.rejects(() => writeOrder({ accountKey: '10', lines: [], clientRef }, { commit: true }), (e) => e.code === 'BAD_REF');
  }
});

test('clientRef: a resend returns the document already written; another customer -> REF_REUSED', () => {
  const existing = { ID: 118300, DocumentID: 11, AccountKey: '10505 ', Status: 0 };
  assert.deepEqual(duplicateResult(existing, '10505'), {
    orderId: 118300, committed: true, dryRun: false, duplicate: true, documentId: 11, accountKey: '10505', status: 'open',
  });
  assert.equal(duplicateResult({ ...existing, Status: 1 }, '10505').status, 'produced');
  assert.throws(() => duplicateResult(existing, '10830'), (e) => e.code === 'REF_REUSED');
  assert.equal(REF_FIELD, 'AdtText1');
});
