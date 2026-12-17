import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADAPTER_MISSING_NOTICE,
  EXECUTE_PICKER_TITLE,
  PLAN_BOOTSTRAP_TEXT,
  STREAMING_EXECUTE_NOTICE,
  SUBMIT_LOCKED_NOTICE,
  createOrchestrator,
} from '../src/core/orchestration.mjs';
import {
  createGateMirror, isUlwExecute, isUlwExecuteSkillPath,
} from '../src/core/gate-mirror.mjs';
import { defaultRoster, setAgentPin } from '../contract/schema.mjs';
import { sha256Bytes } from '../src/core/plan-handoff.mjs';
import extension from '../src/index.mjs';

const LANE_CONFIG = {
  '[native]': {
    model_profiles: {
      'daily-normal': { models: [{ providers: ['sub'], model: 'lane-daily', variant: 'medium' }] },
      'daily-heavy': { models: [{ providers: ['sub'], model: 'lane-daily-heavy', variant: 'high' }] },
      'geeky-normal': { models: [{ providers: ['gpt'], model: 'gpt-lane-geeky', variant: 'medium' }] },
      'geeky-heavy': { models: [{ providers: ['gpt'], model: 'gpt-lane-heavy', variant: 'high' }] },
    },
  },
};

const MODELS = [
  { provider: 'sub', id: 'lane-daily' },
  { provider: 'sub', id: 'lane-daily-heavy' },
  { provider: 'gpt', id: 'gpt-lane-geeky' },
  { provider: 'gpt', id: 'gpt-lane-heavy' },
];

const PLAN_MODELS = [...MODELS, { provider: 'sub', id: 'plan-pin' }];
const PLAN_PIN = { provider: 'sub', modelId: 'plan-pin', thinking: 'high' };

function fakeRegistry(models = MODELS) {
  const list = models.map(model => ({ provider: model.provider, id: model.id }));
  return {
    find(provider, modelId) {
      return list.find(model => model.provider === provider && model.id === modelId);
    },
    getAvailable() { return list; },
    getAll() { return list; },
  };
}

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'piomo-orchestration-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const homeDir = join(root, '.omo');
  const agentDir = join(homeDir, 'agent');
  mkdirSync(join(agentDir, 'primary-agents', 'memory'), { recursive: true });
  writeFileSync(join(homeDir, 'omo.jsonc'), JSON.stringify(LANE_CONFIG), 'utf8');
  return { root, homeDir, agentDir };
}

class FakeBase {
  constructor(tui, theme, keybindings) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.text = '';
    this.borderColor = '#123456';
    this.inputs = [];
  }

  handleInput(data) { this.inputs.push(data); }

  isShowingAutocomplete() { return false; }

  getText() { return this.text; }

  getLines() { return this.text.split('\n'); }

  getCursor() { return { line: 0, col: 0 }; }

  setText(text) { this.text = text; }
}

function fakeUi(log, options = {}) {
  let hostAttempts = 0;
  const calls = {
    notify: [], status: [], title: [], widget: [], editorSet: 0, select: [], hostSubmit: [],
  };
  let factory = null;
  let editor = null;
  let selectResult = null;
  const keybindings = { matches: (data, action) => data === '\t' && action === 'tui.input.tab' };
  const ui = {
    getEditorComponent() { return factory; },
    setEditorComponent(next) {
      calls.editorSet += 1;
      factory = next;
      if (next) {
        editor = next({}, {}, keybindings);
        // The host assigns onSubmit after the factory returns (P7).
        editor.onSubmit = (text, details) => {
          // Model a host submit loop: the first call re-enters the editor's
          // onSubmit; the second call is the actual delivery.
          if (options.hostSubmitReenter === true) {
            hostAttempts += 1;
            if (hostAttempts === 1) return editor.onSubmit(text, details);
          }
          calls.hostSubmit.push({ text, details });
        };
      }
    },
    setWidget(_key, content, options) { calls.widget.push({ key: _key, content, options }); },
    setStatus(key, text) { calls.status.push(text); log.push({ kind: 'label' }); },
    setTitle(title) { calls.title.push(title); },
    notify(message, type) { calls.notify.push({ message, type }); },
    async select(title, names) {
      calls.select.push({ title, names });
      return typeof selectResult === 'function' ? selectResult(names) : selectResult;
    },
  };
  return {
    ui,
    calls,
    get editor() { return editor; },
    setSelect(value) { selectResult = value; },
  };
}

function identity(agentId, id = 'identity') {
  return { type: 'custom', customType: 'primary-agent/v1', id, data: { schemaVersion: 1, agentId } };
}

function messageEntry(id = 'message-1') {
  return { type: 'message', id, role: 'user', content: [] };
}

function initialBranch() {
  return [
    { type: 'model_change', id: 'initial-model', provider: 'runtime', modelId: 'default-x' },
    {
      type: 'thinking_level_change',
      id: 'initial-thinking',
      thinkingLevel: 'off',
      thinkingSelection: { level: 'off', source: 'explicit' },
    },
  ];
}

function resumedBranch(agentId) {
  return [...initialBranch(), identity(agentId), messageEntry()];
}

