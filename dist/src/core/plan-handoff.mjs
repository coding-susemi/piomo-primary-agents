// Handoff identity for an explicitly executed plan.
//
// The router stores the exact bytes it selected immediately before handing the
// command to the Native skill. The first Native `read` of that same file must
// return those bytes before the first `task`/`workflow` delegation is allowed:
// a file swapped between the router's last check and the skill's read is
// detected, and a read of a different plan invalidates the evidence. Pure: the
// caller owns all I/O and passes the read result in.
import { createHash } from 'node:crypto';

export function normalizeText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sha256Text(text) {
  return createHash('sha256').update(normalizeText(text), 'utf8').digest('hex');
}

/** SHA-256 of the exact file bytes; CRLF and LF must not collapse. */
export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createPlanHandoff({
  sessionId, path, text, sha256, role, provider, modelId, thinking, members = [],
}) {
  const body = normalizeText(text);
  return {
    sessionId,
    path,
    body,
    lines: body.split('\n'),
    sha256: sha256 ?? sha256Text(body),
    role,
    provider: provider ?? null,
    modelId: modelId ?? null,
    thinking: thinking ?? null,
    status: 'awaiting-read',
    reason: null,
    reads: new Map(),
    covered: new Set(),
    admitted: new Set(),
    members: members.map(member => createPlanHandoff({ sessionId, role, provider, modelId, thinking, ...member })),
  };
}

function rangeOf(input, totalLines) {
  const offset = Number.isInteger(input?.offset) && input.offset > 0 ? input.offset : 1;
  const start = Math.min(offset, Math.max(1, totalLines));
  const limit = Number.isInteger(input?.limit) && input.limit > 0 ? input.limit : null;
  const end = limit === null ? totalLines : Math.min(start + limit - 1, totalLines);
  return { start, end: Math.max(start - 1, end) };
}

/**
 * Record a read call. `samePath` is the caller's normalized comparison of the
 * read target with the selected plan; `isPlan` marks any other plan file, whose
 * read invalidates this handoff.
 * @returns {'read'|'other'|'ignored'}
 */
export function beginRead(handoff, { toolCallId, input, samePath, isPlan }) {
  if (!handoff) return 'ignored';
  if (!samePath) {
    if (isPlan) {
      handoff.status = 'failed';
      handoff.reason = 'other-plan-read';
    }
    return 'other';
  }
  const range = rangeOf(input, handoff.lines.length);
  // A re-read of already covered lines is not new evidence by itself:
  // completeRead compares the returned bytes and either keeps the coverage or
  // fails with body-mismatch. Clearing coverage here would discard a verified
  // handoff for a confirmation read of the same plan.
  handoff.reads.set(toolCallId, range);
  return 'read';
}

function compareRange(handoff, range, text, details) {
  const truncation = details?.truncation;
  const truncated = truncation?.truncated === true;
  let count = range.end - range.start + 1;
  if (truncated) {
    const outputLines = Number.isInteger(truncation.outputLines) ? truncation.outputLines : 0;
    count = Math.max(0, Math.min(outputLines, count));
  }
  const expected = handoff.lines.slice(range.start - 1, range.start - 1 + count);
  let actual = normalizeText(text).split('\n');
  if (truncated) {
    actual = actual.slice(0, count);
  } else if (actual.length === expected.length + 1 && actual[actual.length - 1] === '') {
    // The tool appends one newline when it also emits a continuation notice.
    actual = actual.slice(0, -1);
  }
  if (expected.length !== actual.length) return { ok: false, count: 0 };
  for (let index = 0; index < expected.length; index += 1) {
    if (expected[index] !== actual[index]) return { ok: false, count: 0 };
  }
  return { ok: true, count };
}

/**
 * Record a completed read result. `text` is the non-model-only text content of
 * the read result; `details` is the read tool's details.
 * @returns {{ok: boolean, verified: boolean, reason?: string}}
 */
export function completeRead(handoff, { toolCallId, text, details }) {
  if (!handoff) return { ok: false, verified: false, reason: 'no-handoff' };
  const range = handoff.reads.get(toolCallId);
  if (!range) return { ok: false, verified: false, reason: 'not-tracked' };
  handoff.reads.delete(toolCallId);
  if (handoff.status === 'failed') return { ok: false, verified: false, reason: handoff.reason };
  const compared = compareRange(handoff, range, text, details);
  if (!compared.ok) {
    handoff.status = 'failed';
    handoff.reason = 'body-mismatch';
    handoff.covered.clear();
    return { ok: false, verified: false, reason: handoff.reason };
  }
  for (let line = range.start; line < range.start + compared.count; line += 1) handoff.covered.add(line);
  if (handoff.covered.size === handoff.lines.length) {
    handoff.status = 'verified';
    handoff.reason = null;
  }
  return { ok: true, verified: handoff.status === 'verified' };
}

/**
 * The first `task`/`workflow` delegation may start only with a completed,
 * matching read, no read in flight, the same plan bytes, and the live role
 * still being the one the router applied. A missing read is recoverable: it
 * blocks this call but leaves the handoff open, so the same request can retry
 * after a matching read completes. A mismatch, changed bytes, another plan or
 * a role change is final for this request.
 * @returns {null | {block: true, reason: string}}
 */
