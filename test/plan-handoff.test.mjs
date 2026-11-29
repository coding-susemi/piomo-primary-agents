import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECEIPT_LIMIT,
  beginRead,
  completeRead,
  createPlanHandoff,
  delegationVerdict,
  matchReceipt,
  rememberReceipt,
  seedVerifiedFromReceipt,
  sha256Bytes,
  sha256Text,
} from '../src/core/plan-handoff.mjs';

const BODY = [
  'Execution lead: hephaestus',
  'Execution rationale: 이유',
  '',
  '## Todos',
  '- [ ] 1. work',
  '',
].join('\n');

const LIVE = { role: 'hephaestus', provider: 'sub', modelId: 'lane-daily', thinking: 'high' };

function handoffFor({ text = BODY, path = 'C:/tmp/plan.md', live = LIVE } = {}) {
  return createPlanHandoff({
    sessionId: 'session-1',
    path,
    text,
    sha256: sha256Text(text),
    role: live.role,
    provider: live.provider,
    modelId: live.modelId,
    thinking: live.thinking,
  });
}

function finishRead(handoff, toolCallId, text) {
  beginRead(handoff, { toolCallId, input: {}, samePath: true, isPlan: false });
  return completeRead(handoff, { toolCallId, text });
}

test('the handoff hash is over the exact bytes, not normalized text', () => {
  const crlf = Buffer.from('a\r\nb\r\n', 'utf8');
  const lf = Buffer.from('a\nb\n', 'utf8');
  assert.notEqual(sha256Bytes(crlf), sha256Bytes(lf));
  assert.equal(sha256Text(crlf), sha256Text(lf), 'normalized text alone would collapse the two');
});

test('a handoff keeps the raw-byte hash while comparing normalized lines', () => {
  const bytes = Buffer.from('Execution lead: sisyphus\r\nExecution rationale: 이유\r\n', 'utf8');
  const handoff = createPlanHandoff({
    sessionId: 's',
    path: 'C:/tmp/plan.md',
    text: bytes.toString('utf8'),
    sha256: sha256Bytes(bytes),
    role: 'sisyphus',
  });
  assert.equal(handoff.sha256, sha256Bytes(bytes));
  assert.equal(handoff.body, 'Execution lead: sisyphus\nExecution rationale: 이유\n');
  assert.deepEqual(handoff.lines, ['Execution lead: sisyphus', 'Execution rationale: 이유', '']);
});

test('a second read of a covered range keeps the verified handoff', () => {
  const handoff = handoffFor();
  assert.equal(finishRead(handoff, 'read-all', BODY).verified, true);
  const coveredBefore = handoff.covered.size;

  beginRead(handoff, { toolCallId: 'read-again', input: { offset: 2, limit: 1 }, samePath: true, isPlan: false });
  const again = completeRead(handoff, { toolCallId: 'read-again', text: 'Execution rationale: 이유' });

  assert.equal(again.ok, true);
  assert.equal(handoff.status, 'verified');
  assert.equal(handoff.covered.size, coveredBefore);
  assert.equal(delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-1',
  }), null);
});

test('an overlapping re-read with matching text keeps the verified handoff', () => {
  const handoff = handoffFor();
  assert.equal(finishRead(handoff, 'read-all', BODY).verified, true);
  const coveredBefore = handoff.covered.size;
  const overlap = handoff.lines.slice(3).join('\n');

  beginRead(handoff, { toolCallId: 'read-overlap', input: { offset: 4 }, samePath: true, isPlan: false });
  const again = completeRead(handoff, { toolCallId: 'read-overlap', text: overlap });

  assert.equal(again.ok, true);
  assert.equal(handoff.status, 'verified');
  assert.equal(handoff.covered.size, coveredBefore);
  assert.equal(delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-1',
  }), null);
});

test('a re-read with different bytes still fails with body-mismatch', () => {
  const handoff = handoffFor();
  assert.equal(finishRead(handoff, 'read-all', BODY).verified, true);

  beginRead(handoff, { toolCallId: 'read-bad', input: { offset: 2, limit: 1 }, samePath: true, isPlan: false });
  const bad = completeRead(handoff, { toolCallId: 'read-bad', text: 'different bytes' });

  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'body-mismatch');
  assert.equal(handoff.status, 'failed');
  assert.equal(handoff.covered.size, 0);
  const verdict = delegationVerdict(handoff, { live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-1' });
  assert.equal(verdict.block, true);
  assert.match(verdict.reason, /body-mismatch/);

  // A genuine mismatch is terminal: a later matching read cannot revive it.
  finishRead(handoff, 'read-recover', BODY);
  assert.equal(handoff.status, 'failed');
  const stillBlocked = delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-2',
  });
  assert.equal(stillBlocked.block, true);
  assert.match(stillBlocked.reason, /body-mismatch/);
});

