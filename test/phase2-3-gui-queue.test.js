import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { resolveAgentModel } from '../src/models.js';
import { authMuse, makeConfig, makeServices, seedChat, seedTask, tempDir } from './helpers.js';

// Phase 2 batch 3, dsh's card: 2.3 front-end (queue display) plus the two
// non-blocking errata from Claude's 2.6 review:
//   E-1  dsh provider must not silently default to 'deepseek';
//   E-2  agent_info must expose `model_source`, not the internal `source`.
// The GUI needs one extra engine fact for the 2.3 card: the per-delivery
// status in `list_chat_messages`, so a Q12 held message can render as paused.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function stopTimers(scheduler) {
  if (!scheduler) return;
  for (const entry of scheduler.running.values()) {
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
  }
  try { scheduler.shutdown?.(); } catch { /* ignore */ }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runningExecutor() {
  return {
    start(task, ctx) {
      void task; void ctx;
      return { pid: null, images: ['node'], cancel: async () => ({ ok: true, method: 'no-pid' }) };
    }
  };
}

// ---------------------------------------------------------------------------
// E-1 — no implicit 'deepseek' provider.
// ---------------------------------------------------------------------------
test('E-1: a model-only dsh override has no provider and records none', () => {
  const dir = tempDir('p23-e1-');
  try {
    const settings = join(dir, 'claude-settings.json');
    writeFileSync(settings, '{"env":{}}', 'utf8');
    // Empty DSH_HOME: the profile layer cannot supply a provider either.
    const dshHome = join(dir, 'dsh-empty');
    mkdirSync(dshHome, { recursive: true });
    const script = "import { config } from './src/config.js';"
      + "process.stdout.write('RESULT:' + JSON.stringify({"
      + "dshProvider: config.dshProvider, dsh: config.agentModels.dsh }) + '\\n');";
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MCP_BEARER_TOKEN: 'test-master-token-0123456789abcdef0123456789',
        MCP_HUMAN_TOKEN: 'test-human-token-0123456789abcdef0123456789',
        MCP_MUSE_TOKEN: 'test-muse-token-0123456789abcdef0123456789',
        WORKBENCH_CLAUDE_SETTINGS: settings,
        DSH_HOME: dshHome,
        WORKBENCH_DSH_MODEL: 'model-on-bailian',
        WORKBENCH_DSH_PROVIDER: ''
      },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(result.status, 0, result.stderr);
    const line = String(result.stdout).split(/\r?\n/).find((row) => row.startsWith('RESULT:'));
    assert.ok(line, `no RESULT line in: ${result.stdout}`);
    const payload = JSON.parse(line.slice('RESULT:'.length));
    assert.equal(payload.dshProvider, null, 'no provider is never invented');
    assert.deepEqual(payload.dsh, {
      provider: null, model: 'model-on-bailian', source: 'engine-config'
    });
    // The dsh executor only writes a --patch when a provider exists; this is
    // the condition it checks, now reachable without editing the executor.
    assert.equal(resolveAgentModel({ dshModel: 'model-on-bailian', dshProvider: null }, 'dsh').provider, null);
  } finally {
    cleanup(dir);
  }
});

