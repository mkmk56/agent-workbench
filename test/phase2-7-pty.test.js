import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  PtyFallbackService, PtyScreen, PtySession, buildPtyDeliveryText, classifyTerminalScreen,
  nodePtyHandle, openPtyTransport
} from '../src/pty-fallback.js';
import {
  authMuse, makeServices, seedChat, seedTask, tempDir, StubScheduler
} from './helpers.js';

// Phase 2.7 (Q18=B): terminal (PTY) delivery fallback. Structured delivery is
// the primary path; the terminal is consulted only after a structured
// dead-letter, never types into a busy/unknown screen, and records which path
// actually delivered.

function cleanup(dir, store) {
  try { store?.close?.(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function makeFakeTransport({ name = 'fake-pty', pid = 4242 } = {}) {
  const handlers = [];
  return {
    name,
    pid,
    writes: [],
    killed: false,
    write(text) { this.writes.push(text); },
    onData(callback) { handlers.push(callback); },
    alive() { return !this.killed; },
    kill() { this.killed = true; },
    emit(text) { for (const callback of handlers) callback(text); }
  };
}

function readyService({ agent = 'claude', screen = 'Claude Code\n\n❯ ', hookState = null } = {}) {
  const service = new PtyFallbackService({
    config: { ptyFallbackEnabled: true, ptyFallbackCommands: {} }
  });
  const transport = makeFakeTransport();
  const session = new PtySession({ agent, transport, hookState });
  service.registerSession(agent, session);
  if (screen !== null) transport.emit(screen);
  return { service, transport, session };
}

function dispatch(chats, chatId, body, clientMsgId = `dispatch-${Math.random().toString(36).slice(2)}`) {
  return chats.send({
    auth: authMuse,
    chat_id: chatId,
    from: 'muse',
    to: 'claude',
    act_recipients: ['claude'],
    client_msg_id: clientMsgId,
    body
  });
}

// ---------------------------------------------------------------- classifier

test('classify: a trailing prompt line is ready', () => {
  assert.equal(classifyTerminalScreen('Claude Code v2\n\n❯ ').state, 'ready');
  assert.equal(classifyTerminalScreen('done\n$ ').state, 'ready');
  assert.equal(classifyTerminalScreen('PS C:\\work> ').state, 'ready');
  // A decorated shell prompt is not a recognised marker: fail closed rather
  // than guess.
  assert.equal(classifyTerminalScreen('done\nuser@host:~$ ').state, 'unknown');
});

test('classify: busy markers win over a stale prompt line', () => {
  const result = classifyTerminalScreen('❯ \n✻ Thinking… (esc to interrupt)');
  assert.equal(result.state, 'busy');
  assert.match(result.evidence, /esc to interrupt/i);
  assert.equal(classifyTerminalScreen('❯ \n[⠹] working').state, 'busy');
});

test('classify: an unrecognised screen is unknown, never ready', () => {
  assert.equal(classifyTerminalScreen('Build finished in 3.2s. 4 files changed.').state, 'unknown');
  assert.equal(classifyTerminalScreen('').state, 'unknown');
  assert.equal(classifyTerminalScreen('   \n  ').state, 'unknown');
});

test('classify: only the last non-empty line may be a prompt', () => {
  // A prompt higher in the scrollback is not the current input position.
  assert.equal(classifyTerminalScreen('❯ \ncompiling module 12 of 40').state, 'unknown');
});

test('classify: ANSI escapes are stripped before matching', () => {
  const screen = '\u001b[32m❯\u001b[0m ';
  assert.equal(classifyTerminalScreen(screen).state, 'ready');
  const bounded = new PtyScreen(400);
  bounded.push('\u001b[1mhello\u001b[0m');
  assert.equal(bounded.text(), 'hello');
});

test('classify: prompt patterns are overridable for a CLI version change', () => {
  assert.equal(classifyTerminalScreen('custom\nagent>').state, 'unknown');
  const result = classifyTerminalScreen('custom\nagent>', { promptPatterns: ['^agent>$'] });
  assert.equal(result.state, 'ready');
});

test('screen buffer keeps only a bounded tail', () => {
  const screen = new PtyScreen(200);
  screen.push('x'.repeat(500));
  assert.equal(screen.text().length, 200);
});

// ------------------------------------------------------------------- session

test('session: a hook answer is authoritative over the screen text', () => {
  const { session } = readyService({ hookState: () => 'busy' });
  const status = session.status();
  assert.equal(status.state, 'busy');
  assert.equal(status.source, 'hook');

  const ready = readyService({ screen: 'plain output', hookState: () => 'ready' });
  const hooked = ready.session.status();
  assert.equal(hooked.state, 'ready');
  assert.equal(hooked.source, 'hook');
});

test('session: a broken or neutral hook falls back to the screen', () => {
  const broken = readyService({ hookState: () => { throw new Error('hook offline'); } });
  assert.equal(broken.session.status().state, 'ready');
  const neutral = readyService({ hookState: () => null });
  assert.equal(neutral.session.status().state, 'ready');
  assert.equal(neutral.session.status().source, 'screen');
});

// ----------------------------------------------------------------- transport

test('transport: a node-pty handle stops being alive after the terminal exits', () => {
  let onExit = null;
  const term = {
    pid: 99,
    write() {},
    onData() {},
    kill() {},
    onExit(callback) { onExit = callback; }
  };
  const handle = nodePtyHandle(term);
  assert.equal(handle.alive(), true);
  onExit({ exitCode: 0 });
  assert.equal(handle.alive(), false);
});

test('transport: a command that cannot start dies cleanly instead of crashing', async () => {
  // A renamed or removed CLI is the realistic CLI-upgrade failure. The spawn
  // 'error' must be consumed here; an unhandled one would throw inside the
  // engine process and take the workbench down with it.
  const transport = openPtyTransport({ command: 'definitely-not-a-real-cli-xyz' });
  assert.equal(transport.name, 'pipe');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('transport did not settle')), 5000);
    transport.exited.then(() => { clearTimeout(timer); resolve(); });
  });
  assert.equal(transport.alive(), false);
  assert.match(transport.error(), /ENOENT|not found/i);
});