test('a read-required block does not latch: a matching read allows the retry', () => {
  const handoff = handoffFor();
  const blocked = delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-1',
  });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /read-required/);
  assert.equal(handoff.status, 'awaiting-read');

  assert.equal(finishRead(handoff, 'read-retry', BODY).verified, true);
  assert.equal(delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-2',
  }), null);
});

test('a read-in-flight block does not latch the verified handoff', () => {
  const handoff = handoffFor();
  assert.equal(finishRead(handoff, 'read-all', BODY).verified, true);
  beginRead(handoff, { toolCallId: 'read-again', input: { offset: 2, limit: 1 }, samePath: true, isPlan: false });

  const blocked = delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-1',
  });
  assert.equal(blocked.block, true);
  assert.equal(blocked.reason, 'read-in-flight');
  assert.equal(handoff.status, 'verified');

  assert.equal(completeRead(handoff, {
    toolCallId: 'read-again', text: 'Execution rationale: 이유',
  }).ok, true);
  assert.equal(delegationVerdict(handoff, {
    live: LIVE, fileSha: handoff.sha256, toolCallId: 'task-2',
  }), null);
});

function verifiedHandoff(options) {
  const handoff = handoffFor(options);
  assert.equal(finishRead(handoff, 'read-all', handoff.body).verified, true);
  return handoff;
}

test('a receipt-seeded handoff allows delegation with no read', () => {
  const receipts = new Map();
  const first = verifiedHandoff();
  rememberReceipt(receipts, first, { at: '2026-11-29T00:00:00.000Z' });

  const next = handoffFor();
  assert.equal(seedVerifiedFromReceipt(next, matchReceipt(receipts, next)), true);
  assert.equal(next.status, 'verified');
  assert.equal(next.covered.size, next.lines.length);
  assert.equal(delegationVerdict(next, {
    live: LIVE, fileSha: next.sha256, toolCallId: 'task-1',
  }), null);
});

test('receipt matching rejects a different sha or a different live identity', () => {
  const receipts = new Map();
  rememberReceipt(receipts, verifiedHandoff(), { at: '2026-11-29T00:00:00.000Z' });

  const changed = handoffFor({ text: `${BODY}changed\n` });
  assert.equal(matchReceipt(receipts, changed), null);
  assert.equal(seedVerifiedFromReceipt(changed, matchReceipt(receipts, changed)), false);
  assert.equal(changed.status, 'awaiting-read');

  const otherRole = handoffFor({ live: { ...LIVE, role: 'sisyphus' } });
  assert.equal(matchReceipt(receipts, otherRole), null);
  const otherModel = handoffFor({ live: { ...LIVE, modelId: 'lane-other' } });
  assert.equal(matchReceipt(receipts, otherModel), null);
  const otherThinking = handoffFor({ live: { ...LIVE, thinking: 'off' } });
  assert.equal(matchReceipt(receipts, otherThinking), null);
  const otherPath = handoffFor({ path: 'C:/tmp/other-plan.md' });
  assert.equal(matchReceipt(receipts, otherPath), null);
});

test('the receipt map keeps only the newest eight', () => {
  const receipts = new Map();
  for (let index = 0; index < RECEIPT_LIMIT + 2; index += 1) {
    const handoff = verifiedHandoff({ path: `C:/tmp/plan-${index}.md` });
    rememberReceipt(receipts, handoff, { at: `at-${index}` });
  }
  assert.equal(receipts.size, RECEIPT_LIMIT);
  assert.equal(matchReceipt(receipts, handoffFor({ path: 'C:/tmp/plan-0.md' })), null);
  assert.notEqual(
    matchReceipt(receipts, handoffFor({ path: `C:/tmp/plan-${RECEIPT_LIMIT + 1}.md` })),
    null,
  );
});

test('an unverified handoff is never recorded as a receipt', () => {
  const receipts = new Map();
  const handoff = handoffFor();
  assert.equal(rememberReceipt(receipts, handoff, { at: 'at' }), null);
  assert.equal(receipts.size, 0);

  beginRead(handoff, { toolCallId: 'read-bad', input: { offset: 2, limit: 1 }, samePath: true, isPlan: false });
  completeRead(handoff, { toolCallId: 'read-bad', text: 'different bytes' });
  assert.equal(handoff.status, 'failed');
  assert.equal(rememberReceipt(receipts, handoff, { at: 'at' }), null);
  assert.equal(receipts.size, 0);
});
