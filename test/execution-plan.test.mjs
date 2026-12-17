import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEAD,
  parseExecutionLead,
  resolveExecutionLead,
  selectExecutionPlan,
  validateExecutionLead,
} from '../src/core/execution-plan.mjs';

const plan = (fields, extra = '') => `# example\n\n## TL;DR (For humans)\n목표 한 줄.\n${fields}\n\n${extra}## Scope\n본문\n\n## Todos\n- [ ] 1. 일\n`;

test('a requested lead with a reason is declared as written', () => {
  for (const lead of ['sisyphus', 'hephaestus', 'atlas']) {
    const parsed = parseExecutionLead(plan(`Execution lead: ${lead}\nExecution rationale: 저장 복구를 끝까지 검수`));
    assert.equal(parsed.status, 'declared');
    assert.equal(parsed.lead, lead);
    assert.equal(parsed.rationale, '저장 복구를 끝까지 검수');
    assert.deepEqual(resolveExecutionLead(plan(`Execution lead: ${lead}\nExecution rationale: 이유`)), {
      ok: true,
      lead,
      rationale: '이유',
    });
  }
});

test('plans without the fields keep the historical default and are not invalid', () => {
  assert.deepEqual(resolveExecutionLead(plan('')), { ok: true, lead: DEFAULT_LEAD, rationale: null, defaulted: true });
  assert.deepEqual(resolveExecutionLead('# no tldr\n\n## Scope\n'), {
    ok: true,
    lead: DEFAULT_LEAD,
    rationale: null,
    defaulted: true,
  });
});

test('one field, an unknown role, a duplicate, or an empty reason is invalid', () => {
  const cases = [
    ['Execution lead: hephaestus', 'rationale-missing'],
    ['Execution rationale: 이유', 'lead-missing'],
    ['Execution lead: prometheus\nExecution rationale: 이유', 'lead-invalid'],
    ['Execution lead: nobody', 'lead-invalid'],
    ['Execution lead: hephaestus\nExecution rationale:    ', 'rationale-empty'],
    ['Execution lead: hephaestus\nExecution lead: sisyphus\nExecution rationale: 이유', 'lead-duplicate'],
    ['Execution lead: hephaestus\nExecution rationale: 하나\nExecution rationale: 둘', 'rationale-duplicate'],
  ];
  for (const [fields, reason] of cases) {
    const parsed = parseExecutionLead(plan(fields));
    assert.equal(parsed.status, 'invalid', fields);
    assert.equal(parsed.reason, reason, fields);
    assert.deepEqual(resolveExecutionLead(plan(fields)), { ok: false, reason, lead: null, rationale: null }, fields);
  }
});

test('hidden headings and declarations cannot override the real CRLF plan', () => {
  const text = [
    '  ````md', '~~~', '```', '## TL;DR', 'Execution lead: sisyphus', 'Execution rationale: example',
    '<!--', '`````', '<!-- example', '## TL;DR', '~~~', '-->',
    '## TL;DR', '~~~~', '```', '~~~', '## Scope', 'Execution lead: nobody', '~~~~',
    '<!--', 'Execution rationale: example', '## Scope', '-->',
    'Execution lead: atlas', 'Execution rationale: Verify integration', '## Scope', 'Execution lead: nobody',
  ].join('\r\n');
  assert.deepEqual(resolveExecutionLead(text), { ok: true, lead: 'atlas', rationale: 'Verify integration' });
});

test('strict validation requires an explicit execution role and meaningful rationale', () => {
  for (const lead of ['sisyphus', 'hephaestus', 'atlas']) {
    const text = plan(`Execution lead: ${lead}\nExecution rationale: Review migration`);
    assert.deepEqual(validateExecutionLead(text), { ok: true, lead, rationale: 'Review migration' });
  }
  for (const text of ['# no summary', plan(''), plan('Execution lead: atlas'),
    ...['  ', '<fill>', 'atlas', 'sisyphus', 'hephaestus', 'sisyphus|hephaestus|atlas', '<!-- hidden -->']
      .map(reason => plan(`Execution lead: atlas\nExecution rationale: ${reason}`))]) {
    assert.equal(validateExecutionLead(text).ok, false, text);
  }
  const invalid = validateExecutionLead(plan('Execution lead: prometheus'));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'lead-invalid');
});

