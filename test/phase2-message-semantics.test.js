import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registerTools } from '../src/tools.js';
import { buildChatContext } from '../src/context.js';
import {
  authClaude, authMaster, authMuse, makeServices, seedChat, seedTask, tempDir, StubScheduler
} from './helpers.js';

// Phase 2.1 (R5) + 2.2 (R31/Q13 B+C): chat cursor semantics and the task
// conclusion bypass/marker.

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
    config: services.config,
    agents: services.agents
  }, auth);
  return {
    invoke(name, args) {
      const handler = handlers.get(name);
      assert.ok(handler, `tool ${name} is registered`);
      return handler(args);
    }
  };
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

function cleanup(dir, store) {
  try { store?.close?.(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function dispatchFromMuse(chats, chatId, body, clientMsgId, actRecipients = ['claude']) {
  return chats.send({
    auth: authMuse,
    chat_id: chatId,
    from: 'muse',
    to: actRecipients[0] ?? 'claude',
    act_recipients: actRecipients,
    client_msg_id: clientMsgId,
    body
  });
}

// R5: the delivery prompt only carries a bounded window. The cursor must stop
// at the newest injected seq, the trimmed history must stay unread (409), and
// a larger pull must be able to read it and clear the gate.
test('R5: delivery cursor stops at the injected window; trimmed history stays unread until pulled', async () => {
  const dir = tempDir();
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true, chatContextMessageLimit: 5, chatContextTokenBudget: 60000 }
  });
  const { store, messages, chats, agents, config } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const task = seedTask(store, { agent: 'claude', chatId });

    for (let i = 0; i < 12; i += 1) {
      chats.send({
        auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: `older ${i}`
      });
    }
    dispatchFromMuse(chats, chatId, 'please work', 'dispatch-r5');

    // 13 messages exist; the context injected only seq 9..13.
    assert.equal(store.maxChatSeq(chatId), 13);
    const context = buildChatContext({ store, config }, chatId, { limit: 5, tokenBudget: 60000 });
    assert.equal(context.first_seq, 9);
    assert.equal(context.last_seq, 13);
    assert.equal(context.dropped_older, 8);
    assert.equal(context.truncated, true);
    assert.match(context.text, /8 older message\(s\) are NOT in this context/);

    const cursor = store.getInboxCursor(chatId, 'agent_claude');
    assert.equal(cursor.last_read_seq, 0, 'the cursor did not advance past the un-injected history');
    assert.equal(store.getChatParticipant(chatId, 'claude').last_read_seq, 0);

    // The 409 gate is armed: the agent must read the trimmed history first.
    assert.throws(() => chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'muse',
      task_id: task.id, body: 'speaking without pulling'
    }), (error) => error?.code === 'new_messages' && error?.status === 409);

    // A pull that covers the whole chat reads it and clears the gate.
    const tools = makeToolRunner(services, authClaude);
    const pulled = payload(await tools.invoke('chat_get_context', {
      chat_id: chatId, limit: 200, max_tokens: 100000
    }));
    assert.equal(pulled.truncated, false);
    assert.equal(pulled.first_seq, 1);
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 13);

    const sent = chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'muse',
      task_id: task.id, body: 'now I can speak'
    });
    assert.ok(sent.message_id);
    assert.equal(messages.list({ chat_id: chatId, limit: 5 }).messages.length, 5);
  } finally {
    cleanup(dir, store);
  }
});

// R5: the cursor used to be advanced to the chat maximum after delivery, so a
// message that arrived while the prompt was being built was marked read
// without ever being injected. It must stay unread.
test('R5: a message arriving after the context was built is not marked read', () => {
  const dir = tempDir();
  const racing = new StubScheduler();
  let chatsRef = null;
  let chatId = null;
  racing.createTask = function createTask(input) {
    this.calls.push(input);
    if (chatsRef && chatId && this.calls.length === 1) {
      chatsRef.send({
        auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'late message'
      });
    }
    return {
      task_id: `task-${this.calls.length}`,
      session_id: `session-${this.calls.length}`,
      status: 'PENDING'
    };
  };
  const services = makeServices(dir, {
    scheduler: racing,
    config: { agentAutoDeliver: true, chatContextMessageLimit: 30, chatContextTokenBudget: 60000 }
  });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    chatId = seedChat(store);
    chatsRef = chats;
    agents.addMember({ chatId, agentId: 'claude' });
    chats.send({ auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'one' });
    chats.send({ auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'two' });

    dispatchFromMuse(chats, chatId, 'please work', 'dispatch-race');

    // Context was built on seq 1..3; seq 4 arrived during createTask.
    assert.equal(store.maxChatSeq(chatId), 4);
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 3);
  } finally {
    cleanup(dir, store);
  }
});

