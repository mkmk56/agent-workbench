import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { Store } from '../src/store.js';
import { agentIdForParticipant } from '../src/agents.js';
import {
  authClaude, authMaster, makeServices, seedChat, seedTask, tempDir
} from './helpers.js';

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold a handle */ }
}

/**
 * D1: a finished task's conclusion is written by the engine through the
 * internal auto-reply path. The wake run never advances the agent's read
 * cursor, so the 409 unread gate used to drop that conclusion. The gate must
 * stay armed for ordinary agent sends and for anything that is not the
 * engine-owned internal auto-reply.
 */
test('D1: internal task auto-reply bypasses the 409 unread gate, ordinary agent sends do not', () => {
  const dir = tempDir();
  const services = makeServices(dir);
  const { store, agents, chats, messages } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });

    // The user's request is the task origin and starts as one unread message
    // for claude (the wake run consumed it as context but left the cursor).
    const origin = chats.send({
      auth: authMaster,
      chat_id: chatId,
      from: 'user',
      to: 'muse',
      body: '请独立核查数据库设计',
      mentions: ['claude']
    });
    const task = seedTask(store, { agent: 'claude', chatId, state: 'COMPLETED' });
    store.setTaskThread(task.id, `chat:${chatId}`, origin.message_id);
    store.updateTask(task.id, { summary: '核查结论：3/3 PASS，未发现错误。' });

    // The gate still blocks normal agent speech.
    assert.throws(
      () => chats.send({
        auth: authClaude,
        chat_id: chatId,
        from: 'claude',
        to: 'muse',
        task_id: task.id,
        body: '普通发言'
      }),
      (error) => error?.code === 'new_messages' && error?.status === 409
    );

    // A caller cannot buy the exemption by merely claiming an auto-reply
    // request id: the internal token kind is assigned by the engine only.
    assert.throws(
      () => chats.send({
        auth: { ...authClaude, request_id: 'auto-reply:forged' },
        chat_id: chatId,
        from: 'claude',
        to: 'muse',
        task_id: task.id,
        body: '伪装收尾',
        request_id: 'auto-reply:forged'
      }),
      (error) => error?.code === 'new_messages' && error?.status === 409
    );

    messages.onTaskFinished(task.id);

    const rows = store.listMessages({ chatId, limit: 50 });
    const reply = rows.find((row) => row.from_agent === 'claude' && row.reply_to === origin.message_id);
    assert.ok(reply, 'the task conclusion reached the chat despite unread messages');
    assert.match(reply.body ?? reply.summary, /3\/3 PASS/);
    assert.equal(store.getMessage(origin.message_id).status, 'answered');
    const logText = store.getLogs(task.id).map((entry) => entry.line).join('\n');
    assert.match(logText, /auto-reply to .* done/);
    assert.doesNotMatch(logText, /auto-reply .* failed/);
  } finally {
    cleanup(dir, store);
  }
});

/**
 * D3: an agent that answers with send_chat_message but omits reply_to used to
 * look unanswered to taskReplyFrom, so the engine posted the task summary a
 * second time. Once the task has spoken in the origin chat, that summary is a
 * duplicate and must not be sent.
 */
test('D3: a task that already posted in the chat is not auto-replied again', () => {
  const dir = tempDir();
  const services = makeServices(dir);
  const { store, agents, chats, messages } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });

    const origin = chats.send({
      auth: authMaster,
      chat_id: chatId,
      from: 'user',
      to: 'muse',
      body: '请核查日志',
      mentions: ['claude']
    });
    const task = seedTask(store, { agent: 'claude', chatId, state: 'COMPLETED' });
    store.setTaskThread(task.id, `chat:${chatId}`, origin.message_id);
    store.updateTask(task.id, { summary: '核查结论：一切正常。' });

    // The wake run consumed the context; mark it read so the agent may speak.
    store.markInboxRead(
      chatId, agentIdForParticipant('claude'), origin.seq, 'claude'
    );

    // The agent's own answer, deliberately without reply_to.
    chats.send({
      auth: authClaude,
      chat_id: chatId,
      from: 'claude',
      to: 'muse',
      task_id: task.id,
      body: '我自己的核查结论：一切正常。'
    });

    messages.onTaskFinished(task.id);

    const taskMessages = store.listMessages({ taskId: task.id, chatId, limit: 50 });
    assert.equal(taskMessages.length, 1, 'the task summary was not posted a second time');
    assert.equal(taskMessages[0].body, '我自己的核查结论：一切正常。');
    assert.equal(store.getMessage(origin.message_id).status, 'answered');
    const logText = store.getLogs(task.id).map((entry) => entry.line).join('\n');
    assert.match(logText, /already answered by this task/);
    assert.doesNotMatch(logText, /auto-reply to .* done/);
  } finally {
    cleanup(dir, store);
  }
});

/**
 * D5: the old engine exited on "UNIQUE constraint failed: logs.task_id,
 * logs.seq" when a second writer took the next seq between appendLog's MAX()
 * read and its INSERT. The retry must keep the line and never throw.
 */
test('D5: a concurrent writer that steals the next log seq neither crashes nor drops the line', () => {
  const dir = tempDir('d5-');
  const dbPath = join(dir, 'workbench.db');
  const first = new Store(dbPath, dir);
  const second = new Store(dbPath, dir);
  try {
    assert.equal(first.appendLog('task-d5', 'stdout', 'line-a1'), 1);
    // second's cache is cold, so it reads MAX(seq)=1 and takes 2.
    assert.equal(second.appendLog('task-d5', 'stdout', 'line-b1'), 2);
    // first still believes the next seq is 2. The old code threw here.
    assert.equal(first.appendLog('task-d5', 'stdout', 'line-a2'), 3);

    const rows = first.getLogs('task-d5', 0, 10);
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3]);
    assert.deepEqual(rows.map((row) => row.line), ['line-a1', 'line-b1', 'line-a2']);
  } finally {
    cleanup(dir, first, second);
  }
});