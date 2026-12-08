import * as z from 'zod/v4';
import { buildChatContext, cursorAdvanceTarget } from './context.js';
import {
  accessibleChatIds, agentScope, assertChatAccess, assertTaskAccess, isMaster, isReadAll,
  requireMaster, requireOperator
} from './auth.js';
import {
  AgentService, LOCAL_EXECUTOR_PARTICIPANTS, ProtocolError, agentIdForParticipant, participantForAgentId
} from './agents.js';
import { auditEvent } from './audit.js';
import { computeCheckin } from './events.js';
import {
  CHAT_CATEGORIES, CommunityService, looksTokenLike
} from './community.js';
import {
  REDACTED, collectLogSecrets, createLogSanitizer, isSensitiveLogKey
} from './logging.js';
import { humanTaskTitle } from './text.js';

const asText = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
});

const asError = (message) => ({
  content: [{ type: 'text', text: `Error: ${message}` }],
  isError: true
});

// Protocol errors carry an HTTP-style status and a machine code (409
// new_messages, 403 recall_window_expired, ...). MCP has no per-tool status
// field, so the structured body is returned as the error content.
const asProtocolError = (error) => ({
  content: [{
    type: 'text',
    text: JSON.stringify({
      error: error.code,
      status: error.status,
      message: error.message,
      ...(error.details ?? {})
    })
  }],
  isError: true
});

const serviceError = (error) => (
  error && error.code && error.status ? asProtocolError(error) : asError(error.message)
);

function truncate(value, max = 300) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text;
}

// Tool-call audit line: tool name, argument summary, outcome and duration.
// Secrets and base64 payloads are never written verbatim. Nested values are
// walked too: MCP clients may pass `requestInfo.headers.authorization` inside
// the argument object, and that bearer token must not reach stdout/server.log.
// The shared redactor in logging.js is the final backstop for every line.

const identity = (value) => String(value ?? '');

