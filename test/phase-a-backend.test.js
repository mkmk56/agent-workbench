import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registerTools } from '../src/tools.js';
import { humanTaskTitle } from '../src/text.js';
import { deriveAgentStatus, deriveMuseStatus } from '../src/agent-status.js';
import {
  authMaster, makeServices, seedChat, seedTask, tempDir
} from './helpers.js';

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

// Minimal MCP server stand-in; registerTools only needs registerTool().
function makeToolRunner(services, auth) {
  const handlers = new Map();
  const server = {
    registerTool(name, _definition, handler) {
      handlers.set(name, handler);
    }
  };
  registerTools(server, {
    scheduler: services.scheduler,
    store: services.store,
    messages: services.messages,
    approvals: {},
    chats: services.chats,
    files: services.files,
    config: services.config
  }, auth);
  return {
    async invoke(name, args) {
      const handler = handlers.get(name);
      assert.ok(handler, `tool ${name} is registered`);
      return handler(args);
    }
  };
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

// ---------------------------------------------------------------- P1-8 titles

test('P1-8: task titles strip the agent_reply envelope and use the JSON summary', () => {
  const envelope = '<agent_reply>{"summary":"GUI 全面审计完成（只读，commit 923d0a9）。","files":["a"],"done":true}</agent_reply>';
  assert.equal(humanTaskTitle(envelope), 'GUI 全面审计完成（只读，commit 923d0a9）。');

  // Fenced JSON and a bare JSON object are the two tolerated fallbacks.
  assert.equal(
    humanTaskTitle('```json\n{"summary":"修复 D1/D2"}\n```'),
    '修复 D1/D2'
  );
  assert.equal(humanTaskTitle('{"summary":"只解析摘要"}'), '只解析摘要');

  // A plain conclusion keeps its first non-empty line, collapsed.
  assert.equal(
    humanTaskTitle('\n  已完成修复  \n第二行不进入标题  \n'),
    '已完成修复'
  );

  // Long titles are capped with an ellipsis.
  const long = humanTaskTitle(`<agent_reply>{"summary":"${'长'.repeat(200)}"}</agent_reply>`, 20);
  assert.equal(long.length, 20);
  assert.match(long, /…$/);

  // Unparseable JSON is not rendered raw; null lets the UI show 任务 #id.
  assert.equal(humanTaskTitle('{"summary": "broken"'), null);
  assert.equal(humanTaskTitle('   '), null);
  assert.equal(humanTaskTitle(null), null);
});

test('P1-8: task_list returns a clean title and keeps the full summary for details', async () => {
  const dir = tempDir();
  const services = makeServices(dir);
  const { store } = services;
  try {
    const raw = '<agent_reply>{"summary":"D1/D2 部署与 live 重测复核 PASS。","done":true}</agent_reply>';
    const task = seedTask(store, { agent: 'claude', state: 'COMPLETED' });
    store.updateTask(task.id, { summary: raw });

    const tools = makeToolRunner(services, authMaster);
    const data = payload(await tools.invoke('task_list', { limit: 10 }));
    const row = data.tasks.find((item) => item.task_id === task.id);
    assert.ok(row);
    assert.equal(row.title, 'D1/D2 部署与 live 重测复核 PASS。');
    // The raw final text stays available for task_status / the detail page.
    assert.equal(row.summary, raw);
    assert.doesNotMatch(row.title, /<agent_reply>|\{"summary"/);
  } finally {
    cleanup(dir, store);
  }
});

// ------------------------------------------------------- P1-10 canonical state

test('P1-10: one derivation feeds chat_status, participants and list_chats.agent_states', () => {
  const dir = tempDir();
  const services = makeServices(dir);
  const { store, chats } = services;
  try {
    const chatId = seedChat(store);
    const task = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });
    // seedTask's generic branches insert process_state=created; make it a live
    // run so deriveState reports WORKING.
    store.updateTask(task.id, { process_state: 'running', turn_state: 'working' });
    store.touchMusePresence({ ttlMs: 60_000, source: 'test', force: true });

    const direct = chats.agentStatus(chatId, 'claude');
    assert.equal(direct.status, 'working');
    assert.equal(direct.state, 'WORKING');
    assert.equal(direct.task_id, task.id);

    const status = chats.status(chatId);
    assert.deepEqual(status.agents.claude, direct);
    assert.equal(status.agents.claude.status, 'working');
    const participant = status.participants.find((item) => item.participant_id === 'claude');
    assert.equal(participant.status, 'working');
    assert.equal(participant.state, 'WORKING');
    assert.equal(participant.current_task_id, task.id);

    const listed = chats.list({ viewer: null }).chats.find((item) => item.chat_id === chatId);
    assert.ok(listed, 'chat is in the list');
    // Legacy status words remain for older clients...
    assert.equal(listed.agents.claude, 'working');
    assert.equal(listed.agents.muse, 'online');
    // ...and the canonical objects are the exact same payload as chat_status.
    assert.deepEqual(listed.agent_states.claude, status.agents.claude);
    assert.deepEqual(listed.agent_states.muse, status.agents.muse);
    assert.deepEqual(listed.agent_states.dsh, status.agents.dsh);
    assert.equal(listed.agent_states.muse.online, true);
  } finally {
    cleanup(dir, store);
  }
});

test('P1-10: terminal states collapse to idle after the configured TTL', () => {
  const dir = tempDir();
  const services = makeServices(dir);
  const { store, chats } = services;
  try {
    const chatId = seedChat(store);
    const updatedAt = new Date(Date.now() - 120_000).toISOString();
    seedTask(store, { agent: 'dsh', chatId, state: 'COMPLETED', updatedAt });

    const live = chats.agentStatus(chatId, 'dsh');
    assert.equal(live.status, 'idle');
    assert.equal(live.state, null);
    assert.equal(live.task_id, null);
    assert.equal(live.last_terminal_state, 'COMPLETED');

    // A stale Muse lease is offline; a fresh one is online.
    const stale = deriveMuseStatus({
      presence: { last_seen_at: new Date(Date.now() - 10 * 60_000).toISOString() },
      leaseTtlMs: 60_000
    });
    assert.equal(stale.status, 'offline');
    assert.equal(stale.online, false);

    const fresh = deriveMuseStatus({
      presence: { last_seen_at: new Date().toISOString() },
      leaseTtlMs: 60_000,
      needsMuse: true
    });
    assert.equal(fresh.status, 'needs_reply');
    assert.equal(fresh.online, true);
  } finally {
    cleanup(dir, store);
  }
});

test('P1-10: deriveAgentStatus does not mutate the task and reports the raw state', () => {
  const task = {
    id: 't1',
    state: 'WORKING',
    process_state: 'running',
    turn_state: 'working',
    // Production tasks always carry the scheduler's stale window (default
    // 10 min). Without it deriveState treats any elapsed millisecond as
    // stale, so a clock tick between updated_at and now made this test flaky.
    stale_after_ms: 10 * 60 * 1000,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  const before = JSON.stringify(task);
  const status = deriveAgentStatus(task, { now: Date.now() });
  assert.deepEqual(status, {
    status: 'working',
    state: 'WORKING',
    task_id: 't1',
    updated_at: task.updated_at
  });
  assert.equal(JSON.stringify(task), before);
});