import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import { extractBearer } from './auth.js';
import { isLocalExecutorParticipant } from './agents.js';

// ---------------------------------------------------------------------------
// Phase 3.5 (Q16=B): per-Run MCP bridge.
//
// Each Run gets its own HTTP MCP endpoint on 127.0.0.1:0 with a freshly
// generated bearer token. The endpoint exposes only the six tools below, and
// every one of them is bound to the Run that owns the token: there is no
// task_id/run_id/chat_id parameter an agent could use to reach another Run.
// The server is torn down by the scheduler whenever the Run ends (success,
// failure, timeout, cancel, stop_unverified, engine shutdown); a token from a
// finished Run is revoked before the listener closes.
//
// Tokens live only in memory and in the platform's private per-task MCP config
// file. They are never written to the task row, the task timeline or a log
// line; logs name the run and the loopback port only.
// ---------------------------------------------------------------------------

const TOKEN_BYTES = 32;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ARTIFACT_BYTES = 256 * 1024;
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

const asText = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
});

// A bridge failure is a structured scope/protocol error, never a silent empty
// result. The body is machine-readable so a client can tell "forbidden" from
// "not found".
const asError = (code, status, message, extra = {}) => ({
  content: [{
    type: 'text',
    text: JSON.stringify({ error: code, status, message, ...extra })
  }],
  isError: true
});

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function sendJson(res, code, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('request body too large');
        error.code = 'body_too_large';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('invalid JSON body');
        error.code = 'parse_error';
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function normalizeArtifactName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || !ARTIFACT_NAME.test(name) || name === '.' || name === '..') {
    throw Object.assign(new Error('artifact name must match [A-Za-z0-9][A-Za-z0-9._-]*'), {
      code: 'invalid_artifact_name', status: 400
    });
  }
  return name;
}