function makeSession(t, options = {}) {
  const sandbox = makeSandbox(t);
  const log = [];
  const branch = options.branch ?? resumedBranch('sisyphus');
  const uiCtl = fakeUi(log, options);
  const registry = options.registry === undefined ? fakeRegistry() : options.registry;
  const ctx = {
    mode: options.mode ?? 'tui',
    hasUI: options.hasUI ?? true,
    cwd: sandbox.root,
    agentDir: sandbox.agentDir,
    model: { provider: 'runtime', id: 'default-x' },
    thinkingLevel: 'off',
    modelRegistry: registry,
    sessionManager: {
      getBranch: options.getBranch ? () => options.getBranch(branch) : () => branch,
      ...(options.getBranchStructure ? { getBranchStructure: () => options.getBranchStructure(branch) } : {}),
      getSessionId: () => options.sessionId ?? 'session-1',
    },
    ui: uiCtl.ui,
    isIdle: () => (typeof options.isIdle === 'function' ? options.isIdle() : true),
    loadedExtensionPaths: typeof options.loadedExtensionPaths === 'function'
      ? options.loadedExtensionPaths(sandbox)
      : (options.loadedExtensionPaths ?? []),
  };
  const calls = [];
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    sessionKind: 'interactive',
    on(event, handler, handlerOptions) {
      handlers.set(event, { handler, options: handlerOptions });
      return () => {};
    },
    registerCommand(name, command) { commands.set(name, command); },
    async setSessionModel(model) {
      log.push({ kind: 'model' });
      calls.push({ kind: 'model', provider: model.provider, modelId: model.id });
      if (typeof options.beforeModel === 'function') await options.beforeModel(model);
      const result = typeof options.modelResult === 'function'
        ? options.modelResult(model)
        : (options.modelResult ?? true);
      // A refused switch (false) leaves the live model where it was.
      if (options.holdModel !== true && result !== false) {
        ctx.model = { provider: model.provider, id: model.id };
      }
      return result;
    },
    setSessionThinkingLevel(level) {
      log.push({ kind: 'thinking' });
      calls.push({ kind: 'thinking', level });
      ctx.thinkingLevel = level;
      // The host records an extension call as an explicit pick (no trigger).
      branch.push({
        type: 'thinking_level_change',
        id: `thinking-${branch.length}`,
        thinkingLevel: level,
        thinkingSelection: { level, source: 'explicit' },
      });
    },
    appendEntry(type, data) {
      log.push({ kind: 'entry' });
      calls.push({ kind: 'entry', type, data });
      branch.push({ type: 'custom', customType: type, id: `entry-${branch.length}`, data });
    },
    getAllTools() {
      return [{ name: 'edit', parameters: { properties: { path: { type: 'string' } } } }];
    },
    sendUserMessage() {
      throw new Error('pi.sendUserMessage must never be used');
    },
  };

  const orchestration = createOrchestrator(pi, { EditorBase: FakeBase });
  const fire = (event, payload) => {
    const entry = handlers.get(event);
    assert.ok(entry, `${event} handler registered`);
    return entry.handler(payload, ctx);
  };
  const start = (reason = 'resume') => fire('session_start', { type: 'session_start', reason });

  return {
    sandbox, branch, ctx, pi, calls, handlers, commands, orchestration, fire, start, ui: uiCtl, log,
  };
}

function entryAgents(session) {
  return session.calls
    .filter(call => call.kind === 'entry')
    .map(call => call.data.agentId);
}

function planBody(slug, fields = '') {
  return `# ${slug}\n\n## TL;DR (For humans)\n목표 한 줄.\n${fields}\n\n## Todos\n- [ ] 1. 일\n`;
}

function writePlan(sandbox, slug, fields = '') {
  mkdirSync(join(sandbox.root, '.omo', 'plans'), { recursive: true });
  const body = planBody(slug, fields);
  writeFileSync(join(sandbox.root, '.omo', 'plans', `${slug}.md`), body, 'utf8');
  return body;
}

function planPath(sandbox, slug) {
  return join(sandbox.root, '.omo', 'plans', `${slug}.md`);
}

function writePinnedRoster(sandbox, agentId, pin) {
  const roster = setAgentPin(defaultRoster(), agentId, pin);
  mkdirSync(join(sandbox.agentDir, 'primary-agents'), { recursive: true });
  writeFileSync(join(sandbox.agentDir, 'primary-agents', 'roster.json'), JSON.stringify(roster), 'utf8');
  return roster;
}

function writeAgentMemory(sandbox, agentId, roster, model, thinking) {
  writeFileSync(join(sandbox.agentDir, 'primary-agents', 'memory', `${agentId}.json`), JSON.stringify({
    v: 1,
    agentId,
    model,
    thinking,
    rosterRev: roster.agents[agentId].rev,
    updatedAt: new Date().toISOString(),
  }), 'utf8');
}

function modelCalls(session) {
  return session.calls
    .filter(call => call.kind === 'model')
    .map(call => `${call.provider}/${call.modelId}`);
}

function thinkingCalls(session) {
  return session.calls.filter(call => call.kind === 'thinking').map(call => call.level);
}

async function readPlan(session, path, body, toolCallId = 'read-1', input = { path }) {
  await session.fire('tool_call', {
    type: 'tool_call', toolName: 'read', toolCallId, input,
  });
  return session.fire('tool_result', {
    type: 'tool_result',
    toolName: 'read',
    toolCallId,
    input,
    content: [{ type: 'text', text: body }],
    isError: false,
    details: undefined,
  });
}

function taskCall(session, toolCallId = 'task-1', toolName = 'task') {
  return session.fire('tool_call', {
    type: 'tool_call', toolName, toolCallId, input: { category: 'deep-low' },
  });
}

test('factory registers handlers and the agent command without an agent_end hook', () => {
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    on(event, handler, options) { handlers.set(event, { handler, options }); return () => {}; },
    registerCommand(name, command) { commands.set(name, command); },
  };
  assert.equal(extension(pi), undefined);
  for (const event of ['session_start', 'input', 'model_select', 'before_agent_start', 'tool_call', 'tool_result', 'session_shutdown']) {
    assert.equal(typeof handlers.get(event)?.handler, 'function', `${event} registered at factory time`);
  }
  assert.equal(handlers.has('agent_end'), false);
  assert.equal(handlers.get('before_agent_start').options.previewSafe, true);
  assert.equal(typeof commands.get('agent')?.handler, 'function');
});

test('switch order is model -> thinking -> entry -> label and ctx owns no switch method', async t => {
  const session = makeSession(t);
  await session.start('resume');
  assert.equal(session.ctx.setSessionModel, undefined);
  assert.equal(session.ctx.appendEntry, undefined);
  session.log.length = 0;

  const result = await session.orchestration.switchTo('prometheus');

  assert.equal(result.switched, true);
  assert.deepEqual(session.log.map(item => item.kind), ['model', 'thinking', 'entry', 'label']);
  assert.deepEqual(entryAgents(session), ['prometheus']);
  assert.equal(session.orchestration.current, 'prometheus');
});

test('the submit wrapper survives the host restoring it', async t => {
  const session = makeSession(t);
  await session.start('resume');
  const editor = session.ui.editor;
  assert.ok(editor, 'custom editor installed');

  const own = editor.onSubmit;
  editor.onSubmit = own;
  assert.equal(editor.onSubmit, own, 'restoring our wrapper must not grow a new one');

  await editor.onSubmit('hello');
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, 'hello');
});

test('a worker or rpc session stays inert', async t => {
  const session = makeSession(t, { mode: 'rpc' });
  await session.start('resume');
  const result = await session.orchestration.switchTo('hephaestus');
  assert.equal(result.reason, 'inactive');
  assert.deepEqual(entryAgents(session), []);
});

test('a resumed Atlas keeps its identity and leaves the host prompt untouched', async t => {
  const session = makeSession(t, { branch: resumedBranch('atlas') });
  await session.start('resume');

  assert.equal(session.orchestration.current, 'atlas');
  assert.deepEqual(entryAgents(session), []);
  assert.equal(await session.fire('before_agent_start', { systemPrompt: 'BASE' }), undefined);
  assert.ok(session.branch.some(entry => entry.data?.agentId === 'atlas'), 'old identity entry is preserved');
});