test('only column-0 fields inside the TL;DR section count', () => {
  const indented = plan('  Execution lead: hephaestus\n  Execution rationale: 이유');
  assert.equal(parseExecutionLead(indented).status, 'unspecified');

  const outside = plan('', '## Scope\nExecution lead: hephaestus\nExecution rationale: 이유\n');
  assert.equal(parseExecutionLead(outside).status, 'unspecified');

  const fenced = plan('```text\nExecution lead: hephaestus\nExecution rationale: 이유\n```');
  assert.equal(parseExecutionLead(fenced).status, 'unspecified');

  const heading = '# x\n## TL;DR\n본문\n### 하위 제목\nExecution lead: hephaestus\nExecution rationale: 이유\n';
  assert.equal(parseExecutionLead(heading).status, 'declared');
});

test('selection prefers an explicit name and never falls through when it is missing', () => {
  assert.deepEqual(
    selectExecutionPlan({ explicitName: 'lead-hephaestus', availablePlans: ['lead-sisyphus', 'lead-hephaestus'] }),
    { kind: 'explicit', slug: 'lead-hephaestus' },
  );
  assert.deepEqual(
    selectExecutionPlan({ explicitName: 'lead-heph', availablePlans: ['lead-sisyphus', 'lead-hephaestus'] }),
    { kind: 'explicit', slug: 'lead-hephaestus' },
  );
  assert.deepEqual(
    selectExecutionPlan({ explicitName: 'lead-', availablePlans: ['lead-sisyphus', 'lead-hephaestus'] }),
    { kind: 'blocked', reason: 'explicit-ambiguous' },
  );
  assert.deepEqual(
    selectExecutionPlan({ explicitName: 'lead-missing', availablePlans: ['lead-sisyphus'], activePlans: ['lead-sisyphus'] }),
    { kind: 'blocked', reason: 'explicit-not-found' },
  );
});

test('selection order is active Boulder, paused Boulder, single plan, choice, new plan', () => {
  assert.deepEqual(selectExecutionPlan({ activePlans: ['lead-a'], availablePlans: ['lead-a', 'lead-b'] }), {
    kind: 'active',
    slug: 'lead-a',
  });
  assert.deepEqual(
    selectExecutionPlan({ activePlans: ['lead-a', 'lead-b'], availablePlans: ['lead-a', 'lead-b'] }),
    { kind: 'choose', candidates: ['lead-a', 'lead-b'] },
  );
  assert.deepEqual(selectExecutionPlan({ pausedPlans: ['lead-c'], availablePlans: ['lead-c'] }), {
    kind: 'paused',
    slug: 'lead-c',
  });
  assert.deepEqual(
    selectExecutionPlan({ pausedPlans: ['a', 'b'], availablePlans: ['a', 'b'] }),
    { kind: 'choose', candidates: ['a', 'b'] },
  );
  assert.deepEqual(selectExecutionPlan({ availablePlans: ['solo'] }), { kind: 'single', slug: 'solo' });
  assert.deepEqual(selectExecutionPlan({ availablePlans: ['a', 'b'] }), { kind: 'choose', candidates: ['a', 'b'] });
  assert.deepEqual(selectExecutionPlan({}), { kind: 'new' });
});

test('the same bytes always produce the same verdict', () => {
  const bytes = plan('Execution lead: hephaestus\nExecution rationale: 같은 이유');
  assert.deepEqual(parseExecutionLead(bytes), parseExecutionLead(bytes));
  assert.deepEqual(resolveExecutionLead(bytes), resolveExecutionLead(bytes));
  assert.equal(parseExecutionLead(bytes).lead, 'hephaestus');
});
