import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { buildClaudeArgs } from '../src/executors/claude.js';
import { RESULT_BEGIN, RESULT_END } from '../src/executors/dsh.js';
import {
  MODEL_SOURCE, resolveAgentModel, resolveTaskModel
} from '../src/models.js';
import { makeConfig, tempDir } from './helpers.js';

// Phase 2.6 (Q14=B): per-agent model is engine configuration. It is passed
// explicitly at launch (Claude: --model; dsh: a per-task --patch overlay) and
// recorded on both the Task and its Run, so task_status is auditable instead
// of guessing from a CLI-wide default.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function schedulerConfig(dir, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 2,
    dshParallel: 1,
    heartbeatMs: 60_000,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    ...overrides
  });
}

function fakeExecutor({ images = ['node'] } = {}) {
  const contexts = {};
  return {
    contexts,
    executor: {
      start(task, ctx) {
        contexts[task.id] = ctx;
        return { pid: null, images, cancel: async () => ({ ok: true, method: 'no-pid' }) };
      }
    }
  };
}

function stopTimers(scheduler) {
  for (const entry of scheduler.running.values()) {
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
  }
}

test('2.6 model resolution: engine config supplies provider, model and source', () => {
  const config = {
    claudeEnv: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_MODEL: 'claude-from-settings' },
    claudeModel: 'claude-engine-model',
    dshProvider: 'bailian',
    dshModel: 'qwen3.8-27b'
  };
  assert.deepEqual(resolveAgentModel(config, 'claude'), {
    provider: 'gateway',
    model: 'claude-engine-model',
    source: MODEL_SOURCE.ENGINE
  });
  assert.deepEqual(resolveAgentModel(config, 'dsh'), {
    provider: 'bailian',
    model: 'qwen3.8-27b',
    source: MODEL_SOURCE.ENGINE
  });
  assert.deepEqual(resolveTaskModel(config, 'dsh', 'task-model'), {
    provider: 'bailian',
    model: 'task-model',
    source: MODEL_SOURCE.TASK
  });
});

test('2.6 model resolution: no configured model stays explicitly cli-default', () => {
  const info = resolveAgentModel({ claudeEnv: {} }, 'claude');
  assert.equal(info.model, null);
  assert.equal(info.source, MODEL_SOURCE.CLI_DEFAULT);
});

test('2.6 config reads engine overrides and falls back to the dsh profile', () => {
  const dir = tempDir('p26-config-');
  try {
    const settings = join(dir, 'claude-settings.json');
    writeFileSync(settings, '{"env":{}}', 'utf8');
    const dshHome = join(dir, 'dsh');
    mkdirSync(join(dshHome, 'profiles', 'headless'), { recursive: true });
    writeFileSync(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'), [
      '- id: agent-default-model',
      '  config:',
      '    provider: profile-provider',
      '    model: profile-model'
    ].join('\n'), 'utf8');
    const script = "import { config } from './src/config.js';"
      + "process.stdout.write('RESULT:' + JSON.stringify(config.agentModels) + '\\n');";
    const env = {
      ...process.env,
      MCP_BEARER_TOKEN: 'test-master-token-0123456789abcdef0123456789',
      MCP_HUMAN_TOKEN: 'test-human-token-0123456789abcdef0123456789',
      MCP_MUSE_TOKEN: 'test-muse-token-0123456789abcdef0123456789',
      WORKBENCH_CLAUDE_SETTINGS: settings,
      DSH_HOME: dshHome,
      WORKBENCH_CLAUDE_MODEL: 'claude-env-model',
      WORKBENCH_DSH_MODEL: '',
      WORKBENCH_DSH_PROVIDER: ''
    };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true
    });
    assert.equal(result.status, 0, result.stderr);
    const line = String(result.stdout).split(/\r?\n/).find((row) => row.startsWith('RESULT:'));
    assert.ok(line, `no RESULT line in: ${result.stdout}`);
    const models = JSON.parse(line.slice('RESULT:'.length));
    assert.deepEqual(models.claude, {
      provider: 'anthropic', model: 'claude-env-model', source: 'engine-config'
    });
    assert.deepEqual(models.dsh, {
      provider: 'profile-provider', model: 'profile-model', source: 'dsh-profile'
    });

    const override = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...env,
        WORKBENCH_DSH_MODEL: 'dsh-env-model',
        WORKBENCH_DSH_PROVIDER: 'bailian'
      },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(override.status, 0, override.stderr);
    const overrideLine = String(override.stdout).split(/\r?\n/).find((row) => row.startsWith('RESULT:'));
    assert.ok(overrideLine, `no RESULT line in: ${override.stdout}`);
    assert.deepEqual(JSON.parse(overrideLine.slice('RESULT:'.length)).dsh, {
      provider: 'bailian', model: 'dsh-env-model', source: 'engine-config'
    });
  } finally {
    cleanup(dir);
  }
});