// Only the Run's own task, its own Review verdict, its own artifacts and its
// own approval request/status are reachable. `record` is the authenticated
// bridge entry; callers cannot pass one in.
function registerBridgeTools(server, { record, manager }) {
  const store = manager.store;
  const scheduler = manager.scheduler;
  const approvals = () => scheduler?.approvals ?? null;

  const assertActive = () => {
    if (!manager.isActive(record)) {
      const error = new Error('this run bridge is no longer active');
      error.code = 'run_bridge_revoked';
      error.status = 401;
      throw error;
    }
  };

  // The only scope check that matters: every operation reconstructs the task
  // from the token's Run, and a caller-supplied id must equal it.
  const ownTask = (requested = null) => {
    assertActive();
    if (requested != null && String(requested) !== record.taskId) {
      const error = new Error(`this bridge is bound to task ${record.taskId}, not ${requested}`);
      error.code = 'run_scope_violation';
      error.status = 403;
      error.details = { run_id: record.runId, task_id: record.taskId };
      throw error;
    }
    const task = store.getTask(record.taskId);
    if (!task) {
      const error = new Error(`task not found: ${record.taskId}`);
      error.code = 'task_not_found';
      error.status = 404;
      throw error;
    }
    if (task.agent !== record.agent) {
      const error = new Error('token agent does not own this task');
      error.code = 'run_scope_violation';
      error.status = 403;
      throw error;
    }
    return task;
  };

  const failure = (error) => asError(
    error?.code ?? 'bridge_error',
    error?.status ?? 400,
    error?.message ?? String(error),
    error?.details ?? {}
  );

  server.registerTool('run_task_read', {
    description: 'Read this Run\'s own task: prompt, status, write range, dependencies, '
      + 'review state and Run outcome. There is no parameter to read another Run\'s task.',
    inputSchema: {
      task_id: z.string().optional().describe('Optional; must equal this Run\'s task id')
    }
  }, async ({ task_id } = {}) => {
    try {
      const task = ownTask(task_id);
      const payload = scheduler.statusPayload(task);
      return asText({
        task_id: payload.task_id,
        run_id: record.runId,
        agent: payload.agent,
        state: payload.state,
        process_state: payload.process_state,
        turn_state: payload.turn_state,
        blocker: payload.blocker,
        prompt: payload.prompt,
        cwd: payload.cwd,
        write_paths: payload.write_paths,
        depends_on: payload.depends_on,
        review: payload.review,
        chat_id: payload.chat_id,
        approval: payload.approval,
        summary: payload.summary,
        run: payload.run
      });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_review_submit', {
    description: 'Submit a structured review verdict for this Run. Only a reviewer task '
      + '(role=reviewer) can submit; the target is the task\'s recorded review_of.',
    inputSchema: {
      verdict: z.enum(['approved', 'changes_requested']).describe('Review verdict'),
      comment: z.string().max(20000).optional().describe('Optional verdict notes'),
      task_id: z.string().optional().describe('Optional; must equal this Run\'s task id')
    }
  }, async ({ verdict, comment, task_id } = {}) => {
    try {
      const task = ownTask(task_id);
      const result = scheduler.submitReview({
        taskId: task.id,
        verdict,
        comment: comment ?? null,
        submittedBy: `${record.agent}:bridge`
      });
      return asText({ ...result, run_id: record.runId });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_artifact_write', {
    description: 'Create or replace a named artifact for this Run. Content is stored '
      + 'with the Run; another Run can never read it.',
    inputSchema: {
      name: z.string().min(1).max(200).describe('Artifact name, e.g. review-findings.md'),
      content: z.string().max(MAX_ARTIFACT_BYTES).describe('Artifact body (UTF-8 text)'),
      mime_type: z.string().max(200).optional().describe('Optional MIME type')
    }
  }, async ({ name, content, mime_type } = {}) => {
    try {
      ownTask();
      const clean = normalizeArtifactName(name);
      if (typeof content !== 'string') {
        return asError('invalid_artifact_content', 400, 'content must be a string');
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_ARTIFACT_BYTES) {
        return asError('artifact_too_large', 413,
          `artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`);
      }
      const row = store.upsertRunArtifact({
        run_id: record.runId,
        task_id: record.taskId,
        name: clean,
        mime: mime_type ?? null,
        content
      });
      return asText({
        artifact_id: row.artifact_id,
        run_id: row.run_id,
        task_id: row.task_id,
        name: row.name,
        mime: row.mime,
        size_bytes: row.size_bytes,
        updated_at: row.updated_at
      });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_artifact_read', {
    description: 'Read one of this Run\'s artifacts by name or by artifact id. An '
      + 'artifact id owned by another Run is rejected explicitly.',
    inputSchema: {
      name: z.string().max(200).optional().describe('Artifact name'),
      artifact_id: z.string().optional().describe('Artifact id (must belong to this Run)')
    }
  }, async ({ name, artifact_id } = {}) => {
    try {
      ownTask();
      let row = null;
      if (artifact_id) {
        row = store.getRunArtifact(String(artifact_id));
        if (!row) return asError('artifact_not_found', 404, 'artifact not found');
        if (row.run_id !== record.runId) {
          return asError('run_scope_violation', 403,
            'this artifact belongs to another Run', { artifact_id });
        }
      } else if (name) {
        row = store.getRunArtifactByName(record.runId, normalizeArtifactName(name));
      } else {
        return asError('invalid_artifact_lookup', 400, 'name or artifact_id is required');
      }
      if (!row) return asError('artifact_not_found', 404, 'artifact not found');
      return asText({
        artifact_id: row.artifact_id,
        run_id: row.run_id,
        task_id: row.task_id,
        name: row.name,
        mime: row.mime,
        size_bytes: row.size_bytes,
        updated_at: row.updated_at,
        content: row.content
      });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_artifact_list', {
    description: 'List this Run\'s artifacts (name, size, mime) without their content.',
    inputSchema: {}
  }, async () => {
    try {
      ownTask();
      return asText({
        run_id: record.runId,
        artifacts: store.listRunArtifacts(record.runId)
      });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_approval_request', {
    description: 'Ask the user to approve a critical operation for this Run. The agent, '
      + 'task and chat are fixed by the bridge token; the request cannot name another task.',
    inputSchema: {
      category: z.enum(['merge', 'delete', 'dependencies']).describe('Critical operation category'),
      action: z.string().min(1).max(2000).describe('Who wants to do what'),
      reason: z.string().min(1).max(4000).describe('Why it is needed'),
      files: z.array(z.string()).max(100).optional().describe('Files affected'),
      command: z.string().max(4000).optional().describe('Exact command when known'),
      task: z.string().max(200).optional().describe('Short task label for the card')
    }
  }, async (args = {}) => {
    try {
      ownTask();
      const service = approvals();
      if (!service) return asError('approval_unavailable', 503, 'approval service is not wired');
      const result = await service.request({
        ...args,
        agent: record.agent,
        task_id: record.taskId
      });
      return asText({ ...result, run_id: record.runId });
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('run_approval_status', {
    description: 'Read the approval state for this Run\'s task, or one approval by id '
      + '(which must belong to this task).',
    inputSchema: {
      approval_id: z.string().optional().describe('Approval id; must belong to this Run\'s task')
    }
  }, async ({ approval_id } = {}) => {
    try {
      const task = ownTask();
      const service = approvals();
      if (!service) return asError('approval_unavailable', 503, 'approval service is not wired');
      if (approval_id) {
        const row = store.getApproval(String(approval_id));
        if (!row) return asError('approval_not_found', 404, 'approval not found');
        if (row.task_id !== task.id) {
          return asError('run_scope_violation', 403,
            'this approval belongs to another task', { approval_id });
        }
        return asText(service.describe(row));
      }
      return asText({
        run_id: record.runId,
        gate_enabled: Boolean(manager.config.agentApprovalGate),
        approval: service.describeForTask(task.id)
      });
    } catch (error) {
      return failure(error);
    }
  });
}

export class RunBridgeManager {
  constructor({ store, config, scheduler }) {
    this.store = store;
    this.config = config;
    this.scheduler = scheduler;
    this.entries = new Map();      // run_id -> record
    this.byTokenHash = new Map();  // sha256(token) -> record
  }

  isActive(record, now = Date.now()) {
    if (!record || record.state !== 'active') return false;
    if (Number.isFinite(record.expiresAt) && now >= record.expiresAt) return false;
    return true;
  }

  get(runId) {
    return this.entries.get(runId) ?? null;
  }

  get activeCount() {
    return [...this.entries.values()].filter((record) => this.isActive(record)).length;
  }

  // Returns the only copy of the plaintext token. The caller injects it into
  // the private per-task MCP config; the manager itself keeps a hash only.
  async start({ runId, taskId, agent, chatId = null, expiresAt = Date.now() + 60 * 60 * 1000 } = {}) {
    if (!runId) throw new Error('runId is required for a run bridge');
    if (!taskId) throw new Error('taskId is required for a run bridge');
    if (!isLocalExecutorParticipant(agent)) throw new Error(`unknown agent: ${agent}`);
    if (this.entries.has(runId)) await this.stop(runId);

    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const record = {
      runId,
      taskId,
      agent,
      chatId: chatId || null,
      tokenHash: hashToken(token),
      expiresAt: Number(expiresAt) || (Date.now() + 60 * 60 * 1000),
      state: 'active',
      createdAt: Date.now(),
      server: null,
      port: null,
      url: null,
      requestCount: 0
    };

    const server = http.createServer((req, res) => {
      this._handle(record, req, res).catch((error) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'bridge_internal_error' });
        } else {
          try { res.end(); } catch { /* connection already gone */ }
        }
        // Never include the token or the request body in the diagnostic.
        try {
          this.store.appendLog(taskId, 'system', `run bridge request failed: ${error.message}`);
        } catch { /* best effort */ }
      });
    });
    // Hard requirement: loopback only. `listen(0, '127.0.0.1')` makes the OS
    // assign an ephemeral port that is unreachable from another host.
    server.keepAliveTimeout = 5000;
    record.server = server;

    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(0, '127.0.0.1');
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('bridge listener has no port');
      record.port = address.port;
      record.url = `http://127.0.0.1:${address.port}/mcp`;
    } catch (error) {
      record.state = 'closed';
      try { server.close(); } catch { /* ignore */ }
      throw error;
    }

    this.entries.set(runId, record);
    this.byTokenHash.set(record.tokenHash, record);
    return Object.freeze({
      runId,
      taskId,
      url: record.url,
      port: record.port,
      token,
      expiresAt: record.expiresAt
    });
  }

  // Explicit revocation invalidates the token while leaving the listener in
  // place, which is what lets a test observe the documented 401 (a closed
  // socket would only prove "connection refused").
  revoke(runId) {
    const record = this.entries.get(runId);
    if (!record) return false;
    record.state = 'revoked';
    this.byTokenHash.delete(record.tokenHash);
    return true;
  }

  async stop(runId) {
    const record = this.entries.get(runId);
    if (!record) return false;
    record.state = 'closed';
    this.byTokenHash.delete(record.tokenHash);
    this.entries.delete(runId);
    const server = record.server;
    record.server = null;
    if (!server) return true;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.close(done);
      // Do not wait for an idle keep-alive socket held by a client.
      setTimeout(() => {
        try { server.closeAllConnections?.(); } catch { /* older Node */ }
        done();
      }, 250).unref();
    });
    return true;
  }

  async stopAll() {
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map((runId) => this.stop(runId)));
    return ids.length;
  }

  authenticate(token) {
    if (typeof token !== 'string' || token === '') return null;
    const record = this.byTokenHash.get(hashToken(token));
    if (!record) return null;
    if (!this.isActive(record)) {
      // Expired or revoked: forget the hash so it can never be looked up again.
      record.state = record.state === 'active' ? 'expired' : record.state;
      this.byTokenHash.delete(record.tokenHash);
      return null;
    }
    return record;
  }

  async _handle(record, req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    // No browser origin is ever allowed: the bridge is a native MCP client
    // surface, and refusing Origin avoids handing a web page a loopback tool
    // channel. No CORS headers are sent on any response.
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { error: 'cross_origin_forbidden' });
      return;
    }
    if (req.method !== 'POST') {
      // Stateless streamable HTTP: GET (SSE) and DELETE do not exist here.
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!this.isActive(record)) {
      sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
      return;
    }
    const credential = extractBearer(req);
    const authenticated = this.authenticate(credential);
    // Also require that the token maps to *this* listener: a token for Run A
    // presented to Run B's port is rejected even though it is a valid token.
    if (!authenticated || authenticated !== record) {
      sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      if (error.code === 'body_too_large') {
        sendJson(res, 413, { jsonrpc: '2.0', error: { code: -32600, message: 'body too large' }, id: null });
        return;
      }
      // MCP JSON-RPC parse error; structured, never a silent empty success.
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null });
      return;
    }
    if (body === undefined) {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'invalid request' }, id: null });
      return;
    }

    record.requestCount += 1;
    const mcp = new McpServer(
      { name: `agent-workbench-run-${record.agent}`, version: '0.1.0' },
      { capabilities: { logging: {} } }
    );
    registerBridgeTools(mcp, { record, manager: this });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      res.on('close', () => {
        try { transport.close(); } catch { /* ignore */ }
        try { mcp.close(); } catch { /* ignore */ }
      });
    } catch (error) {
      try { mcp.close(); } catch { /* ignore */ }
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
      }
    }
  }
}

export { ARTIFACT_NAME, MAX_ARTIFACT_BYTES };