test('/agent: the picker and unknown names list all four roles and Atlas is selectable', async t => {
  const session = makeSession(t);
  await session.start('resume');
  const command = session.commands.get('agent');

  session.ui.setSelect(() => 'Prometheus');
  await command.handler('', session.ctx);
  assert.equal(session.orchestration.current, 'prometheus');
  assert.deepEqual(session.ui.calls.select.at(-1).names, ['Sisyphus', 'Hephaestus', 'Prometheus', 'Atlas']);

  await command.handler('atlas', session.ctx);
  assert.equal(session.orchestration.current, 'atlas');
  assert.equal(session.ui.calls.status.at(-1), 'Atlas');
  const direct = await session.orchestration.switchTo('atlas');
  assert.equal(direct.reason, 'same');

  const entriesBefore = entryAgents(session).length;
  await command.handler('nobody', session.ctx);
  assert.match(session.ui.calls.notify.at(-1).message, /알 수 없는 에이전트/);
  assert.match(session.ui.calls.notify.at(-1).message, /Sisyphus, Hephaestus, Prometheus, Atlas/);
  assert.equal(entryAgents(session).length, entriesBefore);
});

test('an occupied editor stays untouched while /agent atlas updates the label', async t => {
  const session = makeSession(t);
  const owner = () => {};
  session.ctx.ui.getEditorComponent = () => owner;
  await session.start();
  await session.commands.get('agent').handler('atlas', session.ctx);
  assert.equal(session.ui.calls.editorSet, 0);
  assert.equal(session.ui.calls.status.at(-1), 'Atlas');
  assert.deepEqual(entryAgents(session), ['atlas']);
});

test('an /ulw-execute with no selectable plan asks Native for a plan and does not switch or execute', async t => {
  const session = makeSession(t);
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.deepEqual(entryAgents(session), []);
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, PLAN_BOOTSTRAP_TEXT);
});

test('an explicit plan switches to its declared lead and forwards the slug once', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 저장 복구 검증');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  assert.equal(session.orchestration.current, 'hephaestus');
  assert.deepEqual(entryAgents(session), ['hephaestus']);
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/ulw-execute lead-hephaestus');
  assert.equal(session.ui.editor.getText(), '');
});

test('options and the original command form are preserved in the forwarded command', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-execute --light lead-hephaestus --make-pr');

  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/skill:ulw-execute --light lead-hephaestus --make-pr');
});

test('--ship switch is accepted before or after the slug, forwarded once, and rejected when duplicated', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-atlas', 'Execution lead: atlas\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-atlas --ship');
  assert.equal(session.orchestration.current, 'atlas');
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/ulw-execute lead-atlas --ship');

  await session.ui.editor.onSubmit('/skill:ulw-execute --ship lead-atlas');
  assert.equal(session.ui.calls.hostSubmit.length, 2);
  assert.equal(session.ui.calls.hostSubmit[1].text, '/skill:ulw-execute --ship lead-atlas');

  await session.ui.editor.onSubmit('/ulw-execute --ship lead-atlas --ship');
  assert.equal(session.ui.calls.hostSubmit.length, 2);
  assert.match(session.ui.calls.notify.at(-1).message, /중복 옵션: --ship/);
});

test('an explicit name that does not exist never falls through to another plan', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute missing-plan');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.match(session.ui.calls.notify.at(-1).message, /찾지 못했어요/);
  assert.equal(session.ui.editor.getText(), '/ulw-execute missing-plan');
});

test('multiple plans ask one selection question; cancel submits nothing', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-sisyphus', 'Execution lead: sisyphus\nExecution rationale: 이유');
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  session.ui.setSelect(() => 'lead-hephaestus');
  await session.ui.editor.onSubmit('/ulw-execute');
  assert.equal(session.ui.calls.select.at(-1).title, EXECUTE_PICKER_TITLE);
  assert.deepEqual(session.ui.calls.select.at(-1).names, ['lead-hephaestus', 'lead-sisyphus']);
  assert.equal(session.orchestration.current, 'hephaestus');
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '/ulw-execute lead-hephaestus');

  const before = session.ui.calls.hostSubmit.length;
  session.ui.setSelect(() => undefined);
  await session.ui.editor.onSubmit('/ulw-execute');
  assert.equal(session.ui.calls.hostSubmit.length, before);
  assert.match(session.ui.calls.notify.at(-1).message, /취소/);
});

test('an active Boulder plan for this session is selected without a question', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-sisyphus', 'Execution lead: sisyphus\nExecution rationale: 이유');
  mkdirSync(join(session.sandbox.root, '.omo'), { recursive: true });
  writeFileSync(join(session.sandbox.root, '.omo', 'boulder.json'), JSON.stringify({
    works: {
      'lead-sisyphus': {
        session_ids: ['senpi:session-1'],
        status: 'active',
        plan_name: 'lead-sisyphus',
      },
    },
  }), 'utf8');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.equal(session.ui.calls.select.length, 0);
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '/ulw-execute lead-sisyphus');
});

test('an invalid execution-lead declaration blocks the handoff', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-broken', 'Execution lead: hephaestus');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-broken');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.match(session.ui.calls.notify.at(-1).message, /무효/);
});

test('a role whose model is unavailable blocks the handoff', async t => {
  const session = makeSession(t, { registry: fakeRegistry(MODELS.filter(model => model.provider === 'sub')) });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.match(session.ui.calls.notify.at(-1).message, /사용할 수 없어/);
});

test('streaming keeps the execute text and does not submit', async t => {
  const session = makeSession(t, { isIdle: () => false });
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute later');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.equal(session.ui.editor.getText(), '/ulw-execute later');
  assert.equal(session.ui.calls.notify.at(-1).message, STREAMING_EXECUTE_NOTICE);
});

test('the router forward runs once when the host re-enters onSubmit after a role switch', async t => {
  const session = makeSession(t, { hostSubmitReenter: true });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  assert.equal(session.orchestration.current, 'hephaestus');
  assert.equal(session.ui.calls.hostSubmit.length, 1, 'the forward must reach the host exactly once');
  assert.equal(session.ui.calls.hostSubmit[0].text, '/ulw-execute lead-hephaestus');
  assert.equal(
    session.ui.calls.notify.some(({ message }) => message === SUBMIT_LOCKED_NOTICE),
    false,
    'the router forward must not trigger the user-submit lock notice',
  );
});

test('a concurrent execute submission is consumed while the first one is in flight', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const session = makeSession(t, { beforeModel: () => gate });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  const first = session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await Promise.resolve();
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  assert.equal(session.ui.calls.hostSubmit.length, 0, 'second submission must not reach the host');
  assert.equal(session.ui.calls.notify.at(-1).message, SUBMIT_LOCKED_NOTICE);

  release();
  await first;
  assert.equal(session.ui.calls.hostSubmit.length, 1);
});