// R5: paging backwards must not skip the gap between the cursor and the page.
test('R5: a backwards page above the cursor does not mark the gap read', async () => {
  const dir = tempDir();
  const services = makeServices(dir, {});
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    for (let i = 0; i < 9; i += 1) {
      chats.send({ auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: `page ${i}` });
    }
    const tools = makeToolRunner(services, authClaude);
    // Read the anchor straight from the store: a tool page would itself
    // advance the cursor and defeat the point of this test.
    const all = store.listChatMessages({ chatId, limit: 50 });
    const anchor = all[6].id; // page starts at seq 7
    const page = payload(await tools.invoke('list_chat_messages', {
      chat_id: chatId, limit: 3, before: anchor
    }));
    assert.equal(page.messages[0].seq, 4);
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 0,
      'a page that starts above the cursor must not mark the gap read');

    // Reading the contiguous prefixes one page at a time advances the cursor.
    payload(await tools.invoke('list_chat_messages', {
      chat_id: chatId, limit: 3, before: all[3].id // page seq 1..3
    }));
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 3);
    payload(await tools.invoke('list_chat_messages', {
      chat_id: chatId, limit: 3, before: anchor // page seq 4..6
    }));
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 6);
    // The newest page (seq 7..9) is contiguous with cursor 6 and finishes it.
    payload(await tools.invoke('list_chat_messages', { chat_id: chatId, limit: 3 }));
    assert.equal(store.getInboxCursor(chatId, 'agent_claude').last_read_seq, 9);
  } finally {
    cleanup(dir, store);
  }
});

// Q13 B: a finished task's conclusion may pass a full epoch budget once, and
// only once; ordinary agent chatter is still capped.
test('Q13 B: a task conclusion bypasses a full epoch budget exactly once', () => {
  const dir = tempDir();
  const services = makeServices(dir, { config: { chatEpochAgentBudget: 2, agentAutoDeliver: false } });
  const { store, messages, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const filler = seedTask(store, { agent: 'claude', chatId });
    const concluding = seedTask(store, { agent: 'claude', chatId });

    const origin = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'analyze this',
      mentions: ['claude']
    });
    store.setTaskThread(concluding.id, `chat:${chatId}`, origin.message_id);
    store.updateTask(concluding.id, { summary: '结论：两项都通过。' });
    agents.markRead({ chatId, agentId: 'agent_claude' });

    chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'muse',
      task_id: filler.id, body: 'working one'
    });
    chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'muse',
      task_id: filler.id, body: 'working two'
    });
    assert.throws(() => chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'muse',
      task_id: filler.id, body: 'over budget'
    }), (error) => error?.code === 'epoch_budget_exhausted' && error?.status === 429);

    // The engine's conclusion for the other task still reaches the chat.
    messages.onTaskFinished(concluding.id);
    const reply = store.listMessages({ chatId, limit: 50 })
      .find((row) => row.task_id === concluding.id && row.reply_to === origin.message_id);
    assert.ok(reply, 'the conclusion card bypassed the full budget');
    assert.match(reply.body, /两项都通过/);
    const log = store.getLogs(concluding.id).map((entry) => entry.line).join('\n');
    assert.match(log, /epoch budget bypass: conclusion card/);
    assert.equal(store.getTask(concluding.id).conclusion_state, 'delivered');

    // The same task may not use the bypass twice.
    assert.throws(() => messages.send({
      auth: authClaude, from: 'claude', to: 'muse', task_id: concluding.id,
      chat_id: chatId, body: 'second final card', is_final: true
    }), /agent message budget/);
  } finally {
    cleanup(dir, store);
  }
});

// Q13 C: when a conclusion cannot be delivered the task keeps a queryable
// marker instead of only a log line.
test('Q13 C: an undeliverable conclusion leaves a queryable task marker', async () => {
  const dir = tempDir();
  const services = makeServices(dir, { config: { chatMessagesPerHour: 1, agentAutoDeliver: false } });
  const { store, messages, chats, agents, scheduler } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const task = seedTask(store, { agent: 'claude', chatId });
    const origin = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'one request',
      mentions: ['claude']
    });
    store.setTaskThread(task.id, `chat:${chatId}`, origin.message_id);
    store.updateTask(task.id, { summary: '结论：完成。' });

    // The origin already consumed the 1/hour budget, so the auto-reply hits
    // the rate limit (a non-bypassable failure).
    messages.onTaskFinished(task.id);

    const stored = store.getTask(task.id);
    assert.equal(stored.conclusion_state, 'undelivered');
    assert.match(stored.conclusion_error, /messages in the last hour/);

    const tools = makeToolRunner(services, authMaster);
    const status = payload(await tools.invoke('task_status', { task_id: task.id }));
    assert.deepEqual(status.conclusion.state, 'undelivered');
    assert.match(status.conclusion.error, /messages in the last hour/);
    assert.equal(scheduler.statusPayload(stored).state, 'COMPLETED');

    const listed = payload(await tools.invoke('task_list', {}))
      .tasks.find((entry) => entry.task_id === task.id);
    assert.equal(listed.conclusion_state, 'undelivered');

    const log = store.getLogs(task.id).map((entry) => entry.line).join('\n');
    assert.match(log, /auto-reply .* failed/);
  } finally {
    cleanup(dir, store);
  }
});