test('2.6 task and Run persist the configured per-agent model', () => {
  const dir = tempDir('p26-persist-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    const config = schedulerConfig(dir, {
      claudeModel: 'claude-test-model',
      claudeEnv: { ANTHROPIC_BASE_URL: 'https://gw.example' }
    });
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'record the model' });
    const task = store.getTask(created.task_id);
    const run = store.getRun(created.run_id);
    assert.equal(task.model, 'claude-test-model');
    assert.equal(task.model_source, MODEL_SOURCE.ENGINE);
    assert.equal(run.model, 'claude-test-model');
    assert.equal(run.model_source, MODEL_SOURCE.ENGINE);
    assert.equal(run.provider, 'gateway');

    const payload = scheduler.statusPayload(task);
    assert.equal(payload.model, 'claude-test-model');
    assert.equal(payload.run.model, 'claude-test-model');
    assert.equal(payload.execution.model, 'claude-test-model');

    contexts[created.task_id].setResult({ isError: false, text: 'done' });
    contexts[created.task_id].exit({ code: 0, signal: null });
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('2.6 an explicit task_start model wins over the engine default', () => {
  const dir = tempDir('p26-explicit-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const created = scheduler.createTask({
      agent: 'claude', prompt: 'use the caller model', model: 'caller-model'
    });
    const task = store.getTask(created.task_id);
    assert.equal(task.model, 'caller-model');
    assert.equal(task.model_source, MODEL_SOURCE.TASK);
    assert.equal(store.getRun(created.run_id).model, 'caller-model');

    contexts[created.task_id].setResult({ isError: false, text: 'done' });
    contexts[created.task_id].exit({ code: 0, signal: null });
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('2.6 the model reported by the executor replaces the launch prediction', () => {
  const dir = tempDir('p26-reported-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, { claudeModel: 'predicted-model' }), {
      executors: { claude: executor }
    });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'report the real model' });
    assert.equal(store.getTask(created.task_id).model, 'predicted-model');
    contexts[created.task_id].setResult({
      isError: false,
      text: 'done',
      metrics: { model: 'reported-model', provider: 'gateway' }
    });
    contexts[created.task_id].exit({ code: 0, signal: null });

    const task = store.getTask(created.task_id);
    const run = store.getRun(created.run_id);
    assert.equal(task.model, 'reported-model');
    assert.equal(task.model_source, MODEL_SOURCE.REPORTED);
    assert.equal(run.model, 'reported-model');
    assert.equal(run.model_source, MODEL_SOURCE.REPORTED);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('2.6 Claude receives the model as an explicit --model argument', () => {
  const dir = tempDir('p26-claude-args-');
  try {
    const config = makeConfig(dir);
    const args = buildClaudeArgs({
      id: 'task-1',
      prompt: 'hi',
      model: 'claude-args-model',
      session_id: 'session-1',
      auth_token: 'test-token',
      chat_id: null
    }, config);
    const index = args.indexOf('--model');
    assert.ok(index >= 0, 'claude args carry --model');
    assert.equal(args[index + 1], 'claude-args-model');
  } finally {
    cleanup(dir);
  }
});

test('2.6 dsh receives the model as a per-task patch overlay and records it', async () => {
  const dir = tempDir('p26-dsh-patch-');
  let store = null;
  let scheduler = null;
  const previousEntry = process.env.WORKBENCH_DSH_ENTRY;
  try {
    const argvOut = join(dir, 'argv.txt');
    const patchOut = join(dir, 'patch.txt');
    const script = join(dir, 'fake-dsh.mjs');
    writeFileSync(script, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      `writeFileSync(${JSON.stringify(argvOut)}, args.join('\\n'));`,
      "const patchIndex = args.indexOf('--patch');",
      `if (patchIndex >= 0) writeFileSync(${JSON.stringify(patchOut)}, readFileSync(args[patchIndex + 1], 'utf8'));`,
      `console.log(${JSON.stringify(RESULT_BEGIN)});`,
      'console.log(JSON.stringify({status:"success",summary:"done",files:[]}));',
      `console.log(${JSON.stringify(RESULT_END)});`
    ].join('\n'), 'utf8');
    process.env.WORKBENCH_DSH_ENTRY = script;

    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      dshProvider: 'bailian',
      dshModel: 'qwen3.8-27b'
    }), { executors: undefined });

    const created = scheduler.createTask({ agent: 'dsh', prompt: 'run with a model', cwd: dir });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const state = store.getTask(created.task_id)?.state;
      if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(state)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const argv = readFileSync(argvOut, 'utf8');
    const patchIndex = argv.split(/\r?\n/).indexOf('--patch');
    assert.ok(patchIndex >= 0, 'dsh args carry --patch');
    const patch = readFileSync(patchOut, 'utf8');
    assert.match(patch, /id: agent-default-model/);
    assert.match(patch, /provider: "bailian"/);
    assert.match(patch, /model: "qwen3\.8-27b"/);

    const task = store.getTask(created.task_id);
    assert.equal(task.model, 'qwen3.8-27b');
    assert.equal(store.getRun(created.run_id).model, 'qwen3.8-27b');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    if (previousEntry === undefined) delete process.env.WORKBENCH_DSH_ENTRY;
    else process.env.WORKBENCH_DSH_ENTRY = previousEntry;
    cleanup(dir, store);
  }
});