test('a plan changed between the router read and the handoff is not executed', async t => {
  const session = makeSession(t, {
    beforeModel: () => {
      writeFileSync(planPath(session.sandbox, 'lead-hephaestus'),
        `${planBody('lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유')}\nchanged\n`, 'utf8');
    },
  });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.match(session.ui.calls.notify.at(-1).message, /바뀌어/);
});

test('a read-required block is recoverable after a matching read in the same request', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /읽어야/);

  // The missing read did not latch the handoff: the retry after the read runs.
  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), body);
  assert.equal(await taskCall(session, 'task-2'), undefined);
});

test('a matching full read allows the first task and workflow delegation', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), body);
  assert.equal(await taskCall(session, 'task-1'), undefined);
  assert.equal(await taskCall(session, 'task-2', 'workflow'), undefined);
});

test('the handoff record is discarded after the first delegation succeeds', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  writePlan(session.sandbox, 'other-plan', '');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: false,
  });

  await readPlan(session, planPath(session.sandbox, 'other-plan'), 'anything', 'read-other');
  assert.equal(await taskCall(session, 'task-2'), undefined);
});

test('a phased plan waits for each member and rejects later member drift', async t => {
  const session = makeSession(t);
  const file = planPath(session.sandbox, 'bundle');
  writePlan(session.sandbox, 'bundle', 'Execution lead: hephaestus\nExecution rationale: fixture');
  const prefix = readFileSync(file, 'utf8').split('## Todos')[0];
  writeFileSync(file, `${prefix}\n## Todos\n\n- [ ] 1. First\n  ${'a'.repeat(24000)}\n\n- [ ] 2. Second\n  ${'b'.repeat(24000)}\n`);
  const splitter = process.env.PIOMO_PLAN_SIZE_GUARD;
  if (splitter) {
    execFileSync(process.execPath, [splitter, file, '--split']);
  } else {
    const root = prefix + '\n';
    const names = ['bundle-phase1.md', 'bundle-phase2.md'];
    const bodies = ['## Todos\n\n- [ ] 1. First\n', '- [ ] 2. Second\n'];
    const files = names.map((name, i) => {
      const other = names[1 - i];
      const bytes = Buffer.from(`<!-- plan-bundle: bundle phase ${i + 1} of 2 -->\n# Phase\n> Files: [bundle.md](bundle.md) | [${other}](${other})\n<!-- /plan-bundle -->\n\n${bodies[i]}`);
      writeFileSync(planPath(session.sandbox, name.slice(0, -3)), bytes);
      return { path: name, bytes: bytes.length, sha256: sha256Bytes(bytes) };
    });
    writeFileSync(file, `${root}\n<!-- plan-phases:begin -->\n- [Phase 1 of 2](${names[0]})\n- [Phase 2 of 2](${names[1]})\n<!-- plan-phases:end -->\n`);
    writeFileSync(file.replace(/\.md$/, '-phases.json'), JSON.stringify({ version: 1, root: 'bundle.md',
      files, sourceSha256: sha256Bytes(Buffer.from(root + bodies.join(''))) }));
  }
  await session.start('resume');
  const index = readFileSync(file, 'utf8');
  writeFileSync(file, index.replace(/\r?\n/g, '\r\n'));
  await session.ui.editor.onSubmit('/ulw-execute bund');
  assert.equal(session.ui.calls.hostSubmit.length, 0, 'an unresealed Windows editor save cannot execute the index alone');
  writeFileSync(file, index);
  await session.ui.editor.onSubmit('/ulw-execute bund');
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '/ulw-execute bundle');
  await readPlan(session, file, readFileSync(file, 'utf8'), 'index');
  const first = planPath(session.sandbox, 'bundle-phase1');
  const second = planPath(session.sandbox, 'bundle-phase2');
  await readPlan(session, first, readFileSync(first, 'utf8'), 'p1');
  assert.match((await taskCall(session, 'before-last')).reason, /\(read-required\)$/);
  await readPlan(session, second, readFileSync(second, 'utf8'), 'p2');
  assert.equal(await taskCall(session, 'all-read'), undefined);
  writeFileSync(second, `${readFileSync(second, 'utf8')}\nchanged\n`);
  assert.match((await taskCall(session, 'after-change')).reason, /\(plan-changed\)$/);
});

test('a failed delegation keeps the check active for the retry', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: true,
  });

  writeFileSync(path, `${body}\nchanged\n`, 'utf8');
  const blocked = await taskCall(session, 'task-2');
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /바뀌었어요/);
});

test('a truncated read does not cover the lines it did not return', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  const lines = body.split('\n');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await session.fire('tool_call', {
    type: 'tool_call', toolName: 'read', toolCallId: 'read-1', input: { path, offset: 1, limit: lines.length },
  });
  await session.fire('tool_result', {
    type: 'tool_result',
    toolName: 'read',
    toolCallId: 'read-1',
    input: { path },
    content: [{ type: 'text', text: lines.slice(0, 2).join('\n') }],
    isError: false,
    details: { truncation: { truncated: true, truncatedBy: 'lines', outputLines: 2, totalLines: lines.length, content: '', totalBytes: 0 } },
  });

  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /읽어야/);
});

test('a second delegation after admission re-checks the plan bytes', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);

  assert.equal(await taskCall(session, 'task-1'), undefined);
  writeFileSync(path, `${body}\nchanged\n`, 'utf8');
  const blocked = await taskCall(session, 'task-2');
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /바뀌었어요/);
});

test('a relative plan read is resolved against the session cwd', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, '.omo/plans/lead-hephaestus.md', body);
  assert.equal(await taskCall(session), undefined);
});

test('an option value before the plan name is not parsed as the plan name', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute --worktree C:/tmp/wt lead-hephaestus --light');

  assert.equal(session.orchestration.current, 'hephaestus');
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '/ulw-execute --worktree C:/tmp/wt lead-hephaestus --light');
});

