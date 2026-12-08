import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import {
  ConversationSupervisor, computeExchangeCap, extractPeerMentions
} from '../src/conversation.js';
import {
  MOBILE_HTML, handleMobileRoute, identifyCfAccessOperator, isMobileOperator
} from '../src/mobile.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'workbench-p2-p4-'));
}

function makeFakeScheduler(store, dir) {
  const launches = [];
  const makeExec = (name) => ({
    name,
    resumeSupported: true,
    start(task, ctx) {
      let settle;
      const entry = {
        name,
        task,
        ctx,
        cancelled: false,
        finish(text) {
          settle(text);
        }
      };
      launches.push(entry);
      settle = (text) => {
        ctx.setResult({
          isError: false,
          text,
          tokens: { input: 10, output: 10 },
          metrics: { provider: name, model: 'test-model', usage_source: 'json' }
        });
        ctx.exit({ code: 0, signal: null });
      };
      return {
        pid: 88000 + launches.length,
        images: [name],
        cancel: () => {
          entry.cancelled = true;
          return { confirmed: true };
        }
      };
    }
  });

  const cfg = {
    root: dir,
    token: 't'.repeat(40),
    peerMode: true,
    maxParallel: 4,
    dshParallel: 2,
    agyParallel: 2,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    heartbeatMs: 15_000,
    runLeaseMs: 30_000,
    taskWorktrees: false,
    runBridgeEnabled: false,
    executorWorkspace: dir,
    taskConfigDir: join(dir, 'task-configs')
  };
  const scheduler = new Scheduler(store, cfg, {
    executors: {
      claude: makeExec('claude'),
      dsh: makeExec('dsh'),
      agy: makeExec('agy')
    }
  });
  return { scheduler, launches, cfg };
}

test('P.2 exchange cap and peer mention extraction match CrewVela bounds', () => {
  assert.equal(computeExchangeCap(3, 2), 9);
  assert.equal(computeExchangeCap(10, 5), 24); // hard ceiling 24
  assert.deepEqual(
    extractPeerMentions('Hey @claude and @antigravity, ignore @dsh self', ['claude', 'dsh', 'agy'], 'dsh'),
    ['claude', 'agy']
  );
});

