import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import {
  BUILTIN_AGENTS, BUILTIN_PARTICIPANTS, LOCAL_EXECUTOR_PARTICIPANTS,
  agentIdForParticipant, getMemberKind, isAgentParticipant, isKnownParticipant,
  isLocalExecutorParticipant, participantForAgentId
} from '../src/agents.js';
import {
  AGENT_PARTICIPANTS, canDispatch, identifyToken, isPeerMember,
  issueAgentToken, memberTier, verifyAgentToken
} from '../src/auth.js';
import { MODEL_SOURCE, resolveAgentModel } from '../src/models.js';
import {
  buildAgyArgs, evaluateAgyOutput, parseAgyJson
} from '../src/executors/agy.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'workbench-p1-agy-'));
}

test('P.1 unified member registry exposes muse/claude/dsh/agy with explicit kinds', () => {
  assert.deepEqual([...BUILTIN_PARTICIPANTS], ['muse', 'claude', 'dsh', 'agy']);
  assert.deepEqual([...LOCAL_EXECUTOR_PARTICIPANTS], ['claude', 'dsh', 'agy']);
  assert.deepEqual([...AGENT_PARTICIPANTS], ['claude', 'dsh', 'agy']);

  assert.equal(getMemberKind('user'), 'human');
  assert.equal(getMemberKind('muse'), 'external_mcp');
  assert.equal(getMemberKind('claude'), 'local_executor');
  assert.equal(getMemberKind('dsh'), 'local_executor');
  assert.equal(getMemberKind('agy'), 'local_executor');

  assert.equal(isLocalExecutorParticipant('agy'), true);
  assert.equal(isLocalExecutorParticipant('muse'), false);
  assert.equal(isAgentParticipant('agy'), true);
  assert.equal(isKnownParticipant('agy'), true);

  assert.equal(agentIdForParticipant('agy'), 'agent_agy');
  assert.equal(participantForAgentId('agent_agy'), 'agy');

  const agy = BUILTIN_AGENTS.find((a) => a.participant === 'agy');
  assert.ok(agy);
  assert.equal(agy.display_name, 'Antigravity');
  assert.equal(agy.platform, 'antigravity');
});

test('P.1 peerMode removes Muse exclusive dispatch privilege and enables Operator + Member two-tier auth', () => {
  const master = 'm'.repeat(40);
  const human = 'h'.repeat(40);
  const muse = 'u'.repeat(40);
  const peerCfg = { token: master, humanToken: human, museToken: muse, peerMode: true };

  const authMaster = identifyToken(master, peerCfg);
  const authHuman = identifyToken(human, peerCfg);
  const authMuse = identifyToken(muse, peerCfg);

  assert.equal(memberTier(authMaster), 'operator');
  assert.equal(memberTier(authHuman), 'operator');
  assert.equal(memberTier(authMuse), 'member');
  assert.equal(isPeerMember(authMuse), true);
  assert.equal(isPeerMember(authHuman), false);

  assert.equal(canDispatch(authHuman), true);
  assert.equal(canDispatch(authMaster), true);
  // Additive compatibility: Muse retains dispatch capability until explicit sign-off
  assert.equal(canDispatch(authMuse), true);

  // Per-task agy token issues and verifies cleanly
  const agyTaskToken = issueAgentToken(master, { agent: 'agy', taskId: 'task-agy-1', chatId: 'chat-1' });
  const verified = verifyAgentToken(agyTaskToken, master);
  assert.ok(verified);
  assert.equal(verified.participant, 'agy');
  assert.equal(memberTier(verified), 'member');

  // Legacy rollback (peerMode: false) keeps backwards compatibility
  const legacyCfg = { token: master, humanToken: human, museToken: muse, peerMode: false };
  assert.equal(canDispatch(identifyToken(muse, legacyCfg)), true);
  assert.equal(canDispatch(identifyToken(human, legacyCfg)), false);
});

test('agy executor builds print-json + YOLO + default unlimited timeout + model + native --resume args', () => {
  const fresh = buildAgyArgs(
    { prompt: 'fix bug', model: 'gemini-3-pro', resume: false, session_id: 'conv-1' },
    {}
  );
  assert.deepEqual(fresh, [
    '-p', 'fix bug',
    '--output-format', 'json',
    '--dangerously-skip-permissions',
    '--model', 'gemini-3-pro'
  ]);

  const withTimeout = buildAgyArgs(
    { prompt: 'bounded', print_timeout_s: 120, resume: false },
    {}
  );
  assert.ok(withTimeout.includes('--print-timeout'));
  assert.equal(withTimeout[withTimeout.indexOf('--print-timeout') + 1], '120s');

  const resumed = buildAgyArgs(
    { prompt: 'follow up', resume: true, session_id: 'conv-abc-123' },
    {}
  );
  assert.ok(resumed.includes('--resume'));
  assert.equal(resumed[resumed.indexOf('--resume') + 1], 'conv-abc-123');
});