test('a unique partial plan stem is accepted and an ambiguous one is refused', async t => {
  const partial = makeSession(t);
  writePlan(partial.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  writePlan(partial.sandbox, 'lead-sisyphus', 'Execution lead: sisyphus\nExecution rationale: 이유');
  await partial.start('resume');
  await partial.ui.editor.onSubmit('/ulw-execute lead-heph');
  assert.equal(partial.orchestration.current, 'hephaestus');
  assert.equal(partial.ui.calls.hostSubmit.at(-1).text, '/ulw-execute lead-hephaestus');

  const ambiguous = makeSession(t);
  writePlan(ambiguous.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  writePlan(ambiguous.sandbox, 'lead-sisyphus', 'Execution lead: sisyphus\nExecution rationale: 이유');
  await ambiguous.start('resume');
  await ambiguous.ui.editor.onSubmit('/ulw-execute lead-');
  assert.equal(ambiguous.ui.calls.hostSubmit.length, 0);
  assert.match(ambiguous.ui.calls.notify.at(-1).message, /여러 계획/);
});

test('a late failure cannot revive an invalidated handoff', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  writePlan(session.sandbox, 'other-plan', '');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);

  await readPlan(session, planPath(session.sandbox, 'other-plan'), 'anything', 'read-other');
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: true,
  });
  const blocked = await taskCall(session, 'task-2');
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /다른 계획/);
});

test('a new explicit execution replaces a failed handoff record', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);

  await session.ui.editor.onSubmit('/ulw-execute missing-plan');
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(await taskCall(session, 'task-2'), undefined);
});

for (const separator of [' ', '=']) {
  test(`execute --agent${separator}atlas overrides the plan and forwards quoted flags once`, async t => {
    const session = makeSession(t, { hostSubmitReenter: true });
    const body = writePlan(session.sandbox, 'sample', 'Execution lead: hephaestus\nExecution rationale: test');
    const hash = sha256Bytes(body).toUpperCase();
    const flags = `--agent${separator}atlas --expected-plan-sha256${separator}${hash} --brief${separator}"C:/my brief.md"`;
    await session.start();
    await session.ui.editor.onSubmit(`/ulw-execute sam ${flags}`);
    assert.deepEqual(entryAgents(session), ['atlas']);
    assert.deepEqual(session.ui.calls.hostSubmit.map(call => call.text), [`/ulw-execute sample ${flags}`]);
    assert.match((await taskCall(session)).reason, /read-required/);
    await readPlan(session, planPath(session.sandbox, 'sample'), body);
    assert.equal(await taskCall(session, 'after'), undefined);
  });
}

for (const [scenario, args, reason] of [
  ['invalid role', 'sample --agent prometheus', /--agent/],
  ['zero plans', '--agent prometheus', /--agent/],
  ['45001 bytes', 'sample', /읽지 못했어요/],
  ['hash mismatch', `sample --expected-plan-sha256 ${'a'.repeat(64)}`, /--expected-plan-sha256/],
  ['final drift', 'sample --expected-plan-sha256', /바뀌어/],
  ['unknown', 'sample --unknown', /--unknown/],
  ['duplicate', 'sample --agent atlas --agent=sisyphus', /--agent/],
  ['missing value', 'sample --brief --light', /--brief/],
  ['empty value', 'sample --brief=""', /--brief/],
  ['bad hash', 'sample --expected-plan-sha256=abc', /--expected-plan-sha256/],
  ['unclosed quote', 'sample --brief "unfinished', /따옴표/],
]) {
  test(`execute rejection preserves verified handoff: ${scenario}`, async t => {
    const session = makeSession(t, {
      beforeModel(model) {
        if (scenario === 'final drift' && model.provider === 'sub') writePlan(session.sandbox, 'sample', 'changed');
      },
    });
    const active = writePlan(session.sandbox, 'active', 'Execution lead: hephaestus\nExecution rationale: test');
    const path = planPath(session.sandbox, 'active');
    await session.start();
    await session.ui.editor.onSubmit('/ulw-execute active');
    await readPlan(session, path, active);
    const before = session.orchestration.snapshot();
    const sample = writePlan(session.sandbox, 'sample');
    if (scenario === 'zero plans') session.ctx.cwd = session.sandbox.agentDir;
    if (scenario === '45001 bytes') writeFileSync(planPath(session.sandbox, 'sample'), 'a'.repeat(45001));
    const command = `/ulw-execute ${args}${scenario === 'final drift' ? ` ${sha256Bytes(sample)}` : ''}`;

    await session.ui.editor.onSubmit(command);

    const warning = session.ui.calls.notify.at(-1);
    assert.equal(warning?.type, 'warning');
    assert.match(warning.message, reason);
    assert.deepEqual(session.ui.calls.hostSubmit.map(call => call.text), ['/ulw-execute active']);
    assert.deepEqual(session.orchestration.snapshot(), before);
    assert.deepEqual(entryAgents(session), ['hephaestus']);
    assert.equal(await taskCall(session), undefined);
    writeFileSync(path, `${active}changed`);
    assert.match((await taskCall(session, 'drift')).reason, /plan-changed/);
    t.diagnostic(`${command}: ${warning.message}; role=${before.agentId}; forwards=0; verified delegation allowed, drift blocked`);
  });
}

test('a quoted option value with spaces is preserved', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute --worktree "C:/tmp/a b" lead-hephaestus --light');

  assert.equal(session.orchestration.current, 'hephaestus');
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '/ulw-execute --worktree "C:/tmp/a b" lead-hephaestus --light');
});

test('a failed re-read keeps the verified coverage for a later delegation', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);

  await session.fire('tool_call', {
    type: 'tool_call', toolName: 'read', toolCallId: 'read-2', input: { path },
  });
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'read', toolCallId: 'read-2', input: { path }, content: [], isError: true,
  });
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: true,
  });

  assert.equal(await taskCall(session, 'task-2'), undefined);
});

test('an apostrophe in a Windows path is not treated as a quote', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'probe', 'Execution lead: sisyphus\nExecution rationale: 이유');
  await session.start('resume');

  await session.ui.editor.onSubmit("/ulw-execute probe --worktree C:/O'Neil --light");

  assert.equal(session.ui.calls.hostSubmit.at(-1).text, "/ulw-execute probe --worktree C:/O'Neil --light");
});

test('a read whose body differs from the stored plan blocks the delegation', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), 'different bytes');
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /달라요/);
});

test('reading another plan invalidates the handoff evidence', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  writePlan(session.sandbox, 'other-plan', '');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, planPath(session.sandbox, 'other-plan'), 'anything', 'read-other');
  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), body, 'read-main');
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /다른 계획/);
});

test('paged reads verify the plan only after every line is covered', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  const lines = body.split('\n');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await readPlan(session, path, lines.slice(0, 3).join('\n'), 'read-a', { path, offset: 1, limit: 3 });
  await readPlan(session, path, lines.slice(3).join('\n'), 'read-b', { path, offset: 4 });

  assert.equal(await taskCall(session, 'task-1'), undefined);
});