test('service: a terminal command that cannot start fails closed, not fatally', async () => {
  const service = new PtyFallbackService({
    config: {
      ptyFallbackEnabled: true,
      ptyFallbackCommands: { claude: { command: 'definitely-not-a-real-cli-xyz' } }
    }
  });
  // The fresh session has no screen yet, so the attempt is refused. The spawn
  // failure arrives asynchronously; consuming it is what keeps the engine alive.
  assert.equal(service.attempt({ agent: 'claude', text: 'hello' }).status, 'not_ready');
  const session = service.getSession('claude');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('transport did not settle')), 5000);
    session.transport.exited.then(() => { clearTimeout(timer); resolve(); });
  });
  assert.equal(session.alive(), false);
  assert.equal(service.attempt({ agent: 'claude', text: 'hello' }).status, 'not_ready');
  service.shutdown();
});

// ------------------------------------------------------------------- service

test('service: disabled by default', () => {
  const service = new PtyFallbackService({ config: {} });
  assert.equal(service.enabled(), false);
  assert.deepEqual(service.attempt({ agent: 'claude', text: 'hello' }).status, 'disabled');
});

test('service: enabled but no session and no command is unavailable', () => {
  const service = new PtyFallbackService({
    config: { ptyFallbackEnabled: true, ptyFallbackCommands: {} }
  });
  const result = service.attempt({ agent: 'claude', text: 'hello' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.mode, 'pty');
});

test('service: a ready terminal receives the text and is labelled pty', () => {
  const { service, transport } = readyService();
  const result = service.attempt({ agent: 'claude', text: 'hello\nworld' });
  assert.equal(result.status, 'delivered');
  assert.equal(result.mode, 'pty');
  assert.equal(result.transport, 'fake-pty');
  assert.deepEqual(transport.writes, ['hello\rworld\r']);
});

test('service: a busy terminal is not written to', () => {
  const { service, transport } = readyService({ screen: '❯ \n✻ Thinking… (esc to interrupt)' });
  const result = service.attempt({ agent: 'claude', text: 'hello' });
  assert.equal(result.status, 'busy');
  assert.deepEqual(transport.writes, []);
});

test('service: an unknown screen fails closed', () => {
  const { service, transport } = readyService({ screen: 'loading modules' });
  const result = service.attempt({ agent: 'claude', text: 'hello' });
  assert.equal(result.status, 'not_ready');
  assert.deepEqual(transport.writes, []);
});

test('service: a configured command starts one session and records the transport', () => {
  const opened = [];
  const transport = makeFakeTransport({ name: 'pipe' });
  const service = new PtyFallbackService({
    config: {
      ptyFallbackEnabled: true,
      ptyFallbackCommands: { claude: { command: 'fake-cli', args: ['--profile', 'headless'] } }
    },
    openTransport: (spec) => { opened.push(spec); return transport; }
  });
  const first = service.attempt({ agent: 'claude', text: 'hello' });
  // The fake terminal has no screen yet, so the first attempt is refused; the
  // session is created and survives for the next attempt.
  assert.equal(first.status, 'not_ready');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].command, 'fake-cli');
  assert.deepEqual(opened[0].args, ['--profile', 'headless']);
  transport.emit('\n❯ ');
  const second = service.attempt({ agent: 'claude', text: 'hello' });
  assert.equal(second.status, 'delivered');
  assert.equal(second.transport, 'pipe');
  assert.equal(opened.length, 1, 'the session is reused, not respawned');
});

