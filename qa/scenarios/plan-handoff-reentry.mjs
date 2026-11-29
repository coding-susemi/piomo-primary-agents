// Plan-handoff read gate - recoverable first read + same-SHA re-entry.
//
// Entry 1: /ulw-execute on an existing plan, the model delegates immediately ->
// the read-required gate blocks it and paints the lock notice. The same
// request then reads the whole plan and retries the task: the recoverable
// block admits it without a new /ulw-execute.
// Entry 2: /ulw-execute on the same unchanged plan; the in-memory receipt makes
// the new handoff verified, so the model's immediate task runs with no read and
// no lock notice.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  isTitleRequest, paneRaw, readRecent, runTuiScenario, sessionEntries, stopStateCount,
  submitText, textOfMessage, toolResults, waitOutput, waitTurnEnd, writeText,
} from './lib.mjs';
import { SEEDED_MODEL_PROFILES } from '../harness.mjs';

const SLUG = 'handoff-reentry';
const PLAN_MARK = 'QA-REENTRY-PLAN';
const LOCK_TEXT = '읽어야';
const PLAN_TEXT = [
  `# ${SLUG} ${PLAN_MARK}`,
  '',
  '## TL;DR (For humans)',
  'Execution lead: sisyphus',
  'Execution rationale: QA same-SHA re-entry check',
  '',
  '## Todos',
  '- [ ] 1. one',
  '',
].join('\n');

const OMO = {
  model_profiles: SEEDED_MODEL_PROFILES,
  task: { default_execution_mode: 'in-process' },
  categories: {
    quick: { description: 'Handoff re-entry child', model: 'qa-mock/claude-mock-medium', variant: 'medium' },
  },
};

function childTask(label) {
  return {
    tool: 'task',
    arguments: {
      category: 'quick',
      prompt: `PIOMO_HANDOFF_CHILD_${label}`,
      description: `Handoff reentry child ${label}`,
      run_in_background: false,
    },
  };
}

/**
 * Scripted provider. Turn 1 delegates (blocked), reads, delegates again
 * (recovered). Turn 2 delegates at once (receipt seeded, no read).
 */
function scriptedRoute(log) {
  let turn = 0;
  let stage = 0;
  return (body) => {
    if (isTitleRequest(body)) return { text: 'Handoff reentry title' };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const index = messages.findLastIndex(message => message.role === 'user');
    const userText = index < 0 ? '' : textOfMessage(messages[index]);
    const toolTexts = messages.slice(index + 1)
      .filter(message => message?.role === 'tool')
      .map(message => textOfMessage(message));
    if (userText.includes('PIOMO_HANDOFF_CHILD_')) return { text: 'PIOMO_HANDOFF_CHILD_DONE' };
    // The host expands /ulw-execute into a skill instruction whose
    // <user-request> holds only the slug, so the command text is not literal.
    const execute = userText.includes('ulw-execute') && userText.includes(SLUG);
    if (!execute) return { text: 'PIOMO_HANDOFF_ACK' };
    if (toolTexts.length === 0) {
      turn += 1;
      stage = 0;
    }
    stage += 1;
    if (turn === 1 && stage === 1) {
      log.push({ turn, stage, tool: 'task' });
      return childTask('FIRST');
    }
    if (turn === 1 && stage === 2) {
      log.push({ turn, stage, tool: 'read' });
      return { tool: 'read', arguments: { path: `.omo/plans/${SLUG}.md` } };
    }
    if (turn === 1 && stage === 3) {
      log.push({ turn, stage, tool: 'task', after: 'read' });
      return childTask('RETRY');
    }
    if (turn === 2 && stage === 1) {
      log.push({ turn, stage, tool: 'task' });
      return childTask('SECOND');
    }
    return { text: 'PIOMO_HANDOFF_TURN_DONE' };
  };
}