test('a read still in flight blocks a delegation in the same response batch', async t => {
  const session = makeSession(t);
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');

  await session.fire('tool_call', {
    type: 'tool_call', toolName: 'read', toolCallId: 'read-1',
    input: { path: planPath(session.sandbox, 'lead-hephaestus') },
  });
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /\(read-in-flight\)$/);

  // The in-flight block is recoverable once the matching read returns.
  const body = readFileSync(planPath(session.sandbox, 'lead-hephaestus'), 'utf8');
  await session.fire('tool_result', {
    type: 'tool_result',
    toolName: 'read',
    toolCallId: 'read-1',
    input: { path: planPath(session.sandbox, 'lead-hephaestus') },
    content: [{ type: 'text', text: body }],
    isError: false,
  });
  assert.equal(await taskCall(session, 'task-2'), undefined);
});

test('a role change after the read blocks the delegation', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), body);

  await session.orchestration.switchTo('sisyphus');
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /역할/);
});

test('a plan changed after the read blocks the delegation', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, planPath(session.sandbox, 'lead-hephaestus'), body);

  writeFileSync(planPath(session.sandbox, 'lead-hephaestus'), `${body}\nchanged\n`, 'utf8');
  const blocked = await taskCall(session);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /바뀌었어요/);
});

test('a second read of one covered line does not re-block the next task', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  const lines = body.split('\n');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);

  await readPlan(session, path, lines[1], 'read-2', { path, offset: 2, limit: 1 });
  assert.equal(await taskCall(session, 'task-1'), undefined);
});

test('a new execution on the same unchanged plan needs no second read', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: false,
  });

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  assert.equal(await taskCall(session, 'task-2'), undefined);
});

test('a re-entry after the plan changed on disk requires a new read', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);

  writeFileSync(path, `${body}\nchanged\n`, 'utf8');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  const blocked = await taskCall(session, 'task-2');
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /읽어야/);
});

test('a receipt-seeded re-entry still blocks when the plan changes before the first task', async t => {
  const session = makeSession(t);
  const body = writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  const path = planPath(session.sandbox, 'lead-hephaestus');
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  await readPlan(session, path, body);
  assert.equal(await taskCall(session, 'task-1'), undefined);
  await session.fire('tool_result', {
    type: 'tool_result', toolName: 'task', toolCallId: 'task-1', input: {}, content: [], isError: false,
  });

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  writeFileSync(path, `${body}\nchanged\n`, 'utf8');
  const blocked = await taskCall(session, 'task-2');
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /바뀌었어요/);
});

test('Prometheus keeps no prompt overlay and a plain submit passes untouched', async t => {
  const session = makeSession(t);
  await session.start('resume');
  await session.commands.get('agent').handler('Prometheus', session.ctx);
  assert.equal(session.orchestration.current, 'prometheus');

  const prompt = await session.fire('before_agent_start', {
    type: 'before_agent_start', systemPrompt: 'BASE', preview: false,
  });
  assert.equal(prompt, undefined, 'no Prometheus prompt overlay');

  await session.ui.editor.onSubmit('계획 잡아줘');
  assert.equal(session.ui.calls.hostSubmit.at(-1).text, '계획 잡아줘');
});

test('a Native plan request switches to Prometheus, applies the pin once and forwards the text once', async t => {
  const session = makeSession(t, { registry: fakeRegistry(PLAN_MODELS) });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

  assert.equal(session.orchestration.current, 'prometheus');
  assert.deepEqual(entryAgents(session), ['prometheus']);
  assert.deepEqual(modelCalls(session), ['sub/plan-pin']);
  assert.deepEqual(thinkingCalls(session), ['high']);
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/skill:ulw-plan 새 계획');
});

test('an already-Prometheus session re-applies the pin and forwards the original text once', async t => {
  const session = makeSession(t, {
    branch: resumedBranch('prometheus'),
    registry: fakeRegistry(PLAN_MODELS),
  });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 계획 잡아줘');

  assert.equal(session.orchestration.current, 'prometheus');
  assert.deepEqual(entryAgents(session), [], 'a same-role plan request adds no identity entry');
  assert.deepEqual(modelCalls(session), ['sub/plan-pin']);
  assert.deepEqual(thinkingCalls(session), ['high']);
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/skill:ulw-plan 계획 잡아줘');
});

test('a plan request without a preset is never forwarded to a substitute model', async t => {
  const session = makeSession(t, { registry: fakeRegistry(MODELS) });
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.deepEqual(entryAgents(session), []);
  assert.deepEqual(modelCalls(session), []);
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.equal(session.ui.editor.getText(), '/skill:ulw-plan 새 계획');
  assert.match(session.ui.calls.notify.at(-1).message, /넘기지 않았어요/);
});

test('a plan request whose preset model is not registered is not forwarded', async t => {
  const session = makeSession(t, { registry: fakeRegistry(MODELS) });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.deepEqual(entryAgents(session), []);
  assert.deepEqual(modelCalls(session), []);
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.equal(session.ui.editor.getText(), '/skill:ulw-plan 새 계획');
  assert.match(session.ui.calls.notify.at(-1).message, /넘기지 않았어요/);
});

test('a refused model change keeps the old role and restores the plan text', async t => {
  const session = makeSession(t, {
    registry: fakeRegistry(PLAN_MODELS),
    modelResult: false,
  });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

  assert.equal(session.orchestration.current, 'sisyphus');
  assert.deepEqual(entryAgents(session), [], 'a failed model change never records the target identity');
  assert.deepEqual(modelCalls(session), ['sub/plan-pin'], 'the pin was attempted exactly once');
  assert.equal(session.ctx.model.provider, 'runtime', 'the live model did not move');
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.equal(session.ui.editor.getText(), '/skill:ulw-plan 새 계획');
  assert.match(session.ui.calls.notify.at(-1).message, /넘기지 않았어요/);
});

test('a held model change blocks the plan forward and restores the text', async t => {
  const session = makeSession(t, {
    registry: fakeRegistry(PLAN_MODELS),
    holdModel: true,
  });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

  assert.equal(session.orchestration.current, 'prometheus');
  assert.deepEqual(modelCalls(session), ['sub/plan-pin']);
  assert.equal(session.ui.calls.hostSubmit.length, 0);
  assert.equal(session.ui.editor.getText(), '/skill:ulw-plan 새 계획');
  assert.match(session.ui.calls.notify.at(-1).message, /넘기지 않았어요/);
});

test('pin-only resolution ignores memory and reports the pin origin', async t => {
  const session = makeSession(t, {
    registry: fakeRegistry([...PLAN_MODELS, { provider: 'sub', id: 'memory-model' }]),
  });
  const roster = writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  writeAgentMemory(session.sandbox, 'prometheus', roster, { provider: 'sub', modelId: 'memory-model' }, 'low');
  await session.start('resume');

  const result = await session.orchestration.switchTo('prometheus', { source: 'submit', pinOnly: true });

  assert.equal(result.switched, true);
  assert.equal(result.resolved.origin, 'pin');
  assert.equal(result.resolved.modelId, 'plan-pin');
  assert.deepEqual(modelCalls(session), ['sub/plan-pin']);
  assert.deepEqual(thinkingCalls(session), ['high']);
});

