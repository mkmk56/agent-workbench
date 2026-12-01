import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, rmSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { RunBridgeManager } from '../src/run-bridge.js';
import { writeTaskMcpConfig, taskConfigDir } from '../src/mcp-config.js';
import { makeConfig, seedTask, tempDir } from './helpers.js';

// Phase 3.5: the per-Run MCP bridge.
//
// These are black-box tests against the loopback endpoint: they connect with
// the SDK client exactly like an executor would, and they use raw HTTP for the
// rejection paths (missing/bad/revoked/expired token, malformed body, browser
// Origin, wrong method). Scope is proven by two Runs whose tokens are presented
// to each other's port and by cross-Run task/artifact lookups.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function bridgeConfig(dir, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 4,
    dshParallel: 2,
    heartbeatMs: 60_000,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    ...overrides
  });
}

function fakeApprovals() {
  const calls = [];
  return {
    calls,
    request: async (input) => {
      calls.push(input);
      return {
        approval_id: 'approval-1',
        gate_enabled: false,
        asked: false,
        allowed: true,
        decision: 'disabled',
        category: input.category,
        task_id: input.task_id,
        instructions: 'gate off'
      };
    },
    describeForTask: () => null,
    describe: (row) => row
  };
}

function setup(dir, overrides = {}) {
  const store = new Store(join(dir, 'workbench.db'), dir);
  const config = bridgeConfig(dir, overrides);
  const scheduler = new Scheduler(store, config, { executors: {} });
  const approvals = fakeApprovals();
  scheduler.approvals = approvals;
  const manager = new RunBridgeManager({ store, config, scheduler });
  return { store, config, scheduler, manager, approvals };
}

async function connect(bridge) {
  const client = new Client({ name: 'phase3-5-test', version: '0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
    requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } }
  });
  await client.connect(transport);
  return { client, transport };
}

function parseToolResult(result) {
  const text = result?.content?.[0]?.text ?? '';
  let body = null;
  try { body = JSON.parse(text); } catch { /* plain text result */ }
  return { isError: Boolean(result?.isError), text, body };
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'raw-test', version: '0.0.1' }
  }
};

function rawPost(url, { token = null, body = INITIALIZE, headers = {} } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token == null ? {} : { authorization: `Bearer ${token}` }),
      ...headers
    },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