export async function run({ out, shim }) {
  const scripted = [];
  const result = await runTuiScenario({
    out,
    name: 'plan-handoff-reentry',
    evidenceName: 'plan-handoff-reentry',
    label: 'PiOMO plan handoff re-entry',
    requireEditor: true,
    scenarioOptions: { modelProfiles: OMO, ...(shim ? { packages: [], extraExtensions: [shim] } : {}) },
    mockOptions: { route: scriptedRoute(scripted) },
    body: async (pane, record, scenario) => {
      const planDir = join(scenario.workDir, '.omo', 'plans');
      mkdirSync(planDir, { recursive: true });
      writeFileSync(join(planDir, `${SLUG}.md`), PLAN_TEXT, 'utf8');

      const entries = () => sessionEntries(scenario.sessionFile);
      const runExecute = async (name) => {
        const resultsBefore = toolResults(entries()).length;
        const stopBefore = stopStateCount(entries());
        const pendingNotice = name === 'first'
          ? waitOutput(pane, LOCK_TEXT, { timeout: 20000 }).catch(() => ({ code: 1 }))
          : null;
        await submitText(pane, `/ulw-execute ${SLUG}`);
        const notice = await pendingNotice;
        if (notice?.code === 0) {
          record.frames.push({ name: 'entry-first-lock-notice', text: readRecent(pane) });
          writeFileSync(join(out, 'entry-first.ansi'), paneRaw(pane));
        }
        await waitTurnEnd(scenario.sessionFile, stopBefore, { timeout: 90000 });
        const fresh = toolResults(entries()).slice(resultsBefore);
        const tasks = fresh.filter(entry => entry.toolName === 'task');
        const read = fresh.filter(entry => entry.toolName === 'read').at(-1) ?? null;
        const result = {
          name,
          locked: fresh.some(entry => entry.text.includes(LOCK_TEXT)),
          paneSawLock: notice === null ? null : notice.code === 0,
          blockedTask: tasks.find(entry => entry.isError) ?? null,
          task: tasks.at(-1) ?? null,
          read,
        };
        record.checks[name] = result;
        return result;
      };

      const first = await runExecute('first');
      const second = await runExecute('second');
      record.checks.scripted = scripted;
      record.checks.turns = scripted.reduce((max, entry) => Math.max(max, entry.turn), 0);
      record.checks.secondFrame = readRecent(pane);
      writeFileSync(join(out, 'entry-second.ansi'), paneRaw(pane));

      const ok = record.checks.editorInstalled === true
        && first.locked === true
        && first.blockedTask !== null
        && first.blockedTask.text.includes(LOCK_TEXT)
        && first.read !== null
        && first.task?.isError === false
        && second.locked === false
        && second.read === null
        && second.task?.isError === false
        && scripted.filter(entry => entry.turn === 2).every(entry => entry.tool !== 'read');
      return {
        ok,
        reason: ok ? null : 'handoff re-entry assertions failed; see checks',
        firstTaskText: first.task?.text ?? null,
        secondTaskText: second.task?.text ?? null,
      };
    },
  });
  writeText(out, 'plan-handoff-reentry.json', `${JSON.stringify({
    ok: result.ok,
    pane: result.pane,
    checks: result.checks,
    cleanup: result.cleanup,
  }, null, 2)}\n`);
  writeText(out, 'SUMMARY.md', [
    '# Plan handoff re-entry - summary',
    '',
    `- Result: ${result.ok ? 'PASS' : 'FAIL'}`,
    `- Pane: ${result.pane}`,
    `- Session: ${result.sessionFile}`,
    `- Cleanup: ${JSON.stringify(result.cleanup ?? {})}`,
    '',
    '## Gate log lines',
    '',
    '```text',
    `entry 1 blocked task: ${JSON.stringify(result.checks.first?.blockedTask ?? null)}`,
    `entry 1 lock in pane: ${result.checks.first?.paneSawLock}`,
    `entry 1 recovered task: ${JSON.stringify(result.checks.first?.task ?? null)}`,
    `entry 2 lock seen: ${result.checks.second?.locked}`,
    `entry 2 read issued: ${result.checks.second?.read !== null}`,
    `entry 2 task: ${JSON.stringify(result.checks.second?.task ?? null)}`,
    `scripted calls: ${JSON.stringify(result.checks.scripted)}`,
    '```',
  ].join('\n'));
  return result;
}

if (process.argv[1]?.endsWith('plan-handoff-reentry.mjs')) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, shim: { type: 'string' } } });
  if (!values.out) {
    console.error('usage: node qa/scenarios/plan-handoff-reentry.mjs --out <evidence dir> [--shim <installed extension>]');
    process.exitCode = 2;
  } else {
    run({ out: values.out, shim: values.shim }).catch((error) => {
      console.error(error?.stack ?? error);
      process.exitCode = 1;
    });
  }
}