test('a plan request survives a re-entering host with one pin application and one forward', async t => {
  const session = makeSession(t, {
    registry: fakeRegistry(PLAN_MODELS),
    hostSubmitReenter: true,
  });
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/skill:ulw-plan 재진입');

  assert.deepEqual(modelCalls(session), ['sub/plan-pin']);
  assert.deepEqual(thinkingCalls(session), ['high']);
  assert.equal(session.ui.calls.hostSubmit.length, 1);
  assert.equal(session.ui.calls.hostSubmit[0].text, '/skill:ulw-plan 재진입');
  assert.equal(
    session.ui.calls.notify.some(({ message }) => message === SUBMIT_LOCKED_NOTICE),
    false,
  );
});

test('a new plan request clears the previous execution handoff gate', async t => {
  const session = makeSession(t, { registry: fakeRegistry(PLAN_MODELS) });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');

  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  assert.equal(session.orchestration.current, 'hephaestus');
  assert.equal((await taskCall(session)).block, true);

  await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');
  assert.equal(session.orchestration.current, 'prometheus');
  assert.equal(await taskCall(session, 'task-2'), undefined);
  assert.equal(await taskCall(session, 'workflow-1', 'workflow'), undefined);
});

test('an in-flight plan pin keeps the execution handoff gate closed', async t => {
  let releasePin;
  const pinGate = new Promise(resolve => { releasePin = resolve; });
  let pinEntered;
  const pinStarted = new Promise(resolve => { pinEntered = resolve; });
  const session = makeSession(t, {
    registry: fakeRegistry(PLAN_MODELS),
    beforeModel: async (model) => {
      if (model.id !== 'plan-pin') return;
      pinEntered();
      await pinGate;
    },
  });
  writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
  writePinnedRoster(session.sandbox, 'prometheus', PLAN_PIN);
  await session.start('resume');
  await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
  assert.equal((await taskCall(session, 'task-before')).block, true);

  const submitting = session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');
  let guard;
  try {
    await Promise.race([
      pinStarted,
      new Promise((_, reject) => {
        guard = setTimeout(() => reject(new Error('pin application never started')), 5000);
        guard.unref?.();
      }),
    ]);
    assert.equal((await taskCall(session, 'task-hold')).block, true, 'the handoff must gate while the pin applies');
    assert.equal(
      session.ui.calls.hostSubmit.filter(({ text }) => text.startsWith('/skill:ulw-plan')).length,
      0,
      'nothing may forward before the verification boundary',
    );
  } finally {
    clearTimeout(guard);
    releasePin();
  }
  await submitting;

  const forwarded = session.ui.calls.hostSubmit.filter(({ text }) => text.startsWith('/skill:ulw-plan'));
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].text, '/skill:ulw-plan 새 계획');
  assert.equal(await taskCall(session, 'task-after'), undefined);
  assert.equal(await taskCall(session, 'workflow-after', 'workflow'), undefined);
});

test('a failed or absent plan pin keeps the execution handoff gate closed', async t => {
  const cases = [
    ['absent', { registry: fakeRegistry(MODELS) }],
    ['refused', {
      registry: fakeRegistry(PLAN_MODELS),
      pin: PLAN_PIN,
      modelResult: model => model.id !== 'plan-pin',
    }],
  ];
  for (const [label, options] of cases) {
    const session = makeSession(t, { registry: options.registry, modelResult: options.modelResult });
    writePlan(session.sandbox, 'lead-hephaestus', 'Execution lead: hephaestus\nExecution rationale: 이유');
    if (options.pin) writePinnedRoster(session.sandbox, 'prometheus', options.pin);
    await session.start('resume');
    await session.ui.editor.onSubmit('/ulw-execute lead-hephaestus');
    assert.equal((await taskCall(session, `${label}-before`)).block, true, `${label}: the handoff gates before`);

    await session.ui.editor.onSubmit('/skill:ulw-plan 새 계획');

    assert.equal(session.orchestration.current, 'hephaestus', `${label}: the role never moves`);
    assert.equal(
      session.ui.calls.hostSubmit.filter(({ text }) => text.startsWith('/skill:ulw-plan')).length,
      0,
      `${label}: nothing forwards`,
    );
    assert.equal(session.ui.editor.getText(), '/skill:ulw-plan 새 계획', `${label}: the text is restored`);
    assert.equal((await taskCall(session, `${label}-task`)).block, true, `${label}: task stays gated`);
    assert.equal((await taskCall(session, `${label}-workflow`, 'workflow')).block, true, `${label}: workflow stays gated`);
  }
});

test('Hephaestus still receives its overlay and previews stay pure', async t => {
  const session = makeSession(t, { branch: resumedBranch('hephaestus') });
  await session.start('resume');

  const result = await session.fire('before_agent_start', {
    type: 'before_agent_start', systemPrompt: 'BASE', preview: false,
  });
  assert.match(result.systemPrompt, /^BASE/);
  assert.match(result.systemPrompt, /piomo-primary-agent:begin id=hephaestus/);
});

test('the adapter-missing notice appears once after an interactive execute', async t => {
  const session = makeSession(t, {
    loadedExtensionPaths: sandbox => {
      const file = join(sandbox.root, 'tools', 'omo-task.js');
      mkdirSync(join(sandbox.root, 'tools'), { recursive: true });
      writeFileSync(file, 'export default function () {}\n', 'utf8');
      return [file];
    },
  });
  await session.start('resume');
  await session.fire('input', { type: 'input', text: '/ulw-execute go', source: 'interactive' });
  assert.equal(session.ui.calls.notify.filter(item => item.message === ADAPTER_MISSING_NOTICE).length, 1);
  await session.fire('input', { type: 'input', text: '/ulw-execute again', source: 'interactive' });
  assert.equal(session.ui.calls.notify.filter(item => item.message === ADAPTER_MISSING_NOTICE).length, 1);
  const log = join(session.sandbox.agentDir, 'logs', 'primary-agent-adapter.jsonl');
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
    adapterPath: join(session.sandbox.root, 'tools', 'omo-task.js'),
    generation: null,
    missingHook: 'ulw-plan-review-unlock',
  });
});