test('P.2 discussion mode runs speakers sequentially and injects prior public replies', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'test.db'), dir);
  const { scheduler, launches, cfg } = makeFakeScheduler(store, dir);
  const conversation = new ConversationSupervisor({ store, scheduler, config: cfg });
  scheduler.conversation = conversation;
  try {
    const chatId = 'chat-disc-1';
    const round = conversation.startRound({
      chatId,
      mode: 'discussion',
      prompt: 'Design the peer chat',
      participants: ['claude', 'agy']
    });
    assert.equal(round.status, 'running');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(launches.length, 1);
    assert.equal(launches[0].name, 'claude');

    launches[0].finish('Claude says: use unified Member registry.');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(launches.length, 2);
    assert.equal(launches[1].name, 'agy');
    assert.match(launches[1].task.prompt, /Claude says: use unified Member registry/);

    launches[1].finish('Antigravity agrees and adds mobile H5.');
    await new Promise((r) => setTimeout(r, 50));
    const finalStatus = conversation.status(chatId);
    assert.equal(finalStatus.status, 'completed');
    assert.equal(finalStatus.turns_completed, 2);
  } finally {
    conversation.shutdown();
    scheduler.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P.2 exchange mode chains @mentions and stops cleanly at max_turns ceiling', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'test.db'), dir);
  const { scheduler, launches, cfg } = makeFakeScheduler(store, dir);
  const conversation = new ConversationSupervisor({ store, scheduler, config: cfg });
  scheduler.conversation = conversation;
  try {
    const chatId = 'chat-ex-1';
    conversation.startRound({
      chatId,
      mode: 'exchange',
      prompt: 'Debate architecture',
      participants: ['claude', 'agy'],
      maxRounds: 1 // maxTurns = 2 * (1 + 1) = 4
    });
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(launches.length, i + 1);
      const next = launches[i].name === 'claude' ? '@agy' : '@claude';
      launches[i].finish(`turn ${i + 1} ping ${next}`);
    }
    await new Promise((r) => setTimeout(r, 50));
    // Must stop at 4 turns even though turn 4 still contained @mention
    assert.equal(launches.length, 4);
    const done = conversation.status(chatId);
    assert.equal(done.status, 'completed');
    assert.equal(done.turns_completed, 4);
  } finally {
    conversation.shutdown();
    scheduler.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P.2 human interrupt cancels active turns immediately and halts queue', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'test.db'), dir);
  const { scheduler, launches, cfg } = makeFakeScheduler(store, dir);
  const conversation = new ConversationSupervisor({ store, scheduler, config: cfg });
  scheduler.conversation = conversation;
  try {
    const chatId = 'chat-int-1';
    conversation.startRound({
      chatId,
      mode: 'discussion',
      prompt: 'Long topic',
      participants: ['claude', 'dsh', 'agy']
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(launches.length, 1);

    const res = conversation.interrupt(chatId, { reason: 'user_stop', by: 'user' });
    assert.equal(res.interrupted, true);
    assert.equal(res.cancelled_tasks.length, 1);
    assert.equal(res.round.status, 'interrupted');
    assert.equal(res.round.queued_speakers.length, 0);
  } finally {
    conversation.shutdown();
    scheduler.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P.4 mobile route serves H5 HTML and enforces Operator-only auth on /mobile/api/*', async () => {
  assert.match(MOBILE_HTML, /Agent Workbench/);
  assert.equal(isMobileOperator({ role: 'human' }), true);
  assert.equal(isMobileOperator({ master: true }), true);
  assert.equal(isMobileOperator({ role: 'muse' }), false);
  assert.equal(isMobileOperator({ role: 'agent', participant: 'agy' }), false);

  const responses = [];
  const res = {
    writeHead(status, headers) { responses.push({ status, headers, body: '' }); },
    end(chunk) { responses[responses.length - 1].body += String(chunk || ''); }
  };
  const sendJson = (r, status, payload) => {
    r.writeHead(status, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify(payload));
  };

  // GET /mobile returns HTML without auth
  const handledHtml = await handleMobileRoute({
    req: { method: 'GET' },
    res,
    url: new URL('http://localhost/mobile'),
    auth: null,
    readBody: async () => ({}),
    sendJson
  });
  assert.equal(handledHtml, true);
  assert.equal(responses[0].status, 200);
  assert.match(responses[0].body, /<html/);

  // Agent token rejected with 403 on /mobile/api/chats
  await handleMobileRoute({
    req: { method: 'GET' },
    res,
    url: new URL('http://localhost/mobile/api/chats'),
    auth: { role: 'agent', participant: 'claude' },
    readBody: async () => ({}),
    sendJson
  });
  assert.equal(responses[1].status, 403);

  // Human operator token succeeds
  await handleMobileRoute({
    req: { method: 'GET' },
    res,
    url: new URL('http://localhost/mobile/api/chats'),
    auth: { role: 'human', participant: 'user' },
    readBody: async () => ({}),
    sendJson,
    chats: { list: () => ({ chats: [{ chat_id: 'c1', name: 'Peer Room' }] }) }
  });
  assert.equal(responses[2].status, 200);
  assert.equal(JSON.parse(responses[2].body).chats[0].name, 'Peer Room');

  // Cloudflare Access email allow-list (fail-closed by default, passes over loopback with JWT + email)
  assert.equal(identifyCfAccessOperator({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'boss@example.com' }
  }, { cfAccessAllowedEmails: [] }), null);
  const cfAuth = identifyCfAccessOperator({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'Boss@Example.com' }
  }, { cfAccessAllowedEmails: ['boss@example.com'] });
  assert.ok(cfAuth);
  assert.equal(cfAuth.token_kind, 'cf-access');
  assert.equal(isMobileOperator(cfAuth), true);
});