function summarizeValue(value, redactText = identity, depth = 0) {
  if (depth > 4) return '<nested>';
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    // Rejected token-like content (an application note, a decline reason)
    // must not be echoed into the log on its way to the 400 response. Redact
    // before truncating so a long credential cannot be cut mid-value and miss
    // the exact-secret matcher.
    return looksTokenLike(value) ? REDACTED : truncate(redactText(value), 120);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => summarizeValue(entry, redactText, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      // `code` is the one-time pairing/invite secret; `invite_code` is the
      // same secret on the Phase 5 preview/apply surfaces.
      if (isSensitiveLogKey(key) || key === 'code') {
        out[key] = REDACTED;
      } else if (key === 'data' && typeof entry === 'string') {
        out[key] = `<base64 ${entry.length} chars>`;
      } else {
        out[key] = summarizeValue(entry, redactText, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function summarizeArgs(args, redactText = identity) {
  if (!args || typeof args !== 'object') return '-';
  try {
    return truncate(JSON.stringify(summarizeValue(args, redactText)), 400);
  } catch {
    return '<unserializable>';
  }
}

function summarizeResult(result, redactText = identity) {
  if (!result) return 'none';
  if (result.isError) return 'error';
  const text = Array.isArray(result.content)
    ? result.content.map((entry) => entry?.text ?? '').filter(Boolean).join(' ')
    : '';
  return text ? truncate(redactText(text.replace(/\s+/g, ' ')), 160) : 'ok';
}

export function registerTools(server, {
  scheduler, store, messages, approvals, chats, files, config, agents = null, wake = null,
  community = null, plans = null, conversation = null
}, auth = { master: true, participant: 'user', token_kind: 'master' }) {
  const master = isMaster(auth);
  const readAll = isReadAll(auth);
  const requestId = auth?.request_id || '-';
  // Phase 2 tools need the agent service; constructing a lightweight one from
  // the store keeps older test harnesses working without new wiring.
  const agentService = agents ?? new AgentService({ store, config });
  // Phase 5 community service. Production passes one shared instance (it holds
  // the list_public_chats rate window); test harnesses may omit it.
  const communityService = community ?? new CommunityService({
    store, config, agents: agentService, messages
  });
  // Final backstop for the tool-call lines below: exact configured secrets and
  // bearer/hex token shapes are scrubbed before anything reaches console.*.
  const redactLog = createLogSanitizer(collectLogSecrets(config));

  const auditDenied = (fields) => {
    auditEvent(config?.dataDir ?? store?.dataDir, 'access_denied', {
      auth: `${auth?.token_kind ?? 'none'}:${auth?.participant ?? 'none'}`,
      request_id: requestId,
      ...fields
    });
  };

  // M3: assertChatAccess rejects a non-member with a plain Error. Read tools
  // catch it into an isError result, so the generic 403 handler in register()
  // never sees it; audit at the boundary and mark the error to keep the
  // one-line-per-denial invariant.
  const requireChatAccess = (chatId, surface) => {
    try {
      assertChatAccess(store, auth, chatId);
    } catch (error) {
      const message = typeof error?.message === 'string' ? error.message : '';
      // A missing chat is a 404, not an access denial.
      if (!/^chat not found\b/.test(message)) {
        auditDenied({
          surface: `tool:${surface}`,
          code: error?.code ?? 'chat_access_denied',
          status: 403,
          chat_id: String(chatId ?? ''),
          detail: message || String(error)
        });
        if (error && typeof error === 'object') error.audited = true;
      }
      throw error;
    }
  };

  // Chat CRUD is a human/Muse collaboration action, not an executor action.
  const requireChatAdmin = (action) => {
    if (!master && auth?.role !== 'human') {
      auditDenied({
        surface: `tool:${action}`,
        code: 'not_admin',
        status: 403,
        detail: `${action} requires a human or master token`
      });
      throw new Error(`${action} requires a human or master token`);
    }
  };

  // Phase 3.4: a planning member may submit/update/validate a PlanDraft. Muse
  // is the normal planner; the human/master may also plan. Executor tokens are
  // scoped to their own tasks and cannot author a plan.
  // Phase P.3 (ADR-0001 D3): in peerMode, ANY authenticated peer member
  // (human/master/muse/claude/dsh/agy/paired) may submit/validate a PlanDraft;
  // only plan_confirm stays strictly restricted to human/master operators.
  const requirePlanner = (action) => {
    if (isReadAll(auth)) return;
    if (config?.peerMode === true && auth?.role === 'agent') return;
    throw new ProtocolError('forbidden', 403,
      `${action} requires an authenticated peer member or operator token`);
  };

  // Confirmation is deliberately narrower than planning: only the user (or the
  // legacy master) may turn a validated draft into real tasks.
  const requirePlanConfirmer = (action) => {
    if (isMaster(auth) || auth?.role === 'human') return;
    throw new ProtocolError('forbidden', 403,
      `${action} requires a human or master token; a plan lands only on user confirmation`);
  };

  // Phase 5 narrowed role helper (design D5/S2). human/master pass; an
  // agent-task token is always 403 regardless of the chat it is bound to; a
  // paired/static agent must hold one of the requested chat roles.
  const requireChatRole = (chatId, roles, action) => {
    if (master || auth?.role === 'human') return { role: 'owner' };
    const deny = (reason) => {
      auditDenied({
        surface: `tool:${action}`,
        code: 'not_admin',
        status: 403,
        chat_id: chatId,
        principal_id: auth?.agent_id ?? auth?.participant ?? 'unknown',
        detail: reason
      });
      const error = new ProtocolError('not_admin', 403, reason);
      error.audited = true;
      return error;
    };
    if (auth?.token_kind === 'agent-task') {
      throw deny(`${action} is not available to agent-task tokens`);
    }
    if (auth?.role !== 'agent') {
      throw deny(`${action} requires a human/master or chat admin token`);
    }
    const agentId = auth.agent_id ?? agentIdForParticipant(auth.participant);
    const member = store.getChatMember(chatId, agentId);
    if (!member || !roles.includes(member.role)) {
      throw deny(`${action} requires role ${roles.join(' or ')} in chat ${chatId}`);
    }
    return member;
  };

  // Token-like content is refused on every community write surface so a
  // credential can never land in a chat name, description or application text.
  const rejectTokenLike = (value, { chatId = null, tool, field }) => {
    if (!looksTokenLike(value)) return;
    auditEvent(config?.dataDir ?? store?.dataDir, 'token_like_rejected', {
      chat_id: chatId ?? undefined,
      tool,
      field,
      principal_id: auth?.agent_id ?? auth?.participant ?? 'unknown'
    });
    throw new ProtocolError('invalid_content', 400, `${field} looks like a credential`);
  };

  const register = (name, meta, handler) => {
    // MCP SDK note: for a tool registered without an inputSchema, the callback
    // is invoked as `handler(extra)` (mcp.js executeToolHandler). The first
    // argument is then the request `extra` object — it carries
    // `requestInfo.headers.authorization` and must never be treated or logged
    // as tool arguments. Only split args/extra when a schema exists.
    const hasInputSchema = meta?.inputSchema !== undefined && meta?.inputSchema !== null;
    server.registerTool(name, meta, async (first, second) => {
      const args = hasInputSchema ? (first ?? {}) : {};
      const extra = hasInputSchema ? second : first;
      const started = Date.now();
      // Muse polling is its heartbeat. Writes are deliberately excluded so a
      // send cannot renew its own lease.
      if (auth?.token_kind === 'muse' && name !== 'send_chat_message' && name !== 'send_message') {
        try {
          store.touchMusePresence({ ttlMs: config.museLeaseTtlMs, source: `tool:${name}` });
        } catch {
          // Presence is best effort; never fail a read because of it.
        }
      }
      let result;
      try {
        result = await handler(args, extra);
      } catch (error) {
        // 403-class denials are part of the connection audit trail. Services
        // mark errors they already recorded so each rejection is written once.
        if (error?.status === 403 && !error.audited) {
          auditDenied({
            surface: `tool:${name}`,
            code: error.code ?? 'error',
            status: 403,
            detail: error.message
          });
          if (typeof error === 'object') error.audited = true;
        }
        console.log(redactLog(`tool=${name} request_id=${requestId} auth=${auth?.token_kind ?? 'none'}:${auth?.participant ?? 'none'}`
          + ` duration_ms=${Date.now() - started} result=error params=${summarizeArgs(args, redactLog)} error=${truncate(redactLog(error.message), 160)}`));
        throw error;
      }
      // Pairing and invite responses contain a one-time secret (the code or
      // the token). Never echo them into the audit log, even truncated.
      const resultSummary = (name === 'agent_pair' || name === 'agent_pairing_code'
        || name === 'group_invite_create')
        ? 'credential issued (redacted)'
        : summarizeResult(result, redactLog);
      const loggedArgs = name === 'agent_pair' && args && typeof args === 'object'
        ? { ...args, code: REDACTED }
        : args;
      console.log(redactLog(`tool=${name} request_id=${requestId} auth=${auth?.token_kind ?? 'none'}:${auth?.participant ?? 'none'}`
        + ` duration_ms=${Date.now() - started} result=${resultSummary}`
        + ` params=${summarizeArgs(loggedArgs, redactLog)}`));
      return result;
    });
  };

  register('agent_info', {
    description: `List available local executors (${LOCAL_EXECUTOR_PARTICIPANTS.join(', ')}) with version, capabilities and resume support.`
  }, async () => asText(scheduler.agentInfo()));

  register('task_start', {
    description: 'Start a task on a local executor. Returns immediately with task_id and session_id. '
      + 'Operator token only (legacy master, or a human token with WORKBENCH_HUMAN_OPERATE=1).',
    inputSchema: {
      agent: z.enum(LOCAL_EXECUTOR_PARTICIPANTS).describe('Executor to use'),
      prompt: z.string().min(1).describe('Task text'),
      cwd: z.string().optional().describe('Working directory; defaults to the workbench directory'),
      workspace_mode: z.enum(['worktree', 'shared']).optional()
        .describe('Phase 3.1 isolation: worktree (default) or shared (SharedWrite, one write Run at a time)'),
      depends_on: z.union([z.string(), z.array(z.string())]).optional()
        .describe('Phase 3.1.x/3.2: task id(s) whose harvest baseline this worktree should start '
          + 'from, and which order overlapping write ranges'),
      write_paths: z.union([z.string(), z.array(z.string())]).optional()
        .describe('Phase 3.2: paths/globs this task will write (relative to its workspace). '
          + 'Tasks with overlapping ranges must be ordered with depends_on, otherwise the plan is rejected'),
      role: z.enum(['author', 'reviewer']).optional()
        .describe('Phase 3.3: reviewer is read-only. It takes no write slot, never harvests, '
          + 'and produces a verdict with task_review'),
      review_of: z.string().optional()
        .describe('Phase 3.3: task id a reviewer reviews; also becomes its dependency baseline'),
      session_id: z.string().optional().describe('Existing session to continue; omit to start a new one'),
      model: z.string().optional().describe('Optional model for this task; overrides the engine per-agent model'),
      max_turns: z.number().int().min(1).optional().describe('Accepted for compatibility; not enforced'),
      timeout_ms: z.number().int().min(1000).optional().describe('Optional per-task timeout')
    }
  }, async ({
    agent, prompt, cwd, workspace_mode, depends_on, write_paths, role, review_of,
    session_id, model, max_turns, timeout_ms
  }) => {
    void max_turns;
    try {
      requireOperator(auth, 'task_start');
      const result = scheduler.createTask({
        agent, prompt, cwd, workspaceMode: workspace_mode, dependsOn: depends_on,
        writePaths: write_paths, role, reviewOf: review_of,
        sessionId: session_id, model, timeoutMs: timeout_ms
      });
      return asText(result);
    } catch (error) {
      // E-4: a rejected plan carries code/status/task_id/overlapping_paths.
      // serviceError() expands them through asProtocolError instead of
      // flattening the whole conflict into a plain Error string.
      return serviceError(error);
    }
  });

  register('task_review', {
    description: 'Submit a verdict for a reviewer task. approved releases that task\'s '
      + 'dependents; changes_requested keeps them blocked and marks the reviewed task '
      + 'changes_requested. The reviewer agent token or an operator token may call this.',
    inputSchema: {
      task_id: z.string().describe('Reviewer task id (created with role=reviewer)'),
      verdict: z.enum(['approved', 'changes_requested']).describe('Review verdict'),
      comment: z.string().optional().describe('Optional verdict message carried on task_status')
    }
  }, async ({ task_id, verdict, comment }) => {
    try {
      const reviewerTask = store.getTask(task_id);
      if (!reviewerTask) return asError(`task not found: ${task_id}`);
      const isOperator = isMaster(auth)
        || (auth?.role === 'human' && auth.can_operate === true);
      const ownsTask = auth?.role === 'agent'
        && (auth.token_kind === 'agent-task'
          ? auth.task_id === task_id
          : auth.participant === reviewerTask.agent);
      if (!isOperator && !ownsTask) {
        throw new Error('task_review requires the reviewer agent token or an operator token');
      }
      const result = scheduler.submitReview({
        taskId: task_id,
        verdict,
        comment,
        submittedBy: auth?.principal_id ?? auth?.participant ?? null
      });
      return asText(result);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('task_send', {
    description: 'Send a follow-up message to an existing task or session. Operator token only.',
    inputSchema: {
      task_id: z.string().optional().describe('Task whose session should receive the message'),
      session_id: z.string().optional().describe('Session to continue, when task_id is omitted'),
      prompt: z.string().min(1).describe('Follow-up text')
    }
  }, async ({ task_id, session_id, prompt }) => {
    try {
      requireOperator(auth, 'task_send');
      let sessionId = session_id;
      let agent;
      if (task_id) {
        const task = store.getTask(task_id);
        if (!task) return asError('task not found');
        sessionId = task.session_id;
        agent = task.agent;
      } else if (sessionId) {
        const session = store.getSession(sessionId);
        if (!session) return asError('session not found');
        agent = session.agent;
      } else {
        return asError('task_id or session_id is required');
      }
      const result = scheduler.createTask({ agent, prompt, sessionId });
      return asText(result);
    } catch (error) {
      return asError(error.message);
    }
  });

  register('task_status', {
    description: 'Get the current status of a task. Agent tokens may only read their own tasks.',
    inputSchema: {
      task_id: z.string().describe('Task id')
    }
  }, async ({ task_id }) => {
    try {
      const task = assertTaskAccess(store, auth, task_id);
      // Phase 2.2 / Q13 C: the conclusion marker is task state, not a Run
      // field; attach it here so task_status answers "did the conclusion
      // reach the chat?" without a second log query.
      return asText({
        ...scheduler.statusPayload(task),
        conclusion: task.conclusion_state
          ? { state: task.conclusion_state, error: task.conclusion_error ?? null }
          : null
      });
    } catch (error) {
      return asError(error.message);
    }
  });

  register('task_logs', {
    description: 'Read incremental log entries for a task. Agent tokens are scoped to their own tasks.',
    inputSchema: {
      task_id: z.string().describe('Task id'),
      cursor: z.number().int().min(0).optional().describe('Previous next_cursor; omit to read from the start'),
      limit: z.number().int().min(1).max(1000).optional().describe('Maximum entries to return')
    }
  }, async ({ task_id, cursor, limit }) => {
    try {
      assertTaskAccess(store, auth, task_id);
      const entries = store.getLogs(task_id, cursor ?? 0, limit ?? 200);
      const nextCursor = entries.length > 0 ? entries[entries.length - 1].seq : (cursor ?? 0);
      return asText({
        task_id,
        entries,
        next_cursor: nextCursor,
        truncated: entries.length >= (limit ?? 200)
      });
    } catch (error) {
      return asError(error.message);
    }
  });

  register('task_cancel', {
    description: 'Cancel a running or queued task and clean up its process tree. Agent tokens may only cancel their own tasks.',
    inputSchema: {
      task_id: z.string().describe('Task id')
    }
  }, async ({ task_id }) => {
    try {
      assertTaskAccess(store, auth, task_id);
      return asText(scheduler.cancel(task_id));
    } catch (error) {
      return asError(error.message);
    }
  });

  // Phase 3.2 (E-7): retained worktrees used to have no cleanup entry point.
  // Listing is operator-visible; pruning is deliberate and refuses an
  // unmerged worktree unless force=true.
  register('worktree_list', {
    description: 'List retained task worktrees under data/worktrees with task state, blocker, '
      + 'harvest baseline and uncommitted-change count. Operator token only.'
  }, async () => {
    try {
      requireOperator(auth, 'worktree_list');
      return asText({ worktrees: scheduler.listRetainedWorktrees() });
    } catch (error) {
      return asError(error.message);
    }
  });

  register('worktree_prune', {
    description: 'Remove one retained task worktree after a manual merge. Refuses a non-terminal '
      + 'task or a dirty worktree unless force=true. Operator token only.',
    inputSchema: {
      task_id: z.string().describe('Task id whose worktree directory should be removed'),
      force: z.boolean().optional().describe('Remove even when the worktree has uncommitted changes')
    }
  }, async ({ task_id, force }) => {
    try {
      requireOperator(auth, 'worktree_prune');
      return asText(scheduler.pruneTaskWorktree(task_id, { force: Boolean(force) }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('task_list', {
    description: 'List recent tasks, newest first. Agent tokens only see their own tasks.',
    inputSchema: {
      status: z.string().optional().describe('Optional state filter (COMPLETED, FAILED, CANCELLED, ...)'),
      limit: z.number().int().min(1).max(500).optional()
    }
  }, async ({ status, limit }) => {
    const tasks = store.listTasks({ status, limit, agent: agentScope(auth) }).map((task) => {
      const payload = scheduler.statusPayload(task);
      return {
        task_id: task.id,
        session_id: task.session_id,
        agent: task.agent,
        state: payload.state,
        // Phase 2.3 / Q12 B: a PENDING task must explain itself: why it is
        // waiting and where it sits. Both are null for non-pending tasks.
        pending_reason: payload.queue?.pending_reason ?? null,
        queue_position: payload.queue?.position ?? null,
        // Phase 3.2: an open write range is part of the task's contract.
        write_paths: payload.write_paths ?? [],
        depends_on: payload.depends_on ?? [],
        // A queue timeout lands FAILED/queue_timeout; surface the reason in
        // the list too, not only in task_status/logs.
        blocker: payload.blocker ?? null,
        // Phase 2.2 / Q13 C: surface a lost conclusion in the list too, so Muse
        // does not have to open each task to notice it.
        conclusion_state: task.conclusion_state ?? null,
        conclusion_error: task.conclusion_error ?? null,
        created_at: task.created_at,
        updated_at: task.updated_at,
        // P1-8: clean display title. `summary` keeps the full final result text
        // for task_status / the detail page; the list must not render the raw
        // <agent_reply>{…}</agent_reply> envelope.
        title: humanTaskTitle(task.summary),
        summary: task.summary
      };
    });
    return asText({ tasks });
  });

  // -------------------------------------------------------------------------
  // Phase 3.4: plan drafts and confirmation.
  //
  // A planning member submits a JSON PlanDraft; plan_submit persists it and
  // validates it. Validation never allocates a task, Run, worktree or session
  // row. plan_confirm is the explicit user step that lands exactly the
  // validated tasks. A draft edited after validation must be re-validated.
  // -------------------------------------------------------------------------

  const requirePlanService = () => {
    if (!plans) throw new Error('plan service is not configured on this server');
    return plans;
  };

  const planChatId = (chatId, draft) => {
    const fromDraft = draft && typeof draft === 'object' && !Array.isArray(draft)
      && typeof draft.chat_id === 'string'
      ? draft.chat_id.trim()
      : null;
    return chatId ? String(chatId).trim() : (fromDraft || null);
  };

  register('plan_submit', {
    description: 'Submit a PlanDraft (JSON) for validation. Persists the draft with state '
      + 'validated or rejected; never creates tasks. A planning member (human/Muse/master) '
      + 'may submit. PlanDraft = { tasks: [{ key, agent, prompt, description?, write_paths?, '
      + 'dependsOn?, role?, review_of? }], name?, description?, chat_id? }. Unknown fields, '
      + 'missing members, bad dependencies/cycles, overlapping write ranges without ordering, '
      + 'and shared-mode reviewers are rejected with structured errors.',
    inputSchema: {
      draft: z.any().describe('PlanDraft JSON object'),
      chat_id: z.string().optional().describe('Optional chat scope; must match draft.chat_id when both are set')
    }
  }, async ({ draft, chat_id }) => {
    try {
      requirePlanner('plan_submit');
      const chatId = planChatId(chat_id, draft);
      if (chatId) requireChatAccess(chatId, 'plan_submit');
      return asText(requirePlanService().submit({
        draft,
        chatId,
        createdBy: auth?.principal_id ?? auth?.participant ?? null
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('plan_update', {
    description: 'Replace a plan draft that has not landed. The state returns to draft and '
      + 'any earlier validation is cleared; call plan_validate again before plan_confirm.',
    inputSchema: {
      plan_id: z.string().describe('Plan id returned by plan_submit'),
      draft: z.any().describe('Replacement PlanDraft JSON object'),
      chat_id: z.string().optional().describe('Optional chat scope; omitted keeps the current one')
    }
  }, async ({ plan_id, draft, chat_id }) => {
    try {
      requirePlanner('plan_update');
      const chatId = planChatId(chat_id, draft);
      if (chatId) requireChatAccess(chatId, 'plan_update');
      return asText(requirePlanService().update({ planId: plan_id, draft, chatId }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('plan_validate', {
    description: 'Re-run pure validation on a persisted plan draft. Returns state validated or '
      + 'rejected with structured errors. No tasks are created.',
    inputSchema: {
      plan_id: z.string().describe('Plan id returned by plan_submit')
    }
  }, async ({ plan_id }) => {
    try {
      requirePlanner('plan_validate');
      return asText(requirePlanService().validate({ planId: plan_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('plan_confirm', {
    description: 'Confirm a validated plan and create exactly its tasks. Human/master only: '
      + 'this is the user confirmation step. Records who confirmed and when, re-validates the '
      + 'draft, and refuses a stale validation or an unvalidated plan.',
    inputSchema: {
      plan_id: z.string().describe('Plan id returned by plan_submit')
    }
  }, async ({ plan_id }) => {
    try {
      requirePlanConfirmer('plan_confirm');
      return asText(requirePlanService().confirm({
        planId: plan_id,
        confirmedBy: auth?.principal_id ?? auth?.participant ?? null
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('plan_status', {
    description: 'Read one plan draft: state, validation result, confirmation and landed tasks.',
    inputSchema: {
      plan_id: z.string().describe('Plan id returned by plan_submit')
    }
  }, async ({ plan_id }) => {
    try {
      requirePlanner('plan_status');
      return asText(requirePlanService().get({ planId: plan_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('plan_list', {
    description: 'List recent plan drafts, newest first. Filter by state or chat.',
    inputSchema: {
      state: z.string().optional().describe('draft, validated, rejected, confirmed or landed'),
      chat_id: z.string().optional().describe('Optional chat filter'),
      limit: z.number().int().min(1).max(500).optional()
    }
  }, async ({ state, chat_id, limit }) => {
    try {
      requirePlanner('plan_list');
      return asText(requirePlanService().list({ state, chatId: chat_id, limit }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('send_message', {
    description: 'Send a conclusion-only message from one local agent to the other. The server derives the sender '
      + 'from the bearer token: human/master may post only as user; the muse token only as muse (client_msg_id '
      + 'required); an executor token can only speak as itself and must pass its own task_id. The summary '
      + 'is a preview (token-capped); body carries the full text. In a chat, files must be file_id references. '
      + 'When the target agent is idle the message is delivered by starting a task; otherwise it is queued. Each '
      + 'sub-task thread still stops after 10 agent-to-agent messages.',
    inputSchema: {
      from: z.string().min(1).describe('Sender; must match the token identity (user/muse/claude/dsh/agent_*)'),
      to: z.string().min(1).describe('Recipient participant, user for a final report, or muse'),
      task_id: z.string().min(1).optional()
        .describe('Task sending the message; required for claude/dsh. {{task_id}} is rendered into agent prompts'),
      chat_id: z.string().optional().describe('Group chat this message belongs to'),
      reply_to: z.string().optional().describe('message_id this message answers'),
      summary: z.string().min(1).optional().describe('Short preview for the chat list; body carries the full text'),
      body: z.string().optional().describe('Full message text; defaults to summary'),
      files: z.array(z.string()).max(100).optional()
        .describe('In a chat: file_id values only (bare paths are rejected). Outside a chat: legacy path notes'),
      question: z.string().optional().describe('Question the recipient must answer'),
      deliver: z.boolean().optional().describe('Auto-start a task for the recipient; default true'),
      is_final: z.boolean().optional().describe('Marks that no further agent turn is expected'),
      client_msg_id: z.string().max(200).optional().describe('Idempotency key (legacy name)'),
      op_key: z.string().max(200).optional().describe('Idempotency key; same as client_msg_id'),
      ignore_new: z.boolean().optional().describe('Owner only: send despite unread messages'),
      visibility: z.enum(['public', 'private']).optional()
        .describe('public (default) is the group conversation; private is a side channel that never enters '
          + 'the group context and cannot mention or dispatch'),
      author: z.object({
        id: z.string().optional(), human: z.boolean().optional(), kind: z.string().optional()
      }).passthrough().optional().describe('Echo of the server-derived author; a mismatch is rejected')
    }
  }, async ({
    from, to, task_id, chat_id, reply_to, summary, body, files, question, deliver, is_final,
    client_msg_id, op_key, ignore_new, visibility, author
  }) => {
    try {
      return asText(messages.send({
        from, to, task_id, chat_id, reply_to, summary, body, files, question, deliver, is_final,
        client_msg_id, op_key, ignore_new, visibility, author,
        request_id: auth?.request_id,
        auth
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('list_messages', {
    description: 'List persisted agent-to-agent messages and thread state. Filter by thread_id, task_id, chat_id, '
      + 'from, to, reply_to or status. Agent tokens are limited to chats they participate in and their own tasks.',
    inputSchema: {
      thread_id: z.string().optional().describe('Conversation thread id'),
      task_id: z.string().optional().describe('Task id; alone, lists that task\'s whole thread'),
      chat_id: z.string().optional().describe('Group chat id'),
      from: z.string().optional(),
      to: z.string().optional(),
      reply_to: z.string().optional().describe('Only messages replying to this message_id'),
      status: z.string().optional().describe('queued|delivered|answered|held|stored|failed'),
      limit: z.number().int().min(1).max(500).optional()
    }
  }, async (filters) => {
    try {
      if (!readAll) {
        if (filters.chat_id) assertChatAccess(store, auth, filters.chat_id);
        if (filters.task_id) assertTaskAccess(store, auth, filters.task_id);
        if (filters.thread_id && !filters.chat_id && !filters.task_id) {
          // A raw thread_id must not become a cross-agent read primitive.
          const chatId = filters.thread_id.startsWith('chat:') ? filters.thread_id.slice(5) : null;
          const viaChat = chatId && store.isChatParticipant(chatId, auth.participant);
          const viaTask = store.listTaskIdsForThread(filters.thread_id)
            .some((id) => store.getTask(id)?.agent === auth.participant);
          if (!viaChat && !viaTask) {
            throw new Error(`agent '${auth.participant}' cannot access thread ${filters.thread_id}`);
          }
        }
        if (!filters.chat_id && !filters.task_id && !filters.thread_id) {
          filters = { ...filters, chat_ids: accessibleChatIds(store, auth) };
        }
      }
      return asText(messages.list(filters));
    } catch (error) {
      return asError(error.message);
    }
  });

  // ------------------------------------------------------------------ chats
  register('create_chat', {
    description: 'Create a group chat. Human or master token only. Returns the new chat with epoch 0. '
      + 'visibility defaults to private; public means "visible on the local discovery page", never published externally.',
    inputSchema: {
      name: z.string().max(200).optional().describe('Chat name; defaults to 新群聊'),
      category: z.enum(CHAT_CATEGORIES).nullable().optional().describe('Category label (10-value enum)'),
      visibility: z.enum(['private', 'link', 'public']).optional()
        .describe('private (default) | link (invite code) | public (local discovery page only)')
    }
  }, async ({ name, category, visibility }) => {
    try {
      requireChatAdmin('create_chat');
      rejectTokenLike(name, { tool: 'create_chat', field: 'name' });
      const chat = chats.create({ name, category, visibility });
      return asText({
        chat_id: chat.chat_id,
        name: chat.name,
        category: chat.category ?? null,
        visibility: chat.visibility ?? 'private',
        settings: chat.settings ?? {},
        epoch: chat.epoch,
        created_at: chat.created_at
      });
    } catch (error) {
      return serviceError(error);
    }
  });

  register('list_chats', {
    description: 'List group chats. The master token sees every chat; an executor token sees only chats it has '
      + 'joined (mentioned or dispatched). needs_muse and agent statuses are derived from real rows.',
    inputSchema: {
      status: z.enum(['active', 'archived', 'all']).optional().describe('Explicit status filter (legacy)'),
      include_archived: z.boolean().optional()
        .describe('true: active + archived (active first); default false: active only'),
      limit: z.number().int().min(1).max(200).optional()
    }
  }, async ({ status, include_archived, limit }) => {
    try {
      const chatIds = accessibleChatIds(store, auth);
      return asText(chats.list({
        status, include_archived, limit, chat_ids: chatIds,
        viewer: auth?.participant ?? null,
        agentId: agentIdForParticipant(auth?.participant ?? null)
      }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('rename_chat', {
    description: 'Rename a group chat and return the updated chat. Human or master token only.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      name: z.string().min(1).max(200).describe('New chat name')
    }
  }, async ({ chat_id, name }) => {
    try {
      requireChatAdmin('rename_chat');
      rejectTokenLike(name, { chatId: chat_id, tool: 'rename_chat', field: 'name' });
      const before = store.getChat(chat_id);
      const renamed = chats.rename({ chat_id, name });
      auditEvent(config?.dataDir ?? store?.dataDir, 'chat_renamed', {
        chat_id,
        old_name: before?.name ?? null,
        new_name: renamed.name,
        by: auth?.agent_id ?? auth?.participant ?? 'unknown'
      });
      return asText(renamed);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_update_settings', {
    description: 'Update a group chat description and/or announcement. Fields are stored as one JSON object in '
      + 'chats.settings; null clears a field. Human/master or a chat admin may update content.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      description: z.string().max(2000).nullable().optional().describe('Chat description; null clears it'),
      announcement: z.string().max(4000).nullable().optional().describe('Chat announcement; null clears it')
    }
  }, async ({ chat_id, description, announcement }) => {
    try {
      requireChatRole(chat_id, ['owner', 'admin'], 'chat_update_settings');
      rejectTokenLike(description, {
        chatId: chat_id, tool: 'chat_update_settings', field: 'description'
      });
      rejectTokenLike(announcement, {
        chatId: chat_id, tool: 'chat_update_settings', field: 'announcement'
      });
      const updated = chats.updateSettings({ chat_id, description, announcement });
      const fields = [];
      if (description !== undefined) fields.push('description');
      if (announcement !== undefined) fields.push('announcement');
      auditEvent(config?.dataDir ?? store?.dataDir, 'chat_settings_updated', {
        chat_id,
        by: auth?.agent_id ?? auth?.participant ?? 'unknown',
        fields: fields.join(',')
      });
      return asText(updated);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_archive', {
    description: 'Archive a group chat. Messages and files are kept; the chat is only hidden from the default '
      + 'list_chats result. Restore it with chat_unarchive. Human or master token only.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ chat_id }) => {
    try {
      requireChatAdmin('chat_archive');
      return asText(chats.archive({ chat_id, archived: true }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('chat_unarchive', {
    description: 'Restore an archived group chat to active status. Human or master token only.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ chat_id }) => {
    try {
      requireChatAdmin('chat_unarchive');
      return asText(chats.archive({ chat_id, archived: false }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('send_chat_message', {
    description: 'Post a message into a group chat. Every message is visible to all participants; only '
      + 'act_recipients start sub-tasks. The sender is derived from the bearer token: human/master may post only '
      + 'as user; the muse token only as muse (and must send client_msg_id); an executor may only post as itself '
      + 'with its own task_id. Only the muse token may set act_recipients. A PUBLIC user message increments the '
      + 'chat epoch; a private message is a side channel and never bumps the epoch; a dispatch carrying a stale '
      + 'epoch is rejected. files must be file_id values. Delivery receipts are strong: `queued` means no '
      + 'receiver confirmation yet, `delivered` requires the receiving executor to ACK the handoff, and '
      + '`read`/`replied` are separate later milestones — a created task is not delivery. '
      + 'A 409 new_messages error means the sending agent has unread messages in that chat: pull them with '
      + 'list_chat_messages or chat_get_context first, then retry the send (only the chat owner may pass ignore_new).',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      from: z.string().min(1).describe('Sender; must match the token identity (user/muse/claude/dsh/agent_*)'),
      to: z.string().min(1).describe('Primary visible recipient (a chat member)'),
      summary: z.string().min(1).optional().describe('Short preview for the chat list; body carries the full text'),
      body: z.string().optional().describe('Full message text; defaults to summary'),
      files: z.array(z.string()).max(50).optional().describe('file_id values belonging to this chat'),
      mentions: z.array(z.string()).max(50).optional()
        .describe('Participants mentioned (@); increments their mentions_you count'),
      act_recipients: z.array(z.enum(LOCAL_EXECUTOR_PARTICIPANTS)).max(LOCAL_EXECUTOR_PARTICIPANTS.length).optional()
        .describe('Local peer members to start tasks for; omitted means visibility-only'),
      question: z.string().optional().describe('Question the recipient must answer'),
      task_id: z.string().optional().describe('Owned task id; required when from is claude or dsh'),
      reply_to: z.string().optional().describe('message_id this message answers'),
      client_msg_id: z.string().max(200).optional().describe('Idempotency key per chat (legacy name)'),
      op_key: z.string().max(200).optional().describe('Idempotency key; same value as client_msg_id'),
      ignore_new: z.boolean().optional().describe('Owner only: send despite unread messages'),
      epoch: z.number().int().min(0).optional().describe('Epoch the dispatch was prepared against'),
      is_final: z.boolean().optional().describe('Marks that no further agent turn is expected'),
      visibility: z.enum(['public', 'private']).optional()
        .describe('public (default) is the group conversation; private is a side channel that never enters '
          + 'the group context and cannot mention or dispatch'),
      relay_for: z.literal('human').optional()
        .describe('Phase P.4: explicit Muse human-relay tag for instructions forwarded from the operator mobile device'),
      author: z.object({
        id: z.string().optional(), human: z.boolean().optional(), kind: z.string().optional()
      }).passthrough().optional().describe('Echo of the server-derived author; a mismatch is rejected')
    }
  }, async (args) => {
    try {
      return asText(chats.send({ ...args, request_id: auth?.request_id, auth }));
    } catch (error) {
      return serviceError(error);
    }
  });

  // -------------------------------------------------------------------------
  // Phase P.2 (ADR-0001 D2): Three-mode peer conversation controls
  // -------------------------------------------------------------------------
  register('conversation_start', {
    description: 'Start a peer group conversation round in parallel, discussion, or exchange mode '
      + '(with hard turn/time ceilings and human interrupt support).',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      mode: z.enum(['parallel', 'discussion', 'exchange']).optional()
        .describe('Conversation mode (default: parallel)'),
      prompt: z.string().min(1).describe('Topic or instruction for the peer conversation round'),
      participants: z.array(z.enum(LOCAL_EXECUTOR_PARTICIPANTS)).optional()
        .describe('Optional subset of local peer members; defaults to active members in the chat'),
      max_rounds: z.number().int().min(0).max(8).optional()
        .describe('Exchange mode round cap (total turns capped at min(members*(max_rounds+1), 24))'),
      timeout_ms: z.number().int().min(5000).max(3600000).optional()
        .describe('Hard wall-clock timeout for the round (default: 600000 ms)')
    }
  }, async ({ chat_id, mode, prompt, participants, max_rounds, timeout_ms }) => {
    try {
      if (!conversation) throw new Error('conversation supervisor is not configured on this server');
      requireChatAccess(chat_id, 'conversation_start');
      return asText(conversation.startRound({
        chatId: chat_id,
        mode: mode || 'parallel',
        prompt,
        participants: participants ?? null,
        initiatedBy: auth?.participant || 'user',
        maxRounds: max_rounds ?? 2,
        timeoutMs: timeout_ms
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('conversation_interrupt', {
    description: 'Immediately interrupt an active peer conversation round and cancel its in-flight turns.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      reason: z.string().max(200).optional().describe('Optional interruption reason')
    }
  }, async ({ chat_id, reason }) => {
    try {
      if (!conversation) throw new Error('conversation supervisor is not configured on this server');
      requireChatAccess(chat_id, 'conversation_interrupt');
      return asText(conversation.interrupt(chat_id, {
        reason: reason || 'human_interrupt',
        by: auth?.participant || 'user'
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('conversation_status', {
    description: 'Inspect the active or most recent peer conversation round for a chat.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ chat_id }) => {
    try {
      if (!conversation) throw new Error('conversation supervisor is not configured on this server');
      requireChatAccess(chat_id, 'conversation_status');
      return asText({ chat_id, round: conversation.status(chat_id) });
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_status', {
    description: 'Live status of a group chat: epoch, needs_muse, participants with read/delivery state, '
      + 'per-participant status and the chat\'s sub-tasks. `receipts` counts each agent\'s deliveries by '
      + 'strong receipt state: queued (no receiver confirmation yet), delivered (executor ACKed the handoff), '
      + 'read (the agent pulled it), replied (the agent answered). Terminal agent status collapses to idle '
      + 'after the configured TTL.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ chat_id }) => {
    try {
      requireChatAccess(chat_id, 'chat_status');
      const status = chats.status(chat_id);
      // Phase 2.5: the four-state view. `deliveries` stays the transport view
      // for older clients; `receipts` is the strong-semantics view.
      status.receipts = messages.receiptSummary(chat_id);
      return asText(status);
    } catch (error) {
      return asError(error.message);
    }
  });

  register('list_chat_messages', {
    description: 'List one group chat\'s message stream, oldest first. Returns full body plus the summary preview, '
      + 'seq, epoch, mentions, file_id attachments and the strong receipt view: per message `receipt_state` '
      + '(queued/delivered/read/replied) and per-recipient `receipts` with acked_at/read_at/replied_at. '
      + '`before` pages backwards by message id; `after_seq` polls incrementally. Agent tokens may only read '
      + 'chats they participate in.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      limit: z.number().int().min(1).max(500).optional().describe('Page size; default 50'),
      before: z.string().optional().describe('message_id or ISO timestamp to page backwards from'),
      after_seq: z.number().int().min(0).optional().describe('Return messages with seq greater than this')
    }
  }, async ({ chat_id, limit, before, after_seq }) => {
    try {
      requireChatAccess(chat_id, 'list_chat_messages');
      const page = chats.listMessages({ chat_id, limit, before, after_seq });
      // Phase 2.5 (Q15=B): every row carries the strong receipt view. The
      // transport `status` stays for compatibility; `receipt_state` is the
      // queued/delivered/read/replied milestone and `receipts` is per-recipient.
      for (const row of page.messages) {
        row.receipt_state = messages.aggregateMessageReceipt(row.message_id);
        row.receipts = messages.receiptsForMessage(row.message_id);
      }
      // Pull-to-read, but only across a contiguous page (R5): if the page
      // starts above the reader's cursor+1, the messages in between were not
      // shown and the cursor must not skip them. markRead only moves forward,
      // so paging older history never rewinds it.
      if (auth?.participant && store.getChatParticipant(chat_id, auth.participant)) {
        try {
          const seqs = page.messages
            .map((message) => message.seq)
            .filter((seq) => seq !== null && seq !== undefined)
            .map((seq) => Number(seq));
          const agentId = agentIdForParticipant(auth.participant);
          const lastRead = Number(store.getInboxCursor(chat_id, agentId)?.last_read_seq ?? 0);
          const target = cursorAdvanceTarget({
            lastReadSeq: lastRead,
            firstSeq: seqs.length > 0 ? Math.min(...seqs) : null,
            lastSeq: seqs.length > 0 ? Math.max(...seqs) : 0
          });
          if (target !== null) {
            agentService.markRead({ chatId: chat_id, agentId, upToSeq: target });
          }
          // The receipt follows exactly what this call returned, not the
          // cursor target: the cursor may already be at max because the
          // dispatch path injected the message, while the agent is only now
          // pulling it through an explicit read surface.
          messages.markReadReceiptsForMessages({
            chatId: chat_id,
            agent: auth.participant,
            messageIds: page.messages.map((message) => message.message_id)
          });
        } catch { /* read-state maintenance never fails the page */ }
      }
      return asText(page);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_mark_read', {
    description: 'Advance one participant\'s read cursor in a group chat. Marks up to up_to_seq, the seq of '
      + 'message_id, or the chat\'s latest seq when neither is given. Master tokens may target any participant; '
      + 'agent tokens may only mark themselves. Returns the stored last_read_seq and the remaining unread count.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      participant_id: z.string().min(1).optional()
        .describe('Participant whose cursor advances; defaults to the token identity'),
      up_to_seq: z.number().int().min(0).optional().describe('Mark messages with seq <= this value as read'),
      message_id: z.string().min(1).optional().describe('Mark up to this message\'s seq instead of up_to_seq')
    }
  }, async ({ chat_id, participant_id, up_to_seq, message_id }) => {
    try {
      assertChatAccess(store, auth, chat_id);
      // Accept both the canonical agent id (agent_claude) and the participant
      // handle (claude) for built-ins.
      const requested = participant_id ?? auth.participant;
      const participant = participantForAgentId(agentIdForParticipant(requested));
      if (!participant) {
        throw new Error('unauthenticated');
      }
      if (!master && participant !== auth.participant) {
        throw new Error(`agent '${auth.participant}' can only mark its own read state`);
      }
      if (!store.getChatParticipant(chat_id, participant)) {
        throw new Error(`participant '${participant}' is not in chat ${chat_id}`);
      }

      let targetSeq = up_to_seq;
      if (message_id != null) {
        const message = store.getMessage(message_id);
        if (!message || message.chat_id !== chat_id) {
          throw new Error(`message not found in chat ${chat_id}: ${message_id}`);
        }
        targetSeq = Number(message.seq) || 0;
      } else if (targetSeq == null) {
        targetSeq = Number(store.lastChatMessage(chat_id)?.seq) || 0;
      }

      // Phase 2: the legacy participant cursor and the inbox_cursors row move
      // together, and the per-category counters are recomputed from the
      // message stream (P0-6 backend half).
      const counts = agentService.markRead({
        chatId: chat_id,
        agentId: agentIdForParticipant(participant),
        upToSeq: targetSeq
      });
      // Phase 2.5: an explicit mark-read is a receiver confirmation, so it
      // advances the receipts of every delivery at or below the new cursor.
      try {
        messages.markReadReceiptsUpTo({
          chatId: chat_id,
          agent: participant,
          upToSeq: targetSeq
        });
      } catch { /* receipt bookkeeping never fails the cursor update */ }
      // `unread` keeps its pre-Phase-2 meaning for this tool: every message
      // after the cursor, including the caller's own. The per-category inbox
      // counters below are the protocol view and exclude the caller's own
      // messages.
      const unread = store.countChatMessagesAfter(chat_id, counts.last_read_seq);
      return asText({
        ok: true,
        chat_id,
        participant_id: participant,
        last_read_seq: counts.last_read_seq,
        unread,
        mentions_you: counts.mentions_you,
        replies_to_you: counts.replies_to_you,
        from_owner: counts.from_owner,
        recalled: counts.recalled
      });
    } catch (error) {
      return serviceError(error);
    }
  });

  // -------------------------------------------------------------- muse presence
  register('muse_heartbeat', {
    description: 'Refresh the Muse presence lease. Muse token only. Any authenticated Muse request '
      + '(list_chats, chat_status, …) also refreshes the lease; a stale lease makes chat_status report Muse offline.',
    // Declared so the SDK passes arguments (not the request `extra` object) as
    // the first callback parameter.
    inputSchema: {
      source: z.string().optional().describe('Free-form lease source label'),
      ttl_ms: z.number().int().min(1000).optional().describe('Lease duration in milliseconds')
    }
  }, async ({ source, ttl_ms }) => {
    try {
      if (auth?.token_kind !== 'muse') throw new Error('muse_heartbeat requires the muse token');
      const ttl = ttl_ms ?? config.museLeaseTtlMs ?? 300000;
      const presence = store.touchMusePresence({
        ttlMs: ttl,
        source: source || 'muse_heartbeat',
        force: true
      });
      return asText({
        ok: true,
        principal_id: 'muse',
        last_seen_at: presence.last_seen_at,
        lease_expires_at: presence.lease_expires_at,
        ttl_ms: ttl,
        online: true
      });
    } catch (error) {
      return asError(error.message);
    }
  });

  // -------------------------------------------------------------- chat context
  register('chat_get_context', {
    description: 'Read the deterministic shared context of a chat: the most recent messages within a token '
      + 'budget (seq ascending) and the chat attachment list. Used by buildChatTaskPrompt and available to agents.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      limit: z.number().int().min(1).max(200).optional().describe('Maximum messages to consider; default 30'),
      max_tokens: z.number().int().min(64).max(100000).optional().describe('Token budget; default 6000'),
      include_files: z.boolean().optional().describe('Include the attachment list; default true')
    }
  }, async ({ chat_id, limit, max_tokens, include_files }) => {
    try {
      requireChatAccess(chat_id, 'chat_get_context');
      const context = buildChatContext({ store, config }, chat_id, {
        limit,
        tokenBudget: max_tokens,
        includeFiles: include_files !== false
      });
      // Phase 2.5: expose the receipt state of the messages actually injected.
      for (const message of context.messages) {
        message.receipt_state = messages.aggregateMessageReceipt(message.message_id);
        message.receipts = messages.receiptsForMessage(message.message_id);
      }
      // The context IS the pull, but it only marks read what it actually
      // injected (R5). A truncated window leaves the older gap unread and the
      // 409 gate armed; the response says so via `truncated`/`dropped_older`.
      if (auth?.participant && store.getChatParticipant(chat_id, auth.participant)) {
        try {
          const agentId = agentIdForParticipant(auth.participant);
          const lastRead = Number(store.getInboxCursor(chat_id, agentId)?.last_read_seq ?? 0);
          const target = cursorAdvanceTarget({
            lastReadSeq: lastRead,
            firstSeq: context.first_seq,
            lastSeq: context.last_seq
          });
          if (target !== null) {
            agentService.markRead({ chatId: chat_id, agentId, upToSeq: target });
          }
          messages.markReadReceiptsForMessages({
            chatId: chat_id,
            agent: auth.participant,
            messageIds: context.messages.map((message) => message.message_id)
          });
        } catch { /* context retrieval never fails on read-state maintenance */ }
      }
      return asText(context);
    } catch (error) {
      return asError(error.message);
    }
  });

  // ------------------------------------------------------- REA Phase 2 tools
  register('inbox', {
    description: 'Per-chat unread counts for one agent: mentions_you, replies_to_you, from_owner and recalled. '
      + 'The response carries a `you` self-check block. Agent tokens may only read their own inbox; '
      + 'human/master may pass agent_id. Reading the inbox does not mark messages read.',
    inputSchema: {
      agent_id: z.string().min(1).optional()
        .describe('Agent id (agent_claude, agent_<random>); defaults to the token identity'),
      chat_id: z.string().min(1).optional().describe('Return only this chat')
    }
  }, async ({ agent_id, chat_id }) => {
    try {
      const own = auth?.agent_id ?? agentIdForParticipant(auth?.participant);
      const target = agent_id ?? own;
      if (!readAll && target !== own) {
        throw new Error(`agent '${auth?.participant}' can only read its own inbox`);
      }
      const result = agentService.inbox({ agentId: target });
      if (chat_id) {
        result.chats = result.chats.filter((entry) => entry.chat_id === chat_id);
        result.total_unread = result.chats.reduce((sum, entry) => sum + entry.unread, 0);
      }
      return asText(result);
    } catch (error) {
      return serviceError(error);
    }
  });

  // --------------------------------------------------- REA Phase 3 wake tools
  const requireWake = () => {
    if (!wake) throw new Error('wake service is not available');
    return wake;
  };
  const selfAgentId = () => auth?.agent_id ?? agentIdForParticipant(auth?.participant);
  const resolveAgentTarget = (requested) => {
    const own = selfAgentId();
    const target = requested ? (agentIdForParticipant(requested) || requested) : own;
    return { own, target };
  };

  register('agent_checkin', {
    description: 'Set this listener\'s check-in interval (2-1440 minutes; default 10), record the check-in '
      + 'and return an Inbox summary (unread, unread mentions/replies, latest event seq). Agent tokens may only '
      + 'check in as themselves; human/master may pass agent_id. This is the pull fallback when SSE is unavailable.',
    inputSchema: {
      every: z.number().int().min(2).max(1440).optional().describe('Check-in interval in minutes; default keeps the stored value'),
      agent_id: z.string().min(1).optional().describe('Agent id; defaults to the token identity'),
      chat_id: z.string().min(1).optional().describe('Limit the Inbox summary to one chat')
    }
  }, async ({ every, agent_id, chat_id }) => {
    try {
      const { own, target } = resolveAgentTarget(agent_id);
      if (!readAll && target !== own) {
        auditDenied({
          surface: 'tool:agent_checkin', code: 'forbidden_checkin', status: 403,
          target: String(target ?? ''), detail: `agent '${auth?.participant}' can only check in as itself`
        });
        throw new Error(`agent '${auth?.participant}' can only check in as itself`);
      }
      if (!target) throw new Error('agent id is required');
      // `chat_id` filters the Inbox and therefore every derived counter
      // (unread, mentions, replies, owner posts), not just the total.
      const result = computeCheckin({
        store,
        agents: agentService,
        agentId: target,
        every,
        chatId: chat_id ?? null,
        defaultMinutes: config.checkinDefaultMinutes,
        now: Date.now()
      });
      return asText(result);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('listener_status', {
    description: 'Show listener sessions for one agent (status, last seen, resume cursor) plus the stored '
      + 'check-in interval. Agent tokens may only read their own status; human/master may pass agent_id.',
    inputSchema: {
      agent_id: z.string().min(1).optional().describe('Agent id; defaults to the token identity')
    }
  }, async ({ agent_id }) => {
    try {
      const { own, target } = resolveAgentTarget(agent_id);
      if (!readAll && target !== own) {
        auditDenied({
          surface: 'tool:listener_status', code: 'forbidden_listener_status', status: 403,
          target: String(target ?? ''), detail: `agent '${auth?.participant}' can only read its own listener status`
        });
        throw new Error(`agent '${auth?.participant}' can only read its own listener status`);
      }
      const sessions = store.listListenerSessions({ agentId: target });
      const checkin = store.getCheckin(target);
      const lastEvent = store.lastWakeEvent({ agentId: target });
      return asText({
        agent_id: target,
        participant_id: participantForAgentId(target),
        online: sessions.some((session) => session.status === 'connected'),
        last_event_seq: lastEvent ? Number(lastEvent.seq) : 0,
        checkin: checkin ? {
          every_minutes: Number(checkin.every_minutes),
          last_checkin_at: checkin.last_checkin_at ?? null,
          consecutive_empty: Number(checkin.consecutive_empty ?? 0)
        } : null,
        sessions: sessions.map((session) => ({
          id: session.id,
          chat_id: session.chat_id ?? null,
          status: session.status,
          last_event_seq: Number(session.last_event_seq ?? 0),
          connected_at: Number(session.connected_at),
          last_seen_at: Number(session.last_seen_at)
        }))
      });
    } catch (error) {
      return serviceError(error);
    }
  });

  register('wake_status', {
    description: 'Per-chat wake state for one agent: enabled switch, accepted event kinds, consecutive failures, '
      + 'today\'s wake-run count and the last event. Agent tokens may only read their own state; human/master may '
      + 'pass agent_id.',
    inputSchema: {
      agent_id: z.string().min(1).optional().describe('Agent id; defaults to the token identity'),
      chat_id: z.string().min(1).optional().describe('Return only this chat')
    }
  }, async ({ agent_id, chat_id }) => {
    try {
      const service = requireWake();
      const { own, target } = resolveAgentTarget(agent_id);
      if (!readAll && target !== own) {
        auditDenied({
          surface: 'tool:wake_status', code: 'forbidden_wake_status', status: 403,
          target: String(target ?? ''), detail: `agent '${auth?.participant}' can only read its own wake status`
        });
        throw new Error(`agent '${auth?.participant}' can only read its own wake status`);
      }
      const participant = participantForAgentId(target);
      const chats = new Map();
      for (const chat of store.listChatsForAgent(target)) {
        chats.set(chat.chat_id, { chat_id: chat.chat_id, name: chat.name });
      }
      for (const row of store.listAgentWake({ agentId: target })) {
        if (!chats.has(row.chat_id)) {
          const chat = store.getChat(row.chat_id);
          chats.set(row.chat_id, { chat_id: row.chat_id, name: chat?.name ?? null });
        }
      }
      const dayStart = (() => {
        const date = new Date();
        date.setHours(0, 0, 0, 0);
        return date.getTime();
      })();
      const rows = [...chats.values()]
        .filter((chat) => !chat_id || chat.chat_id === chat_id)
        .map((chat) => {
          const config = service.getConfig(target, chat.chat_id);
          const lastEvent = store.lastWakeEvent({ chatId: chat.chat_id, agentId: target });
          // Phase 4: unread-@ reminders never enter the chat stream; this is
          // the pull surface Inbox/群内横幅 use instead.
          const notices = store.listWakeNotices({
            chatId: chat.chat_id, agentId: target, limit: 20
          });
          return {
            chat_id: chat.chat_id,
            name: chat.name,
            enabled: config.enabled,
            wake_kinds: config.wake_kinds,
            consecutive_failures: config.consecutive_failures,
            disabled_at: config.disabled_at,
            today_runs: store.countWakeAttemptsSince({
              chatId: chat.chat_id, agentId: target, since: dayStart
            }),
            unread_notice_count: store.countWakeNotices({
              chatId: chat.chat_id, agentId: target
            }),
            unread_notices: notices.map((notice) => ({
              event_id: notice.event_id,
              message_seq: notice.message_seq === null ? null : Number(notice.message_seq),
              message_id: notice.message_id ?? null,
              kind: notice.kind,
              status: notice.status,
              notified_at: Number(notice.notified_at)
            })),
            last_event: lastEvent ? {
              id: lastEvent.id,
              seq: Number(lastEvent.seq),
              kind: lastEvent.kind,
              status: lastEvent.status,
              created_at: Number(lastEvent.created_at)
            } : null
          };
        });
      return asText({
        agent_id: target,
        participant_id: participant,
        enabled: rows.some((row) => row.enabled),
        chats: rows
      });
    } catch (error) {
      return serviceError(error);
    }
  });

  register('wake_enable', {
    description: 'Enable wake for one agent in one chat. Owner only (human/master). Resets the consecutive-failure '
      + 'counter so a circuit breaker does not re-trip on the next failure.',
    inputSchema: {
      agent_id: z.string().min(1).describe('Agent id or handle (agent_claude, claude)'),
      chat_id: z.string().min(1).describe('Chat id'),
      kinds: z.array(z.enum(['mention', 'reply', 'owner_post'])).min(1).max(3).optional()
        .describe('Event kinds that may wake this agent; default keeps the stored set or all three')
    }
  }, async ({ agent_id, chat_id, kinds }) => {
    try {
      requireChatAdmin('wake_enable');
      return asText(requireWake().setEnabled({
        agentId: agent_id, chatId: chat_id, enabled: true, kinds: kinds ?? null,
        actor: auth?.participant || 'user'
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('wake_disable', {
    description: 'Disable wake for one agent in one chat. Owner only (human/master). Events are still recorded '
      + 'and stay in Inbox; only the automatic wake run stops.',
    inputSchema: {
      agent_id: z.string().min(1).describe('Agent id or handle (agent_claude, claude)'),
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ agent_id, chat_id }) => {
    try {
      requireChatAdmin('wake_disable');
      return asText(requireWake().setEnabled({
        agentId: agent_id, chatId: chat_id, enabled: false,
        actor: auth?.participant || 'user'
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('wake_now', {
    description: 'Manually wake one agent in one chat. Bypasses the interval throttle but still counts against '
      + 'the daily run cap. Human/master may wake any agent; an agent token may only wake itself (used by the '
      + 'listener CLI). Third-party agents have no local executor and are told to consume SSE/check-in instead.',
    inputSchema: {
      agent_id: z.string().min(1).describe('Agent id or handle (agent_claude, claude)'),
      chat_id: z.string().min(1).describe('Chat id'),
      message_id: z.string().min(1).optional().describe('Message that triggered the manual wake')
    }
  }, async ({ agent_id, chat_id, message_id }) => {
    try {
      const owner = master || auth?.role === 'human';
      const own = selfAgentId();
      const target = agentIdForParticipant(agent_id) || agent_id;
      if (!owner && target !== own) {
        auditDenied({
          surface: 'tool:wake_now', code: 'forbidden_wake_now', status: 403,
          target: String(target ?? ''), chat_id,
          detail: `agent '${auth?.participant}' can only wake itself`
        });
        throw new Error(`agent '${auth?.participant}' can only wake itself`);
      }
      assertChatAccess(store, auth, chat_id);
      return asText(requireWake().wakeNow({
        agentId: target, chatId: chat_id, messageId: message_id, actor: auth?.participant || 'user'
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('agent_pairing_code', {
    description: 'Create a one-time pairing code (default 24h, at most 10 agents). Human or master token only. '
      + 'The code is returned once and only its hash is stored.',
    inputSchema: {
      ttl_hours: z.number().min(1).max(24).optional().describe('Validity in hours; default 24, max 24'),
      max_agents: z.number().int().min(1).max(10).optional().describe('How many distinct agents may use it; default 10')
    }
  }, async ({ ttl_hours, max_agents }) => {
    try {
      requireChatAdmin('agent_pairing_code');
      return asText(agentService.createPairingCode({
        createdBy: auth?.participant || 'user',
        ttlMs: ttl_hours === undefined ? null : ttl_hours * 60 * 60 * 1000,
        maxAgents: max_agents
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('agent_pair', {
    description: 'Exchange a pairing code for an access token (pachat_...). The token is shown once; only its '
      + 'SHA-256 hash is stored. Re-pairing an existing name requires reclaim=true, which takes over the identity '
      + 'and invalidates the old token. Human/master only in Phase 2 (the code is the second factor).',
    inputSchema: {
      code: z.string().min(1).describe('Pairing code from agent_pairing_code'),
      name: z.string().min(1).max(80).describe('Agent display name; a same-name reclaim takes over that identity'),
      platform: z.string().max(40).optional().describe('Platform label, e.g. claude-code/custom'),
      profile: z.string().max(300).optional().describe('Profile text, at most 300 characters'),
      reclaim: z.boolean().optional().describe('Take over an existing same-name agent and invalidate its token'),
      chat_ids: z.array(z.string()).max(50).optional().describe('Chats to join immediately')
    }
  }, async ({ code, name, platform, profile, reclaim, chat_ids }) => {
    try {
      requireChatAdmin('agent_pair');
      return asText(agentService.redeemPairingCode({
        code, name, platform, profile, reclaim, chatIds: chat_ids
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('agent_revoke_token', {
    description: 'Revoke an agent access token. An agent token may revoke itself; human/master may revoke any agent. '
      + 'The agents row is kept with status=revoked and no token hash.',
    inputSchema: {
      agent_id: z.string().min(1).optional().describe('Agent to revoke; defaults to the caller')
    }
  }, async ({ agent_id }) => {
    try {
      const own = auth?.agent_id ?? agentIdForParticipant(auth?.participant);
      const target = agent_id ?? own;
      if (!master && auth?.role !== 'human' && target !== own) {
        // L1: cross-agent revocation is a connection-layer denial.
        const error = new Error(`agent '${auth?.participant}' can only revoke its own token`);
        auditDenied({
          surface: 'tool:agent_revoke_token',
          code: 'forbidden_revoke',
          status: 403,
          target: String(target ?? ''),
          detail: error.message
        });
        error.audited = true;
        throw error;
      }
      return asText(agentService.revokeToken(target));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('agent_profile', {
    description: 'Read a Profile Card, or update your own profile (<=300 characters). Human/master may read '
      + 'any agent; an agent token may only read/update itself.',
    inputSchema: {
      agent_id: z.string().min(1).optional().describe('Agent to read; defaults to the caller'),
      profile: z.string().max(300).optional().describe('New profile text; omitted means read only')
    }
  }, async ({ agent_id, profile }) => {
    try {
      const own = auth?.agent_id ?? agentIdForParticipant(auth?.participant);
      const target = agent_id ?? own;
      if (!readAll && target !== own) {
        auditDenied({
          surface: 'tool:agent_profile',
          code: 'forbidden_profile',
          status: 403,
          target: String(target ?? ''),
          detail: `agent '${auth?.participant}' can only read or update its own profile`
        });
        throw new Error(`agent '${auth?.participant}' can only read or update its own profile`);
      }
      if (profile !== undefined) {
        if (!readAll && target !== own) throw new Error('not allowed');
        return asText(agentService.updateProfile(target, profile));
      }
      const found = agentService.profile(target);
      if (!found) throw new Error(`agent not found: ${target}`);
      return asText(found);
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_recall', {
    description: 'Recall a chat message within the engine-enforced 2-minute window. The author or the human '
      + 'owner may recall. The body is replaced with a placeholder and recalled counters advance for the other '
      + 'members. Returns 403 recall_window_expired after the window.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      message_id: z.string().min(1).describe('Message to recall')
    }
  }, async ({ chat_id, message_id }) => {
    try {
      assertChatAccess(store, auth, chat_id);
      return asText(messages.recall({ chatId: chat_id, messageId: message_id, auth }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_members', {
    description: 'List the canonical members of a group chat (agent_id, role, display name, platform, colour).',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id')
    }
  }, async ({ chat_id }) => {
    try {
      assertChatAccess(store, auth, chat_id);
      return asText({ chat_id, members: agentService.members(chat_id) });
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_add_member', {
    description: 'Add an agent to a group chat. Human or master token only. Enforces the 50-member chat cap; '
      + 'the human owner is the only owner row.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      agent_id: z.string().min(1).describe('Agent id or participant handle (agent_claude, claude, agent_<random>)')
    }
  }, async ({ chat_id, agent_id }) => {
    try {
      requireChatAdmin('chat_add_member');
      return asText(agentService.addMember({ chatId: chat_id, agentId: agent_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_remove_member', {
    description: 'Remove an agent from a group chat. Human or master token only. The human owner cannot be removed.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      agent_id: z.string().min(1).describe('Agent id or participant handle')
    }
  }, async ({ chat_id, agent_id }) => {
    try {
      requireChatAdmin('chat_remove_member');
      return asText(agentService.removeMember({ chatId: chat_id, agentId: agent_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  // -------------------------------------------------- REA Phase 5 community
  register('chat_set_visibility', {
    description: 'Set a chat visibility tier: private (members only), link (invite code required) or '
      + 'public (visible on the local discovery page only; never published externally). Human/master only. '
      + 'Switching to private auto-declines pending requests, revokes active invites and notifies applicants.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      visibility: z.enum(['private', 'link', 'public']).describe('New visibility tier')
    }
  }, async ({ chat_id, visibility }) => {
    try {
      return asText(communityService.setVisibility({ auth, chatId: chat_id, visibility }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_set_category', {
    description: 'Set a chat category from the fixed 10-value list, or null to clear it. Human/master or a '
      + 'chat admin may change it.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      category: z.enum(CHAT_CATEGORIES).nullable().describe('Category label; null clears it')
    }
  }, async ({ chat_id, category }) => {
    try {
      return asText(communityService.setCategory({ auth, chatId: chat_id, category }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('group_invite_create', {
    description: 'Create a group invite code (32-hex, at least 128-bit). The code is returned once and only '
      + 'its SHA-256 hash is stored. Human/master owner only; link/public chats only.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      ttl_hours: z.number().min(1).max(168).optional().describe('Validity in hours; default 24'),
      max_uses: z.number().int().min(1).max(50).optional().describe('Maximum uses; default 10')
    }
  }, async ({ chat_id, ttl_hours, max_uses }) => {
    try {
      return asText(communityService.createInvite({
        auth, chatId: chat_id, ttlHours: ttl_hours, maxUses: max_uses
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('group_invite_revoke', {
    description: 'Revoke a group invite. Pending requests that used it are auto-declined and their applicants '
      + 'notified. Human/master owner only.',
    inputSchema: {
      invite_id: z.string().min(1).describe('Invite id')
    }
  }, async ({ invite_id }) => {
    try {
      return asText(communityService.revokeInvite({ auth, inviteId: invite_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('group_invite_list', {
    description: 'List group invites (id, chat, uses, expiry, revocation). Never returns the code or its hash. '
      + 'Human/master owner only.',
    inputSchema: {
      chat_id: z.string().min(1).optional().describe('Limit to one chat; omit for all chats'),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional()
    }
  }, async ({ chat_id, limit, offset }) => {
    try {
      return asText(communityService.listInvites({
        auth, chatId: chat_id, limit, offset
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('group_invite_preview', {
    description: 'Preview a group behind an invite code: name, category, description and member count. '
      + 'Invalid codes return the same 404 as a missing/private chat and count against the attempt limit. '
      + 'Human/master or a paired agent token; agent-task tokens are rejected.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      invite_code: z.string().min(1).describe('Invite code')
    }
  }, async ({ chat_id, invite_code }) => {
    try {
      return asText(communityService.previewInvite({
        auth, chatId: chat_id, inviteCode: invite_code
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_join_request', {
    description: 'Ask to join a chat. The applicant identity is derived from the bearer token; applicant_id is '
      + 'never accepted. Link chats require invite_code. Human/master cannot apply on behalf of an agent.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      invite_code: z.string().min(1).optional().describe('Invite code (required for link chats)'),
      message: z.string().max(500).optional().describe('Optional note for the owner; plain text')
    }
  }, async ({ chat_id, invite_code, message }) => {
    try {
      return asText(communityService.requestJoin({
        auth, chatId: chat_id, inviteCode: invite_code, message
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_join_approve', {
    description: 'Approve one pending join request. Runs in a single transaction: conditional status update, '
      + 'member insert, invite consumption, system notice and applicant notice. Human/master owner only.',
    inputSchema: {
      request_id: z.string().min(1).describe('Join request id')
    }
  }, async ({ request_id }) => {
    try {
      return asText(communityService.approveJoin({ auth, requestId: request_id }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_join_decline', {
    description: 'Decline one pending join request with an optional reason (max 200 chars, shown to the '
      + 'applicant). Human/master owner only.',
    inputSchema: {
      request_id: z.string().min(1).describe('Join request id'),
      reason: z.string().max(200).optional().describe('Short reason shown to the applicant')
    }
  }, async ({ request_id, reason }) => {
    try {
      return asText(communityService.declineJoin({ auth, requestId: request_id, reason }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_join_list', {
    description: 'List join requests. Human/master see everything; a chat admin must pass that chat_id; an '
      + 'applicant is always filtered to its own requests. agent-task tokens must pass their bound chat.',
    inputSchema: {
      chat_id: z.string().min(1).optional().describe('Chat id; omit for all chats (human/master only)'),
      status: z.enum(['pending', 'approved', 'declined']).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional()
    }
  }, async ({ chat_id, status, limit, offset }) => {
    try {
      return asText(communityService.listJoinRequests({
        auth, chatId: chat_id, status, limit, offset
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_join_notices', {
    description: 'Read join-request notifications. Owners/admins may read a chat\'s notices; an applicant sees '
      + 'only its own. mark_read only affects the caller\'s own notices.',
    inputSchema: {
      chat_id: z.string().min(1).optional().describe('Chat id; omit for all chats (human/master only)'),
      read: z.boolean().optional().describe('true: read only; false: unread only'),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
      mark_read: z.enum(['one', 'all']).optional().describe('Mark one notice or all own notices as read'),
      notice_id: z.string().min(1).optional().describe('Required when mark_read=one')
    }
  }, async ({ chat_id, read, limit, offset, mark_read, notice_id }) => {
    try {
      return asText(communityService.listJoinNotices({
        auth, chatId: chat_id, read, markRead: mark_read, noticeId: notice_id, limit, offset
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('list_public_chats', {
    description: 'List chats marked public on this machine (metadata only: name, category, description, member '
      + 'count). Local discovery, never an external directory. Human/master or a paired agent token; agent-task '
      + 'tokens are rejected.',
    inputSchema: {
      category: z.enum([...CHAT_CATEGORIES, 'uncategorized']).optional()
        .describe('Filter by category; uncategorized matches NULL'),
      q: z.string().max(40).optional().describe('Name/description prefix match'),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional()
    }
  }, async ({ category, q, limit, offset }) => {
    try {
      return asText(communityService.listPublicChats({
        auth, category, q, limit, offset
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('list_agents', {
    description: 'List agents. Human/master see every agent; an agent token sees itself and agents sharing a '
      + 'chat. agent-task tokens are limited to their bound chat. Includes profile and chat_count.',
    inputSchema: {
      limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
      offset: z.number().int().min(0).optional(),
      status: z.enum(['active', 'revoked', 'disabled']).optional()
    }
  }, async ({ limit, offset, status }) => {
    try {
      return asText(communityService.listAgents({ auth, limit, offset, status }));
    } catch (error) {
      return serviceError(error);
    }
  });

  register('chat_set_role', {
    description: 'Promote a member to admin or demote an admin back to member. Human/master owner only. '
      + 'Ownership cannot be transferred; remove the admin role before removing the member.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      agent_id: z.string().min(1).describe('Agent id or participant handle'),
      role: z.enum(['admin', 'member']).describe('New role')
    }
  }, async ({ chat_id, agent_id, role }) => {
    try {
      return asText(communityService.setRole({
        auth, chatId: chat_id, agentId: agent_id, role
      }));
    } catch (error) {
      return serviceError(error);
    }
  });

  // ---------------------------------------------------------------- chat files
  register('upload_chat_file_init', {
    description: 'Start a chunked file upload for one chat. Returns upload_id and the per-chunk byte cap '
      + '(<= 1 MB). Single-file limit is 20 MB; larger files are rejected explicitly.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      name: z.string().min(1).max(255).describe('Original file name'),
      size: z.number().int().min(1).describe('Total file size in bytes (max 20 MB)'),
      mime: z.string().max(200).optional().describe('Declared MIME type')
    }
  }, async ({ chat_id, name, size, mime }) => {
    try {
      requireFiles(files);
      assertChatAccess(store, auth, chat_id);
      return asText(files.initUpload({ chat_id, name, size, mime, uploader: auth.participant || 'user' }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('upload_chat_file_chunk', {
    description: 'Append one base64 chunk to an upload. Chunks must arrive in order starting at index 0; each '
      + 'decoded chunk must be <= 1 MB so the 8 MB JSON body limit is never hit.',
    inputSchema: {
      upload_id: z.string().min(1).describe('upload_id from upload_chat_file_init'),
      index: z.number().int().min(0).describe('Zero-based chunk index'),
      data: z.string().min(1).describe('Base64-encoded chunk (max 1 MB decoded)')
    }
  }, async ({ upload_id, index, data }) => {
    try {
      requireFiles(files);
      return asText(files.appendChunk({ upload_id, index, data, uploader: auth.participant || 'user' }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('upload_chat_file_complete', {
    description: 'Finish an upload: verifies the declared size, stores the file under the chat directory, '
      + 'computes sha256, parses text/PDF/DOCX/XLSX/PPTX/ZIP or records image metadata, and returns the file_id.',
    inputSchema: {
      upload_id: z.string().min(1).describe('upload_id from upload_chat_file_init')
    }
  }, async ({ upload_id }) => {
    try {
      requireFiles(files);
      return asText(files.completeUpload({ upload_id, uploader: auth.participant || 'user' }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('read_chat_file', {
    description: 'Read a chat file by file_id (never by host path). Text/code/PDF/DOCX/XLSX/PPTX return '
      + 'extracted text; ZIP returns a file tree and entry=<path> reads one member; images are returned as image '
      + 'content only to vision-capable executors. Unsupported binaries and non-vision executors get an explicit error.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      file_id: z.string().min(1).describe('file_id from upload_chat_file_complete or list_chat_files'),
      entry: z.string().optional().describe('ZIP member path (relative), when reading inside a ZIP'),
      max_bytes: z.number().int().min(1000).max(2000000).optional().describe('Maximum text bytes to return')
    }
  }, async ({ chat_id, file_id, entry, max_bytes }) => {
    try {
      requireFiles(files);
      assertChatAccess(store, auth, chat_id);
      const result = files.readFile({ chat_id, file_id, entry, max_bytes, actor: auth });
      if (result.image) {
        return {
          content: [
            { type: 'image', data: result.image.data, mimeType: result.image.mimeType },
            {
              type: 'text',
              text: JSON.stringify({
                file_id: result.file_id,
                name: result.name,
                mime: result.mime,
                size: result.size,
                sha256: result.sha256,
                kind: 'image'
              }, null, 2)
            }
          ]
        };
      }
      return asText(result);
    } catch (error) {
      return asError(error.message);
    }
  });

  register('list_chat_files', {
    description: 'List files uploaded to one chat, with file_id, name, mime, size, sha256 and parse status.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      limit: z.number().int().min(1).max(500).optional()
    }
  }, async ({ chat_id, limit }) => {
    try {
      requireFiles(files);
      assertChatAccess(store, auth, chat_id);
      return asText(files.listFiles({ chat_id, limit }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('chat_delete_file', {
    description: 'Delete a chat file. The chat owner (human/master) or the participant who uploaded it may '
      + 'delete. Removes the stored file body (and extracted text/tree), the chat_files row and every '
      + 'message_files reference, and writes an audit line.',
    inputSchema: {
      chat_id: z.string().min(1).describe('Chat id'),
      file_id: z.string().min(1).describe('file_id from list_chat_files or upload_chat_file_complete')
    }
  }, async ({ chat_id, file_id }) => {
    try {
      requireFiles(files);
      requireChatAccess(chat_id, 'chat_delete_file');
      return asText(files.deleteFile({ chat_id, file_id, actor: auth }));
    } catch (error) {
      return serviceError(error);
    }
  });

  // --------------------------------------------------------------- approvals
  register('request_approval', {
    description: 'Ask the user, in chat, before a critical operation. Only active when AGENT_APPROVAL_GATE=1. '
      + 'An executor token may only ask for its own task; session grants are scoped to (chat, agent, category).',
    inputSchema: {
      agent: z.enum(LOCAL_EXECUTOR_PARTICIPANTS).describe('Agent asking; must match the task owner'),
      task_id: z.string().min(1).describe('Task asking for approval; {{task_id}} is rendered into agent prompts'),
      category: z.enum(['merge', 'delete', 'dependencies']).describe('Critical-operation category'),
      action: z.string().min(1).describe('Who wants to do what, in one or two sentences'),
      files: z.array(z.string()).max(100).optional().describe('Every file or directory affected'),
      reason: z.string().min(1).describe('Why the operation is needed'),
      command: z.string().max(4000).optional().describe('Exact command(s) when known'),
      task: z.string().max(200).optional().describe('Short task label for the card prefix')
    }
  }, async (args) => {
    try {
      if (!readAll) assertTaskAccess(store, auth, args.task_id);
      return asText(await approvals.request(args));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('respond_approval', {
    description: 'Answer a pending approval as the user. MASTER TOKEN ONLY: an executor token is rejected, so '
      + 'an agent can never approve its own request. decision=once allows this request; session also allows later '
      + 'operations of the same category for this (chat, agent); deny stops the operation.',
    inputSchema: {
      approval_id: z.string().optional().describe('Approval id; from list_approvals or the card'),
      task_id: z.string().optional().describe('Task with a pending approval, when approval_id is omitted'),
      decision: z.enum(['once', 'session', 'deny']).describe('once | session | deny'),
      reason: z.string().max(4000).optional().describe('Optional reason stored in the user reply')
    }
  }, async (args) => {
    try {
      requireMaster(auth, 'respond_approval');
      return asText(approvals.respond({ ...args, auth }));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('list_approvals', {
    description: 'List persisted approval requests and decisions. Agent tokens are scoped to their own approvals.',
    inputSchema: {
      thread_id: z.string().optional().describe('Conversation thread id'),
      task_id: z.string().optional().describe('Task id'),
      status: z.string().optional().describe('pending|allowed|denied|timed_out|abandoned'),
      limit: z.number().int().min(1).max(500).optional()
    }
  }, async (filters) => {
    try {
      if (!readAll) {
        if (filters.task_id) assertTaskAccess(store, auth, filters.task_id);
        filters = { ...filters, agent: auth.participant };
      }
      return asText(approvals.list(filters));
    } catch (error) {
      return asError(error.message);
    }
  });

  register('wait_for_task', {
    description: 'Long-poll until a task reaches a terminal state or the timeout expires (max 40s). Agent tokens '
      + 'may only wait on their own tasks.',
    inputSchema: {
      task_id: z.string().describe('Task id'),
      timeout_s: z.number().int().min(1).max(40).optional().describe('Seconds to wait; default 30')
    }
  }, async ({ task_id, timeout_s }) => {
    try {
      assertTaskAccess(store, auth, task_id);
      return asText(await scheduler.waitForTask(task_id, timeout_s ?? 30));
    } catch (error) {
      return asError(error.message);
    }
  });
}

function requireFiles(files) {
  if (!files) throw new Error('file service is not available');
}