export function delegationVerdict(handoff, { live, fileSha, toolCallId }) {
  if (!handoff) return null;
  const fail = (reason) => {
    handoff.status = 'failed';
    handoff.reason = reason;
    return { block: true, reason };
  };
  if (handoff.status === 'failed') {
    return { block: true, reason: `plan handoff failed: ${handoff.reason ?? 'unknown'}` };
  }
  if (fileSha !== handoff.sha256) return fail('plan-changed');
  if (!live || live.role !== handoff.role
    || live.provider !== handoff.provider
    || live.modelId !== handoff.modelId
    || (handoff.thinking !== null && live.thinking !== handoff.thinking)) {
    return fail('role-changed');
  }
  // Missing read evidence blocks only this call. A valid read can recover it.
  const documents = [handoff, ...handoff.members];
  if (documents.some(document => document.reads.size > 0)) return { block: true, reason: 'read-in-flight' };
  if (!fullyRead(handoff)) return { block: true, reason: 'read-required' };
  // Admission is not success: every start re-checks the file and the live role
  // until a result for an admitted call arrives.
  handoff.status = 'admitted';
  handoff.admitted.add(toolCallId);
  return null;
}

function fullyRead(handoff) {
  return [handoff, ...handoff.members].every(document => document.covered.size === document.lines.length
    && (document.status === 'verified' || document.status === 'admitted'));
}

export const RECEIPT_LIMIT = 8;

/** Session + normalized plan path + raw-byte hash: one verified read identity. */
export function receiptKey({ sessionId, path, sha256 }) {
  return `${sessionId}\u0000${path}\u0000${sha256}`;
}

function sameIdentity(candidate, handoff) {
  return candidate.role === handoff.role
    && candidate.provider === handoff.provider
    && candidate.modelId === handoff.modelId
    && candidate.thinking === handoff.thinking;
}

/**
 * Record a fully read and verified handoff as this session's re-entry receipt.
 * The caller supplies the timestamp, so this module stays clock-free.
 * @returns {object|null} the stored receipt, or null when nothing was verified
 */
export function rememberReceipt(receipts, handoff, { at }) {
  if (!handoff || !fullyRead(handoff)) return null;
  const receipt = {
    sessionId: handoff.sessionId,
    path: handoff.path,
    sha256: handoff.sha256,
    role: handoff.role,
    provider: handoff.provider,
    modelId: handoff.modelId,
    thinking: handoff.thinking,
    verifiedAt: at ?? null,
  };
  const key = receiptKey(receipt);
  // Re-insert so the newest receipt is last and the cap drops the oldest.
  receipts.delete(key);
  receipts.set(key, receipt);
  while (receipts.size > RECEIPT_LIMIT) receipts.delete(receipts.keys().next().value);
  return receipt;
}

/** @returns {object|null} the receipt for this handoff's bytes and live role */
export function matchReceipt(receipts, handoff) {
  if (!receipts || !handoff) return null;
  const receipt = receipts.get(receiptKey(handoff));
  if (!receipt || !sameIdentity(receipt, handoff)) return null;
  return receipt;
}

/**
 * Mark a new handoff verified from a receipt: the same session already read
 * these exact bytes under this exact role, so no second read is required.
 * @returns {boolean} whether the handoff was seeded
 */
export function seedVerifiedFromReceipt(handoff, receipt) {
  if (!handoff || !receipt) return false;
  if (receipt.sessionId !== handoff.sessionId
    || receipt.path !== handoff.path
    || receipt.sha256 !== handoff.sha256
    || !sameIdentity(receipt, handoff)) return false;
  for (const document of [handoff, ...handoff.members]) {
    for (let line = 1; line <= document.lines.length; line += 1) document.covered.add(line);
    document.status = 'verified';
    document.reason = null;
  }
  return true;
}

export const HANDOFF_BLOCK_TEXT = {
  'read-required': '선택한 계획을 끝까지 읽어야 첫 위임을 시작할 수 있어요. 다 읽은 뒤 같은 요청에서 다시 위임하세요.',
  'read-in-flight': '계획 읽기가 진행 중이에요. 끝난 뒤 같은 요청에서 다시 위임하세요.',
  'body-mismatch': '읽은 계획 본문이 실행 시점의 계획과 달라요. 새 /ulw-execute 요청으로 다시 확인하세요.',
  'plan-changed': '실행 직전 확인한 계획 파일이 바뀌었어요. 새 /ulw-execute 요청이 필요해요.',
  'other-plan-read': '다른 계획 파일을 읽어 이 실행의 증거가 무효가 됐어요. 새 /ulw-execute 요청이 필요해요.',
  'role-changed': '실행 시점의 역할·모델과 지금 세션이 달라 첫 위임을 막았어요. 새 /ulw-execute 요청이 필요해요.',
};

export function handoffBlockReason(reason) {
  return `${HANDOFF_BLOCK_TEXT[reason] ?? '계획 인계를 확인하지 못했어요.'} (${reason})`;
}