test('service: buildPtyDeliveryText carries the chat coordinates and the reply instruction', () => {
  const text = buildPtyDeliveryText({ id: 'm-1', chat_id: 'c-1', seq: 7, body: 'please review' });
  assert.match(text, /PTY fallback/);
  assert.match(text, /chat_id: c-1/);
  assert.match(text, /message_id: m-1/);
  assert.match(text, /seq: 7/);
  assert.match(text, /please review/);
  assert.match(text, /send_chat_message/);
});

// ------------------------------------------------------- delivery integration

test('delivery: the structured path is used and labelled when it succeeds', () => {
  const dir = tempDir();
  let ptyCalls = 0;
  const ptyFallback = {
    enabled: () => true,
    attempt: () => { ptyCalls += 1; return { status: 'delivered', mode: 'pty', transport: 'x' }; }
  };
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true }, ptyFallback
  });
  const { store, messages, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const sent = dispatch(chats, chatId, 'please work', 'structured-ok');
    // Phase 2.5 (Q15=B): structured success creates the task, so the delivery
    // is `dispatched` until the receiving executor ACKs at start.
    let delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'dispatched');
    assert.equal(delivery.receipt_state, 'queued');
    assert.equal(delivery.delivery_mode, 'structured');
    messages.onTaskStarted('task-1', { source: 'executor' });
    delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.receipt_state, 'delivered');
    assert.equal(ptyCalls, 0);
    const described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.deliveries[0].mode, 'structured');
  } finally {
    cleanup(dir, store);
  }
});

test('delivery: a structured dead-letter falls back to a ready terminal', () => {
  const dir = tempDir();
  const { service, transport } = readyService();
  const scheduler = new StubScheduler();
  let structuredAttempts = 0;
  scheduler.createTask = function createTask() {
    structuredAttempts += 1;
    throw new Error('queue is full');
  };
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true, deliveryMaxAttempts: 1 }, scheduler, ptyFallback: service
  });
  const { store, messages, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const sent = dispatch(chats, chatId, 'deliver me', 'pty-ok');

    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(structuredAttempts, 1, 'the structured path was tried first');
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.delivery_mode, 'pty');
    assert.equal(delivery.error, null);
    assert.equal(store.getMessage(sent.message_id).status, 'delivered');
    assert.equal(transport.writes.length, 1);
    assert.match(transport.writes[0], /deliver me/);

    const described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.deliveries[0].mode, 'pty');
    const log = readFileSync(join(services.config.dataDir, `chat-${chatId}.log`), 'utf8');
    assert.match(log, /through the PTY fallback/);
  } finally {
    cleanup(dir, store);
  }
});