test('the gate mirror records interactive execute only and forgets on shutdown', () => {
  assert.equal(isUlwExecute('/skill:ulw-execute x'), true);
  assert.equal(isUlwExecute('/ulw-execute'), true);
  assert.equal(isUlwExecute('/ulw-execut'), false);
  assert.equal(isUlwExecuteSkillPath('C:\\pkg\\skills\\ulw-execute\\SKILL.md'), true);
  assert.equal(isUlwExecuteSkillPath('C:/pkg/skills/ulw-execute/SKILL.md.bak'), false);

  const mirror = createGateMirror();
  mirror.observeInput('s', '/ulw-execute x', 'extension');
  assert.equal(mirror.hasUlwExecute('s'), false);
  mirror.observeInput('s', '/ulw-execute x', 'interactive');
  assert.equal(mirror.hasUlwExecute('s'), true);
  assert.deepEqual(mirror.snapshot('s'), { execute: 1 });
  mirror.forget('s');
  assert.deepEqual(mirror.snapshot('s'), { execute: 0 });
});

test('async getBranch Promise preserves Hephaestus across reload and resume and applies its overlay', async t => {
  for (const reason of ['reload', 'resume']) {
    const session = makeSession(t, {
      branch: resumedBranch('hephaestus'),
      getBranch: async branch => {
        await Promise.resolve();
        return branch;
      },
    });
    await session.start(reason);

    assert.equal(session.orchestration.current, 'hephaestus', `${reason} must keep hephaestus`);
    assert.equal(session.ui.calls.status.at(-1), 'Hephaestus');
    assert.equal(session.ui.calls.title.at(-1), 'PiOMO · Hephaestus');

    const preview = session.fire('before_agent_start', {
      type: 'before_agent_start', systemPrompt: 'BASE', preview: true,
    });
    assert.equal(typeof preview?.then, 'undefined', 'preview before_agent_start must remain synchronous');
    assert.match(preview.systemPrompt, /piomo-primary-agent:begin id=hephaestus/);

    const prompt = await session.fire('before_agent_start', {
      type: 'before_agent_start', systemPrompt: 'BASE', preview: false,
    });
    assert.match(prompt.systemPrompt, /^BASE/);
    assert.match(prompt.systemPrompt, /piomo-primary-agent:begin id=hephaestus/);
  }
});

test('async getBranch supports completePending, doSwitch own thinking exclusion, and serialized reconcileMemoryNow', async t => {
  let resolveGate;
  let branchCalls = 0;
  const session = makeSession(t, {
    branch: resumedBranch('sisyphus'),
    holdModel: true,
    getBranch: async branch => {
      branchCalls += 1;
      if (resolveGate) await resolveGate;
      else await Promise.resolve();
      return branch;
    },
  });
  await session.start('resume');

  const switched = await session.orchestration.switchTo('hephaestus');
  assert.equal(switched.switched, true);
  assert.equal(switched.pending, true);
  assert.equal(session.orchestration.snapshot().pending, true);

  // Commit the held model switch and verify completePending() resolves it under async getBranch().
  session.ctx.model = { provider: 'gpt', id: 'gpt-lane-geeky' };
  session.branch.push({
    type: 'model_change', id: 'held-commit', source: 'extension', provider: 'gpt', modelId: 'gpt-lane-geeky',
  });
  await session.fire('input', { type: 'input', text: 'after-held', source: 'interactive' });
  assert.equal(session.orchestration.snapshot().pending, false);

  // Simulate an owner model pick while an async reconciliation is delayed so overlapping
  // input + before_agent_start serialize cleanly without losing rosterRev or duplicating writes.
  let releaseBranch;
  resolveGate = new Promise(r => { releaseBranch = r; });
  const pSelect = session.fire('model_select', { source: 'command' });
  session.branch.push({
    type: 'model_change', id: 'owner-gpt-heavy', source: 'command', provider: 'gpt', modelId: 'gpt-lane-heavy',
  });

  const pInput = session.fire('input', { type: 'input', text: 'reconcile-1', source: 'interactive' });
  const pBefore = session.fire('before_agent_start', {
    type: 'before_agent_start', systemPrompt: 'BASE', preview: false,
  });

  resolveGate = null;
  releaseBranch();
  await pSelect;
  await pInput;
  const prompt = await pBefore;

  assert.match(prompt.systemPrompt, /piomo-primary-agent:begin id=hephaestus/);
  const memoryFile = join(session.sandbox.agentDir, 'primary-agents', 'memory', 'hephaestus.json');
  const saved = JSON.parse(readFileSync(memoryFile, 'utf8'));
  assert.equal(saved.model.provider, 'gpt');
  assert.equal(saved.model.modelId, 'gpt-lane-heavy');
  assert.equal(saved.rosterRev, 0);
  // Switching to hephaestus must not have recorded sisyphus memory for switch-owned entries.
  let sisyphusExists = true;
  try {
    readFileSync(join(session.sandbox.agentDir, 'primary-agents', 'memory', 'sisyphus.json'), 'utf8');
  } catch {
    sisyphusExists = false;
  }
  assert.equal(sisyphusExists, false);
  assert.ok(branchCalls >= 3);
});

test('async getBranch flushes pending thinking memory during session_shutdown before deactivation', async t => {
  let pendingResolve;
  const session = makeSession(t, {
    branch: resumedBranch('hephaestus'),
    getBranch: async branch => {
      if (pendingResolve) {
        const p = pendingResolve;
        pendingResolve = null;
        await p;
      } else {
        await Promise.resolve();
      }
      return branch;
    },
    getBranchStructure: branch => branch.map(entry => ({ id: entry.id, type: entry.type })),
  });
  await session.start('reload');

  // Seed initial hephaestus memory with a model via owner selection + input.
  await session.fire('model_select', { source: 'command' });
  session.branch.push({
    type: 'model_change', id: 'm1', source: 'command', provider: 'gpt', modelId: 'gpt-lane-geeky',
  });
  await session.fire('input', { type: 'input', text: 'seed', source: 'interactive' });

  // Simulate Shift+Tab thinking change followed immediately by session_shutdown
  // while getBranch() resolves asynchronously after a microtask barrier.
  let releaseShutdown;
  pendingResolve = new Promise(r => { releaseShutdown = r; });
  session.branch.push({
    type: 'thinking_level_change',
    id: 'think-owner-1',
    thinkingLevel: 'high',
    thinkingSelection: { level: 'high', source: 'explicit' },
  });
  const shutdownPromise = session.fire('session_shutdown');
  assert.equal(session.orchestration.active, true, 'must remain active until async flush completes');
  releaseShutdown();
  await shutdownPromise;

  assert.equal(session.orchestration.active, false);
  const memoryFile = join(session.sandbox.agentDir, 'primary-agents', 'memory', 'hephaestus.json');
  const saved = JSON.parse(readFileSync(memoryFile, 'utf8'));
  assert.equal(saved.thinking, 'high');
});