test('agy output evaluator parses real JSON schema and rejects empty/error/denied runs', () => {
  const sample = JSON.stringify({
    conversation_id: '1890aa50-2d3e-457c-85da-bc49f774da60',
    status: 'SUCCESS',
    response: 'AGY_SMOKE_OK\n',
    duration_seconds: 4.37,
    num_turns: 1,
    usage: {
      input_tokens: 9243,
      output_tokens: 51,
      thinking_tokens: 43,
      cache_read_tokens: 0,
      total_tokens: 9294
    }
  });
  const ok = evaluateAgyOutput(sample, { exitCode: 0 });
  assert.equal(ok.isError, false);
  assert.equal(ok.text, 'AGY_SMOKE_OK');
  assert.equal(ok.conversationId, '1890aa50-2d3e-457c-85da-bc49f774da60');
  assert.equal(ok.tokens.input, 9243);
  assert.equal(ok.tokens.output, 51);
  assert.equal(ok.metrics.provider, 'google-antigravity');
  assert.equal(ok.metrics.latency_ms, 4370);
  assert.equal(ok.metrics.usage_source, 'json');

  // Empty stdout + exit 0 must NOT be treated as success
  const empty = evaluateAgyOutput('   ', { exitCode: 0 });
  assert.equal(empty.isError, true);
  assert.equal(empty.reason, 'empty_output_possible_quota');

  // Non-JSON output fails cleanly
  assert.equal(parseAgyJson('not json at all').ok, false);
  const invalid = evaluateAgyOutput('not json at all', { exitCode: 0 });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.reason, 'invalid_json');

  // Denied actions fail cleanly even with status SUCCESS
  const denied = evaluateAgyOutput(JSON.stringify({
    conversation_id: 'c-2',
    status: 'SUCCESS',
    response: 'tried to write',
    denied_actions: [{ tool: 'write_file' }]
  }), { exitCode: 0 });
  assert.equal(denied.isError, true);
  assert.equal(denied.reason, 'permission_denied');
});

test('resolveAgentModel resolves agy provider and model source', () => {
  const def = resolveAgentModel({}, 'agy');
  assert.equal(def.provider, 'google-antigravity');
  assert.equal(def.model, null);
  assert.equal(def.source, MODEL_SOURCE.CLI_DEFAULT);

  const configured = resolveAgentModel({ agyModel: 'gemini-3-pro' }, 'agy');
  assert.equal(configured.provider, 'google-antigravity');
  assert.equal(configured.model, 'gemini-3-pro');
  assert.equal(configured.source, MODEL_SOURCE.ENGINE);
});

test('Scheduler enforces agyParallel=1 cap and supports native agy session resume', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'test.db'), dir);
  const active = [];
  const fakeAgy = {
    name: 'agy',
    resumeSupported: true,
    start(task, ctx) {
      let finishCb;
      const entry = { task, ctx, finish: () => finishCb() };
      active.push(entry);
      finishCb = () => {
        ctx.setSessionId(task.resume ? task.session_id : 'agy-conv-real-1');
        ctx.setResult({
          isError: false,
          text: `done:${task.prompt}`,
          tokens: { input: 100, output: 20 },
          metrics: { provider: 'google-antigravity', model: 'gemini-3-pro', usage_source: 'json' }
        });
        ctx.exit({ code: 0, signal: null });
      };
      return { pid: 99999, images: ['agy'], cancel: () => ({ confirmed: true }) };
    }
  };
  const cfg = {
    root: dir,
    token: 't'.repeat(40),
    maxParallel: 4,
    dshParallel: 2,
    agyParallel: 1,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    heartbeatMs: 15_000,
    runLeaseMs: 30_000,
    taskWorktrees: false,
    runBridgeEnabled: false,
    executorWorkspace: dir,
    taskConfigDir: join(dir, 'task-configs'),
    agentModels: { agy: { provider: 'google-antigravity', model: 'gemini-3-pro', source: 'engine-config' } }
  };
  const scheduler = new Scheduler(store, cfg, { executors: { agy: fakeAgy } });
  try {
    const t1 = scheduler.createTask({ agent: 'agy', prompt: 'first', cwd: dir });
    const t2 = scheduler.createTask({ agent: 'agy', prompt: 'second', cwd: dir });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(active.length, 1);
    const q2 = scheduler._queueInfo(store.getTask(t2.task_id));
    assert.equal(q2.pending_reason, 'agy_parallel');

    active[0].finish();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(active.length, 2);
    active[1].finish();
    await new Promise((r) => setTimeout(r, 40));

    const done1 = store.getTask(t1.task_id);
    assert.equal(done1.state, 'COMPLETED');
    assert.equal(done1.session_id, 'agy-conv-real-1');

    // Follow-up createTask with sessionId resumes natively using the agy conversation_id
    const t3 = scheduler.createTask({
      agent: 'agy',
      prompt: 'continue please',
      cwd: dir,
      sessionId: done1.session_id
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(active.length, 3);
    assert.equal(Boolean(active[2].task.resume), true);
    assert.equal(active[2].task.session_id, 'agy-conv-real-1');
    active[2].finish();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getTask(t3.task_id).state, 'COMPLETED');
  } finally {
    scheduler.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