test('E-1: a configured provider is still recorded and used', () => {
  const dir = tempDir('p23-e1-set-');
  try {
    const store = new Store(join(dir, 'workbench.db'), dir);
    const config = makeConfig(dir, {
      dshModel: 'qwen3.8-27b',
      dshProvider: 'bailian',
      maxParallel: 1,
      dshParallel: 1,
      heartbeatMs: 60_000,
      taskTimeoutMs: 60_000,
      staleAfterMs: 60_000
    });
    const scheduler = new Scheduler(store, config, { executors: { dsh: runningExecutor() } });
    try {
      const created = scheduler.createTask({ agent: 'dsh', prompt: 'record the provider' });
      assert.equal(created.provider, 'bailian');
      const run = store.getLatestRunForTask(created.task_id);
      assert.equal(run.provider, 'bailian');
      // And with no provider the Run says null instead of guessing.
      const bareStore = new Store(join(dir, 'bare.db'), dir);
      try {
        const bare = new Scheduler(bareStore, makeConfig(dir, {
          dshModel: 'model-only',
          dshProvider: null,
          maxParallel: 1,
          dshParallel: 1,
          heartbeatMs: 60_000,
          taskTimeoutMs: 60_000,
          staleAfterMs: 60_000
        }), { executors: { dsh: runningExecutor() } });
        try {
          const task = bare.createTask({ agent: 'dsh', prompt: 'no provider' });
          assert.equal(task.provider, null);
          assert.equal(bareStore.getLatestRunForTask(task.task_id).provider, null);
        } finally {
          stopTimers(bare);
        }
      } finally {
        bareStore.close();
      }
    } finally {
      stopTimers(scheduler);
    }
    store.close();
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// E-2 — agent_info speaks `model_source`.
// ---------------------------------------------------------------------------
test('E-2: agent_info exposes model/model_source/provider instead of source', () => {
  const dir = tempDir('p23-e2-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const config = makeConfig(dir, {
      // Fake binaries keep the version probes instant and offline.
      claudeBin: join(dir, 'missing-claude'),
      dshBin: join(dir, 'missing-dsh'),
      claudeModel: 'claude-engine-model',
      claudeEnv: { ANTHROPIC_BASE_URL: 'https://gw.example' },
      dshModel: 'qwen3.8-27b',
      dshProvider: 'bailian'
    });
    scheduler = new Scheduler(store, config, { executors: {} });
    const info = scheduler.agentInfo();
    const claude = info.agents.find((agent) => agent.name === 'claude');
    const dsh = info.agents.find((agent) => agent.name === 'dsh');
    assert.deepEqual(
      { model: claude.model, model_source: claude.model_source, provider: claude.provider },
      { model: 'claude-engine-model', model_source: 'engine-config', provider: 'gateway' }
    );
    assert.deepEqual(
      { model: dsh.model, model_source: dsh.model_source, provider: dsh.provider },
      { model: 'qwen3.8-27b', model_source: 'engine-config', provider: 'bailian' }
    );
    // The internal resolver key must not leak into the outward payload: a GUI
    // that reads `source` would silently always be undefined.
    assert.equal('source' in claude, false);
    assert.equal('source' in dsh, false);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.3 GUI data: list_chat_messages carries per-delivery state and chat_status
// reports the held count, so the chat can label a paused message as paused.
// ---------------------------------------------------------------------------
test('2.3 GUI: a Q12 held delivery is visible per message and in chat_status', async () => {
  const dir = tempDir('p23-gui-held-');
  const services = makeServices(dir, { config: { agentAutoDeliver: true } });
  const { store, chats, messages, agents, scheduler } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const failedTask = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });

    const queued = chats.send({
      auth: authMuse, chat_id: chatId, from: 'muse', to: 'claude',
      act_recipients: ['claude'], client_msg_id: 'gui-held', body: 'queued behind a failing round'
    });
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'queued');

    store.updateTask(failedTask.id, { state: 'FAILED', process_state: 'exited_failure' });
    messages.onTaskFinished(failedTask.id);
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'held');
    assert.equal(messages.aggregateMessageStatus(queued.message_id), 'held');

    // The stream row (what the GUI renders) exposes the delivery state.
    const stream = chats.listMessages({ chat_id: chatId, limit: 50 });
    const row = stream.messages.find((message) => message.message_id === queued.message_id);
    assert.ok(row, 'the queued message is in the stream');
    assert.ok(Array.isArray(row.deliveries));
    const held = row.deliveries.find((delivery) => delivery.agent === 'claude');
    assert.equal(held.status, 'held');
    assert.match(String(held.error), /Q12 failure stop/);

    // chat_status reports the per-agent counts the queue banner reads.
    const status = chats.status(chatId);
    const claude = status.participants.find((participant) => participant.participant_id === 'claude');
    assert.equal(claude.delivery_status.held, 1);
    assert.equal(claude.pending_deliveries, 0);
    // A normal queued message stays countable as waiting, not paused.
    const okChat = seedChat(store);
    agents.addMember({ chatId: okChat, agentId: 'claude' });
    const busy = seedTask(store, { agent: 'claude', chatId: okChat, state: 'WORKING' });
    chats.send({
      auth: authMuse, chat_id: okChat, from: 'muse', to: 'claude',
      act_recipients: ['claude'], client_msg_id: 'gui-queued', body: 'still waiting'
    });
    const okStatus = chats.status(okChat);
    const okClaude = okStatus.participants.find((participant) => participant.participant_id === 'claude');
    assert.equal(okClaude.delivery_status.queued, 1);
    assert.equal(okClaude.delivery_status.held ?? 0, 0);
    store.updateTask(busy.id, { state: 'CANCELLED', process_state: 'exited_cancel' });
  } finally {
    await wait(20);
    cleanup(dir, store);
  }
});