test('3.5: bridge binds 127.0.0.1 on a random port and exposes only the run tool set', async () => {
  const dir = tempDir('p35-tools-');
  const { store, manager } = setup(dir);
  let stopClient = null;
  try {
    const task = seedTask(store, { id: 'task-a', agent: 'claude', state: 'RUNNING' });
    store.updateTask(task.id, { write_paths_json: JSON.stringify(['src/a.js']) });
    const bridge = await manager.start({ runId: 'run-a', taskId: task.id, agent: 'claude' });

    assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.ok(bridge.port > 0);
    const { client, transport } = await connect(bridge);
    stopClient = client;

    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        'run_approval_request', 'run_approval_status', 'run_artifact_list',
        'run_artifact_read', 'run_artifact_write', 'run_review_submit', 'run_task_read'
      ]
    );

    const read = parseToolResult(await client.callTool({ name: 'run_task_read', arguments: {} }));
    assert.equal(read.isError, false);
    assert.equal(read.body.task_id, 'task-a');
    assert.equal(read.body.run_id, 'run-a');
    assert.equal(read.body.agent, 'claude');
    assert.deepEqual(read.body.write_paths, ['src/a.js']);
    assert.deepEqual(read.body.depends_on, []);
    assert.equal(read.body.prompt, 'seed task task-a');

    await client.close();
    await transport.close?.();
    stopClient = null;
    await manager.stop('run-a');
  } finally {
    try { await stopClient?.close(); } catch { /* ignore */ }
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: requests without a valid token are 401; revoked and expired tokens are 401', async () => {
  const dir = tempDir('p35-auth-');
  const { store, manager } = setup(dir);
  try {
    const task = seedTask(store, { id: 'task-auth', agent: 'claude', state: 'RUNNING' });
    const bridge = await manager.start({ runId: 'run-auth', taskId: task.id, agent: 'claude' });

    assert.equal((await rawPost(bridge.url)).status, 401, 'missing token');
    assert.equal((await rawPost(bridge.url, { token: 'not-a-token' })).status, 401, 'unknown token');
    assert.equal((await rawPost(bridge.url, { token: `${bridge.token}x` })).status, 401, 'altered token');

    // Explicit revocation keeps the listener up so the documented 401 is
    // observable (a closed socket would only prove connection-refused).
    assert.equal(manager.revoke('run-auth'), true);
    const revoked = await rawPost(bridge.url, { token: bridge.token });
    assert.equal(revoked.status, 401);
    assert.equal(manager.get('run-auth').state, 'revoked');
    await manager.stop('run-auth');

    const expired = await manager.start({
      runId: 'run-expired', taskId: task.id, agent: 'claude', expiresAt: Date.now() - 1
    });
    assert.equal((await rawPost(expired.url, { token: expired.token })).status, 401);
    await manager.stop('run-expired');

    // A stopped Run leaves no listener at all.
    const stopped = await manager.start({ runId: 'run-stop', taskId: task.id, agent: 'claude' });
    await manager.stop('run-stop');
    await assert.rejects(rawPost(stopped.url, { token: stopped.token }));
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: a token is bound to its own port and its own Run', async () => {
  const dir = tempDir('p35-port-');
  const { store, manager } = setup(dir);
  try {
    const a = seedTask(store, { id: 'task-a1', agent: 'claude', state: 'RUNNING' });
    const b = seedTask(store, { id: 'task-b1', agent: 'dsh', state: 'RUNNING' });
    const bridgeA = await manager.start({ runId: 'run-a1', taskId: a.id, agent: 'claude' });
    const bridgeB = await manager.start({ runId: 'run-b1', taskId: b.id, agent: 'dsh' });

    assert.notEqual(bridgeA.port, bridgeB.port);
    // A valid token for Run A presented to Run B's listener is not accepted.
    assert.equal((await rawPost(bridgeB.url, { token: bridgeA.token })).status, 401);
    assert.equal((await rawPost(bridgeA.url, { token: bridgeB.token })).status, 401);

    const { client, transport } = await connect(bridgeA);
    const crossTask = parseToolResult(
      await client.callTool({ name: 'run_task_read', arguments: { task_id: b.id } })
    );
    assert.equal(crossTask.isError, true);
    assert.equal(crossTask.body.error, 'run_scope_violation');
    assert.equal(crossTask.body.status, 403);

    await client.close();
    await transport.close?.();
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: malformed payloads, browser origins and non-POST methods are rejected', async () => {
  const dir = tempDir('p35-http-');
  const { store, manager } = setup(dir);
  try {
    const task = seedTask(store, { id: 'task-http', agent: 'claude', state: 'RUNNING' });
    const bridge = await manager.start({ runId: 'run-http', taskId: task.id, agent: 'claude' });

    const malformed = await rawPost(bridge.url, { token: bridge.token, body: '{not json' });
    assert.equal(malformed.status, 400);
    const malformedBody = await malformed.json();
    assert.equal(malformedBody.error.code, -32700);
    assert.equal(malformedBody.jsonrpc, '2.0');

    const origin = await rawPost(bridge.url, {
      token: bridge.token,
      headers: { origin: 'http://evil.example' }
    });
    assert.equal(origin.status, 403);
    assert.equal((await origin.json()).error, 'cross_origin_forbidden');

    const get = await fetch(bridge.url, {
      method: 'GET',
      headers: { authorization: `Bearer ${bridge.token}` }
    });
    assert.equal(get.status, 405);

    const other = await fetch(`${bridge.url.replace(/\/mcp$/, '')}/other`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` }
    });
    assert.equal(other.status, 404);

    // No CORS header is ever sent.
    assert.equal(malformed.headers.get('access-control-allow-origin'), null);
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: artifacts are scoped to the Run and cannot be read across Runs', async () => {
  const dir = tempDir('p35-art-');
  const { store, manager } = setup(dir);
  try {
    const a = seedTask(store, { id: 'task-art-a', agent: 'claude', state: 'RUNNING' });
    const b = seedTask(store, { id: 'task-art-b', agent: 'claude', state: 'RUNNING' });
    const bridgeA = await manager.start({ runId: 'run-art-a', taskId: a.id, agent: 'claude' });
    const bridgeB = await manager.start({ runId: 'run-art-b', taskId: b.id, agent: 'claude' });

    const { client: clientA, transport: transportA } = await connect(bridgeA);
    const written = parseToolResult(await clientA.callTool({
      name: 'run_artifact_write',
      arguments: { name: 'findings.md', content: 'run A findings', mime_type: 'text/markdown' }
    }));
    assert.equal(written.isError, false);
    assert.equal(written.body.run_id, 'run-art-a');
    assert.equal(written.body.size_bytes, Buffer.byteLength('run A findings'));

    const readBack = parseToolResult(await clientA.callTool({
      name: 'run_artifact_read', arguments: { name: 'findings.md' }
    }));
    assert.equal(readBack.body.content, 'run A findings');

    const replaced = parseToolResult(await clientA.callTool({
      name: 'run_artifact_write', arguments: { name: 'findings.md', content: 'updated' }
    }));
    assert.equal(replaced.body.artifact_id, written.body.artifact_id, 'same (run, name) upserts');
    const list = parseToolResult(await clientA.callTool({ name: 'run_artifact_list', arguments: {} }));
    assert.equal(list.body.artifacts.length, 1);
    assert.equal(list.body.artifacts[0].content, undefined, 'list omits content');

    const { client: clientB, transport: transportB } = await connect(bridgeB);
    const byId = parseToolResult(await clientB.callTool({
      name: 'run_artifact_read', arguments: { artifact_id: written.body.artifact_id }
    }));
    assert.equal(byId.isError, true);
    assert.equal(byId.body.error, 'run_scope_violation');

    const byName = parseToolResult(await clientB.callTool({
      name: 'run_artifact_read', arguments: { name: 'findings.md' }
    }));
    assert.equal(byName.isError, true);
    assert.equal(byName.body.error, 'artifact_not_found');

    const listB = parseToolResult(await clientB.callTool({ name: 'run_artifact_list', arguments: {} }));
    assert.deepEqual(listB.body.artifacts, []);

    await clientA.close();
    await clientB.close();
    await transportA.close?.();
    await transportB.close?.();
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: a reviewer submits a structured verdict through its own bridge', async () => {
  const dir = tempDir('p35-review-');
  const { store, manager } = setup(dir);
  try {
    const target = seedTask(store, { id: 'task-review-target', agent: 'claude', state: 'COMPLETED' });
    const reviewer = seedTask(store, { id: 'task-reviewer', agent: 'claude', state: 'RUNNING' });
    store.updateTask(reviewer.id, {
      review_json: JSON.stringify({
        role: 'reviewer', review_of: target.id, state: 'pending_review'
      })
    });
    const author = seedTask(store, { id: 'task-author', agent: 'dsh', state: 'RUNNING' });

    const reviewerBridge = await manager.start({
      runId: 'run-reviewer', taskId: reviewer.id, agent: 'claude'
    });
    const { client, transport } = await connect(reviewerBridge);
    const verdict = parseToolResult(await client.callTool({
      name: 'run_review_submit',
      arguments: { verdict: 'approved', comment: 'looks good' }
    }));
    assert.equal(verdict.isError, false);
    assert.equal(verdict.body.target_task_id, target.id);
    assert.equal(verdict.body.verdict, 'approved');
    assert.equal(JSON.parse(store.getTask(target.id).review_json).state, 'approved');

    // A non-reviewer Run cannot submit a verdict even though it holds a valid
    // bridge token for its own task.
    const authorBridge = await manager.start({
      runId: 'run-author', taskId: author.id, agent: 'dsh'
    });
    const { client: authorClient, transport: authorTransport } = await connect(authorBridge);
    const refused = parseToolResult(await authorClient.callTool({
      name: 'run_review_submit', arguments: { verdict: 'approved' }
    }));
    assert.equal(refused.isError, true);
    assert.equal(refused.body.error, 'not_a_reviewer');

    await client.close();
    await authorClient.close();
    await transport.close?.();
    await authorTransport.close?.();
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: approval requests force the token agent and task id', async () => {
  const dir = tempDir('p35-approval-');
  const { store, manager, approvals } = setup(dir);
  try {
    const task = seedTask(store, { id: 'task-appr', agent: 'claude', state: 'RUNNING' });
    const bridge = await manager.start({ runId: 'run-appr', taskId: task.id, agent: 'claude' });
    const { client, transport } = await connect(bridge);

    const result = parseToolResult(await client.callTool({
      name: 'run_approval_request',
      arguments: {
        category: 'merge', action: 'merge the branch', reason: 'harvest', files: ['src/a.js']
      }
    }));
    assert.equal(result.isError, false);
    assert.equal(result.body.task_id, task.id);
    assert.equal(result.body.run_id, 'run-appr');
    assert.equal(approvals.calls.length, 1);
    assert.equal(approvals.calls[0].agent, 'claude');
    assert.equal(approvals.calls[0].task_id, task.id);

    const status = parseToolResult(await client.callTool({
      name: 'run_approval_status', arguments: {}
    }));
    assert.equal(status.isError, false);
    assert.equal(status.body.run_id, 'run-appr');

    const other = seedTask(store, { id: 'task-other-appr', agent: 'claude', state: 'RUNNING' });
    store.insertApproval({
      id: 'approval-other',
      thread_id: store.getThreadId(other.id),
      task_id: other.id,
      agent: 'claude',
      category: 'merge',
      action: 'x',
      command: null,
      files_json: '[]',
      reason: 'y',
      message_id: 'message-approval-other',
      response_message_id: null,
      status: 'pending',
      decision: null,
      error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      responded_at: null
    });
    const cross = parseToolResult(await client.callTool({
      name: 'run_approval_status', arguments: { approval_id: 'approval-other' }
    }));
    assert.equal(cross.isError, true);
    assert.equal(cross.body.error, 'run_scope_violation');

    await client.close();
    await transport.close?.();
  } finally {
    await manager.stopAll().catch(() => {});
    cleanup(dir, store);
  }
});

test('3.5: scheduler starts a bridge for a Run and tears it down when the Run ends', async () => {
  const dir = tempDir('p35-lifecycle-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const config = bridgeConfig(dir, { runBridgeEnabled: true });
    const contexts = {};
    scheduler = new Scheduler(store, config, {
      executors: {
        claude: {
          start(task, ctx) {
            contexts[task.id] = { task, ctx };
            return { pid: null, images: [], cancel: async () => ({ ok: true, method: 'no-pid' }) };
          }
        }
      }
    });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'bridge lifecycle', cwd: dir });
    const deadline = Date.now() + 3000;
    while (!contexts[created.task_id] && Date.now() < deadline) await wait(20);
    const started = contexts[created.task_id];
    assert.ok(started, 'executor started');

    const run = store.getLatestRunForTask(created.task_id);
    assert.ok(run, 'Run row exists');
    const bridge = scheduler.runBridge.get(run.run_id);
    assert.ok(bridge, 'manager holds the Run bridge');
    assert.equal(bridge.state, 'active');
    assert.match(started.task.bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(typeof started.task.bridge.token, 'string');

    const logs = store.getLogs(created.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /run bridge listening on 127\.0\.0\.1:\d+ run=/);
    assert.equal(logs.includes(started.task.bridge.token), false, 'token is never logged');

    // The bridge token really works while the Run is live.
    const raw = await rawPost(started.task.bridge.url, { token: started.task.bridge.token });
    assert.equal(raw.status, 200);

    started.ctx.setResult({ isError: false, text: 'done' });
    started.ctx.exit({ code: 0, signal: null });
    assert.equal(store.getTask(created.task_id).state, 'COMPLETED');

    const stopDeadline = Date.now() + 2000;
    while (scheduler.runBridge.get(run.run_id) && Date.now() < stopDeadline) await wait(20);
    assert.equal(scheduler.runBridge.get(run.run_id), null, 'bridge removed at Run end');
    await assert.rejects(rawPost(started.task.bridge.url, { token: started.task.bridge.token }));
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('3.5: the executor config carries the bridge as a second MCP server', () => {
  const dir = tempDir('p35-config-');
  try {
    const config = bridgeConfig(dir);
    const path = writeTaskMcpConfig(config, {
      agent: 'claude',
      taskId: 'task-config',
      token: 'engine-task-token',
      chatId: 'chat-1',
      bridge: { url: 'http://127.0.0.1:32123/mcp', token: 'bridge-token', run_id: 'run-1' }
    });
    assert.equal(path, join(taskConfigDir(config, 'task-config'), 'claude.json'));
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(Object.keys(doc.mcpServers).sort(), ['agent-workbench', 'workbench-run']);
    assert.equal(doc.mcpServers['workbench-run'].url, 'http://127.0.0.1:32123/mcp');
    assert.equal(doc.mcpServers['workbench-run'].headers.Authorization, 'Bearer bridge-token');
    assert.equal(doc.mcpServers['workbench-run']._workbench.run_id, 'run-1');
    assert.equal(doc.mcpServers['agent-workbench'].url, config.mcpUrl);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('3.5: schema v22 adds a reversible run_artifacts table', () => {
  const dir = tempDir('p35-schema-');
  let store = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    assert.ok(store.schemaVersion() >= 22);
    const table = store.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_artifacts'"
    ).get();
    assert.ok(table);
    const version = store.db.prepare(
      "SELECT inverse FROM schema_version WHERE version = 22"
    ).get();
    assert.match(version.inverse, /DROP TABLE IF EXISTS run_artifacts/);
  } finally {
    cleanup(dir, store);
  }
});