test('delivery: a busy terminal keeps the dead-letter and records the attempt', () => {
  const dir = tempDir();
  const { service, transport } = readyService({ screen: '✻ Working… (esc to interrupt)' });
  const scheduler = new StubScheduler();
  scheduler.createTask = () => { throw new Error('queue is full'); };
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true, deliveryMaxAttempts: 1 }, scheduler, ptyFallback: service
  });
  const { store, messages, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const sent = dispatch(chats, chatId, 'keep trying', 'pty-busy');

    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'dead_letter');
    assert.equal(delivery.delivery_mode, null);
    assert.match(delivery.error, /PTY fallback busy/);
    assert.deepEqual(transport.writes, []);
    assert.equal(store.getMessage(sent.message_id).status, 'failed');
    const log = readFileSync(join(services.config.dataDir, `chat-${chatId}.log`), 'utf8');
    assert.match(log, /PTY fallback .* not used \(busy/);
  } finally {
    cleanup(dir, store);
  }
});

test('delivery: a transient failure retries before any terminal fallback', () => {
  const dir = tempDir();
  let ptyCalls = 0;
  const ptyFallback = {
    attempt: () => { ptyCalls += 1; return { status: 'delivered', mode: 'pty' }; }
  };
  const scheduler = new StubScheduler();
  scheduler.createTask = () => { throw new Error('database is locked'); };
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true, deliveryMaxAttempts: 3 }, scheduler, ptyFallback
  });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const sent = dispatch(chats, chatId, 'retry me', 'pty-retry');
    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'retry');
    assert.ok(delivery.next_attempt_at);
    assert.equal(ptyCalls, 0, 'a retryable structured failure never uses the terminal');
  } finally {
    cleanup(dir, store);
  }
});

test('delivery: a queued delivery (active task) never uses the terminal', () => {
  const dir = tempDir();
  let ptyCalls = 0;
  const ptyFallback = {
    attempt: () => { ptyCalls += 1; return { status: 'delivered', mode: 'pty' }; }
  };
  const services = makeServices(dir, { config: { agentAutoDeliver: true }, ptyFallback });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });
    const sent = dispatch(chats, chatId, 'wait for me', 'pty-queued');
    assert.equal(store.getDelivery(sent.message_id, 'claude').status, 'queued');
    assert.equal(ptyCalls, 0);
  } finally {
    cleanup(dir, store);
  }
});

test('delivery: an unavailable terminal keeps the structured error visible', () => {
  const dir = tempDir();
  const service = new PtyFallbackService({
    config: { ptyFallbackEnabled: true, ptyFallbackCommands: {} }
  });
  const scheduler = new StubScheduler();
  scheduler.createTask = () => { throw new Error('queue is full'); };
  const services = makeServices(dir, {
    config: { agentAutoDeliver: true, deliveryMaxAttempts: 1 }, scheduler, ptyFallback: service
  });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const sent = dispatch(chats, chatId, 'no terminal', 'pty-unavailable');
    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'dead_letter');
    assert.match(delivery.error, /queue is full/);
    assert.match(delivery.error, /PTY fallback unavailable/);
  } finally {
    cleanup(dir, store);
  }
});

test('schema: the delivery-mode column is migrated (v14+)', () => {
  const dir = tempDir();
  const services = makeServices(dir, {});
  const { store } = services;
  try {
    // The ledger is append-only: a later Phase 2 migration (v15, message
    // visibility/turn/run) must not make the v14 column disappear.
    assert.ok(store.schemaVersion() >= 14, `schemaVersion=${store.schemaVersion()}`);
    const columns = store.db.prepare('PRAGMA table_info(chat_deliveries)').all()
      .map((column) => column.name);
    assert.ok(columns.includes('delivery_mode'));
  } finally {
    cleanup(dir, store);
  }
});