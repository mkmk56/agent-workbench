import { createHash, randomUUID } from 'node:crypto';
import { ProtocolError } from './agents.js';
import { ORCH_STATE } from './state.js';
import { detectRepoRoot } from './worktree.js';
import { normalizeWritePaths } from './write-range.js';

// Phase 3.4: plan confirmation.
//
// A planning member emits a JSON PlanDraft (a list of task specifications).
// The backend validates it *before* anything is allocated: members, write
// ranges, dependency DAG, reviewer rules. The draft is persisted with a
// visible state (draft/validated/rejected/confirmed/landed). Only an explicit
// user confirmation lands it, and a draft that changed after validation must
// be re-validated first.
//
// Validation is pure: it never creates a Task, Run, worktree or session row.

export const PLAN_STATES = ['draft', 'validated', 'rejected', 'confirmed', 'landed'];

const MAX_TASKS = 50;
const MAX_KEY_LENGTH = 100;
const MAX_PROMPT_LENGTH = 100_000;
const MAX_TEXT_LENGTH = 2_000;
const MAX_PATHS = 100;
const MAX_PATH_LENGTH = 1_000;

const TOP_LEVEL_FIELDS = new Set(['tasks', 'name', 'description', 'chat_id']);
const TASK_FIELDS = new Set([
  'key', 'agent', 'prompt', 'description', 'write_paths', 'dependsOn', 'role', 'review_of'
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asStringArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function uniqueStrings(values) {
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function hashNormalized(normalized) {
  // Fixed key order + stable task order: the hash covers exactly what landing
  // will create, so editing the draft after validation is detectable.
  const canonical = {
    chat_id: normalized.chatId ?? null,
    name: normalized.name ?? null,
    description: normalized.description ?? null,
    tasks: normalized.tasks.map((task) => ({
      key: task.key,
      agent: task.agent,
      prompt: task.prompt,
      description: task.description ?? null,
      write_paths: task.write_paths,
      dependsOn: task.dependsOn,
      role: task.role,
      review_of: task.review_of ?? null
    }))
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export class PlanService {
  constructor({ store, config, scheduler }) {
    this.store = store;
    this.config = config;
    this.scheduler = scheduler;
  }

  _now() {
    return new Date().toISOString();
  }

  // -------------------------------------------------------------------------
  // Public lifecycle
  // -------------------------------------------------------------------------

  submit({ draft, chatId = null, createdBy = null } = {}) {
    const planId = randomUUID();
    const now = this._now();
    const storedChatId = isPlainObject(draft) && typeof draft.chat_id === 'string'
      ? draft.chat_id.trim() || null
      : null;
    this.store.insertPlan({
      plan_id: planId,
      chat_id: chatId ? String(chatId).trim() : storedChatId,
      name: isPlainObject(draft) && typeof draft.name === 'string' ? draft.name : null,
      description: isPlainObject(draft) && typeof draft.description === 'string'
        ? draft.description
        : null,
      draft_json: JSON.stringify(draft ?? null),
      state: 'draft',
      created_by: createdBy ?? null,
      created_at: now,
      updated_at: now
    });
    return this._applyValidation(planId, draft, chatId ?? storedChatId);
  }

  update({ planId, draft, chatId = undefined } = {}) {
    const row = this._requirePlan(planId);
    this._requireEditable(row);
    const storedChatId = isPlainObject(draft) && typeof draft.chat_id === 'string'
      ? draft.chat_id.trim() || null
      : null;
    const nextChatId = chatId === undefined ? (storedChatId ?? row.chat_id) : String(chatId).trim() || null;
    // Replacing the draft invalidates any earlier validation. It stays a draft
    // until plan_validate runs again.
    this.store.updatePlan(row.plan_id, {
      chat_id: nextChatId,
      name: isPlainObject(draft) && typeof draft.name === 'string' ? draft.name : null,
      description: isPlainObject(draft) && typeof draft.description === 'string'
        ? draft.description
        : null,
      draft_json: JSON.stringify(draft ?? null),
      state: 'draft',
      validation_json: null,
      validated_at: null,
      validated_hash: null,
      landing_error: null
    });
    return this.describe(row.plan_id);
  }

  validate({ planId } = {}) {
    const row = this._requirePlan(planId);
    if (row.state === 'confirmed' || row.state === 'landed') {
      throw new ProtocolError('plan_already_confirmed', 409,
        `plan ${row.plan_id} is already ${row.state}; create a new plan to change it`);
    }
    const draft = this._draftOf(row);
    return this._applyValidation(row.plan_id, draft, row.chat_id);
  }

  confirm({ planId, confirmedBy = null } = {}) {
    const row = this._requirePlan(planId);
    if (row.state === 'confirmed' || row.state === 'landed') {
      throw new ProtocolError('plan_already_confirmed', 409,
        `plan ${row.plan_id} is already ${row.state}; refusing to create its tasks twice`);
    }
    if (row.state !== 'validated') {
      throw new ProtocolError('plan_not_validated', 409,
        `plan ${row.plan_id} is ${row.state}; validate it before confirming`);
    }

    // A stale validation must not land. Re-validate the persisted draft and
    // compare it with the exact content that was validated.
    const draft = this._draftOf(row);
    const result = this.validateDraft(draft, { chatId: row.chat_id });
    if (!result.ok) {
      this._storeRejected(row.plan_id, result);
      throw new ProtocolError('plan_invalid', 409,
        'the plan draft no longer validates; fix it and re-validate before confirming',
        { errors: result.errors });
    }
    const hash = hashNormalized(result.normalized);
    if (hash !== row.validated_hash) {
      this.store.updatePlan(row.plan_id, {
        state: 'draft',
        validation_json: null,
        validated_at: null,
        validated_hash: null
      });
      throw new ProtocolError('plan_stale_validation', 409,
        'the plan draft changed after validation; re-validate before confirming');
    }

    const confirmedAt = this._now();
    this.store.updatePlan(row.plan_id, {
      state: 'confirmed',
      confirmed_by: confirmedBy ?? null,
      confirmed_at: confirmedAt,
      landing_error: null
    });

    // Create exactly the validated tasks, dependencies first. The draft's
    // `key` is a plan-local handle; landing replaces it with the real task id.
    const ordered = this._orderTasks(result.normalized.tasks);
    const taskIdByKey = new Map();
    const created = [];
    try {
      for (const task of ordered) {
        const dependsOn = uniqueStrings(
          task.dependsOn.map((ref) => taskIdByKey.get(ref) ?? ref)
        );
        const reviewOf = task.role === 'reviewer'
          ? (taskIdByKey.get(task.review_of) ?? task.review_of)
          : undefined;
        const createdTask = this.scheduler.createTask({
          agent: task.agent,
          prompt: task.prompt,
          dependsOn,
          writePaths: task.write_paths,
          role: task.role === 'reviewer' ? 'reviewer' : undefined,
          reviewOf,
          chatId: result.normalized.chatId ?? undefined
        });
        taskIdByKey.set(task.key, createdTask.task_id);
        created.push({ key: task.key, task_id: createdTask.task_id });
        // Keep the mapping visible immediately: a crash mid-landing must show
        // which tasks already exist instead of claiming a clean confirmation.
        this.store.updatePlan(row.plan_id, {
          landed_task_ids_json: JSON.stringify(created)
        });
        try {
          this.store.appendLog(createdTask.task_id, 'system',
            `plan ${row.plan_id}: key=${task.key}${task.description ? ` — ${task.description}` : ''}`);
        } catch { /* the task log is best effort */ }
      }
    } catch (error) {
      // Landing is not transactional across worktrees. Roll back the tasks
      // this confirmation already created (best effort) and keep the failure
      // visible on the plan row; never report a clean landing.
      for (const entry of [...created].reverse()) {
        try { this.scheduler.cancel(entry.task_id); } catch { /* best effort */ }
      }
      this.store.updatePlan(row.plan_id, {
        landing_error: error.message,
        landed_task_ids_json: JSON.stringify(created)
      });
      const protocol = new ProtocolError('plan_landing_failed', 409,
        `plan landing failed after ${created.length} task(s): ${error.message}`,
        { plan_id: row.plan_id, created_tasks: created });
      throw protocol;
    }

    this.store.updatePlan(row.plan_id, {
      state: 'landed',
      landed_at: this._now(),
      landed_task_ids_json: JSON.stringify(created)
    });
    return this.describe(row.plan_id);
  }

  get({ planId } = {}) {
    return this.describe(this._requirePlan(planId).plan_id);
  }

  list({ state = null, chatId = null, limit = 50 } = {}) {
    return {
      plans: this.store.listPlans({ state, chatId, limit }).map((row) => this.describe(row.plan_id))
    };
  }

  describe(planId) {
    const row = this.store.getPlan(planId);
    if (!row) return null;
    return {
      plan_id: row.plan_id,
      state: row.state,
      chat_id: row.chat_id,
      name: row.name,
      description: row.description,
      draft: parseJson(row.draft_json, null),
      validation: parseJson(row.validation_json, null),
      validated_at: row.validated_at ?? null,
      validated_hash: row.validated_hash ?? null,
      confirmed_by: row.confirmed_by ?? null,
      confirmed_at: row.confirmed_at ?? null,
      landed_at: row.landed_at ?? null,
      landed_tasks: parseJson(row.landed_task_ids_json, []),
      landing_error: row.landing_error ?? null,
      created_by: row.created_by ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  }

  // -------------------------------------------------------------------------
  // Validation (pure)
  // -------------------------------------------------------------------------

  validateDraft(draft, { chatId = null } = {}) {
    const errors = [];
    const warnings = [];
    const addError = (code, message, extra = {}) => errors.push({ code, message, ...extra });
    const addWarning = (code, message, extra = {}) => warnings.push({ code, message, ...extra });

    if (!isPlainObject(draft)) {
      addError('plan_field_invalid', 'PlanDraft must be a JSON object with a non-empty tasks array');
      return { ok: false, errors, warnings, normalized: null };
    }

    for (const field of Object.keys(draft)) {
      if (!TOP_LEVEL_FIELDS.has(field)) {
        addError('plan_unknown_field', `unknown PlanDraft field '${field}'`, { field });
      }
    }

    let planName = null;
    if (draft.name !== undefined) {
      if (typeof draft.name !== 'string' || draft.name.length > MAX_TEXT_LENGTH) {
        addError('plan_field_invalid', `name must be a string of at most ${MAX_TEXT_LENGTH} characters`, { field: 'name' });
      } else {
        planName = draft.name;
      }
    }
    let planDescription = null;
    if (draft.description !== undefined) {
      if (typeof draft.description !== 'string' || draft.description.length > MAX_TEXT_LENGTH) {
        addError('plan_field_invalid', `description must be a string of at most ${MAX_TEXT_LENGTH} characters`, { field: 'description' });
      } else {
        planDescription = draft.description;
      }
    }

    let effectiveChatId = chatId ? String(chatId).trim() || null : null;
    if (draft.chat_id !== undefined) {
      if (typeof draft.chat_id !== 'string' || !draft.chat_id.trim()) {
        addError('plan_field_invalid', 'chat_id must be a non-empty string', { field: 'chat_id' });
      } else {
        const draftChatId = draft.chat_id.trim();
        if (effectiveChatId && effectiveChatId !== draftChatId) {
          addError('plan_chat_mismatch',
            `chat_id '${effectiveChatId}' does not match the draft chat_id '${draftChatId}'`, {
              chat_id: effectiveChatId,
              draft_chat_id: draftChatId
            });
        } else {
          effectiveChatId = draftChatId;
        }
      }
    }

    if (!Array.isArray(draft.tasks)) {
      addError('plan_tasks_required', 'tasks must be an array');
      return { ok: false, errors, warnings, normalized: null };
    }
    if (draft.tasks.length === 0) {
      addError('plan_empty', 'the plan must contain at least one task');
      return { ok: false, errors, warnings, normalized: null };
    }
    if (draft.tasks.length > MAX_TASKS) {
      addError('plan_too_large', `the plan may contain at most ${MAX_TASKS} tasks`, {
        tasks: draft.tasks.length,
        limit: MAX_TASKS
      });
    }

    if (effectiveChatId) {
      const chat = this.store.getChat(effectiveChatId);
      if (!chat) {
        addError('plan_chat_not_found', `chat not found: ${effectiveChatId}`, { chat_id: effectiveChatId });
      }
    }

    const executorNames = new Set(Object.keys(this.scheduler?.executors ?? {}));
    const planKeys = new Set();
    const seenKeys = new Map();
    const rawTasks = [];

    // Pass 1: shape and scalar fields. Keys must all be known before a
    // dependency/review reference can be resolved.
    draft.tasks.forEach((entry, index) => {
      const label = `tasks[${index}]`;
      if (!isPlainObject(entry)) {
        addError('plan_task_invalid', `${label} must be an object`, { index });
        rawTasks.push(null);
        return;
      }
      for (const field of Object.keys(entry)) {
        if (!TASK_FIELDS.has(field)) {
          addError('plan_unknown_task_field', `${label} has unknown field '${field}'`, {
            index, field, key: typeof entry.key === 'string' ? entry.key : null
          });
        }
      }

      const key = typeof entry.key === 'string' ? entry.key.trim() : '';
      if (!key) {
        addError('plan_key_required', `${label}.key must be a non-empty string`, { index });
      } else if (key.length > MAX_KEY_LENGTH) {
        addError('plan_key_invalid', `${label}.key is longer than ${MAX_KEY_LENGTH} characters`, { index, key });
      } else if (seenKeys.has(key)) {
        addError('plan_duplicate_key',
          `duplicate task key '${key}' (first at index ${seenKeys.get(key)})`, { index, key });
      } else {
        seenKeys.set(key, index);
        if (this.store.getTask(key)) {
          addError('plan_key_shadows_task',
            `task key '${key}' collides with an existing task id; choose a distinct plan key`, { index, key });
        }
        planKeys.add(key);
      }

      const agent = typeof entry.agent === 'string' ? entry.agent.trim() : '';
      if (!agent) {
        addError('plan_agent_required', `${label}.agent must be a non-empty string`, { index, key: key || null });
      } else if (executorNames.size === 0) {
        // 3.4 review E-4: an empty executor map used to accept *any* agent
        // string and only fail during landing. With no configured executor
        // there is nobody this plan could dispatch to, so reject it up front
        // instead of degrading into `plan_landing_failed`.
        addError('plan_no_executors',
          `${label}.agent '${agent}' cannot be validated because no executors are configured`,
          { index, key: key || null, agent });
      } else if (!executorNames.has(agent)) {
        addError('plan_member_not_executor',
          `${label}.agent '${agent}' is not a configured executor (${[...executorNames].join(', ')})`,
          { index, key: key || null, agent });
      } else if (effectiveChatId && !this.store.isChatParticipant(effectiveChatId, agent)) {
        addError('plan_member_not_in_chat',
          `${label}.agent '${agent}' is not a participant of chat ${effectiveChatId}`,
          { index, key: key || null, agent, chat_id: effectiveChatId });
      }

      const prompt = typeof entry.prompt === 'string' ? entry.prompt : '';
      if (!prompt.trim()) {
        addError('plan_prompt_required', `${label}.prompt must be a non-empty string`, { index, key: key || null });
      } else if (prompt.length > MAX_PROMPT_LENGTH) {
        addError('plan_prompt_too_long',
          `${label}.prompt is longer than ${MAX_PROMPT_LENGTH} characters`, { index, key: key || null });
      }

      let description = null;
      if (entry.description !== undefined) {
        if (typeof entry.description !== 'string' || entry.description.length > MAX_TEXT_LENGTH) {
          addError('plan_field_invalid',
            `${label}.description must be a string of at most ${MAX_TEXT_LENGTH} characters`,
            { index, key: key || null, field: 'description' });
        } else {
          description = entry.description;
        }
      }

      let role = 'author';
      if (entry.role !== undefined) {
        if (entry.role !== 'author' && entry.role !== 'reviewer') {
          addError('plan_role_invalid',
            `${label}.role must be 'author' or 'reviewer'`, { index, key: key || null });
        } else {
          role = entry.role;
        }
      }

      let reviewOf = null;
      if (entry.review_of !== undefined) {
        if (typeof entry.review_of !== 'string' || !entry.review_of.trim()) {
          addError('plan_field_invalid',
            `${label}.review_of must be a non-empty string`, { index, key: key || null, field: 'review_of' });
        } else {
          reviewOf = entry.review_of.trim();
        }
      }
      if (role === 'reviewer' && !reviewOf) {
        addError('plan_review_of_required',
          `${label} is a reviewer and must name review_of`, { index, key: key || null });
      }
      if (role !== 'reviewer' && reviewOf) {
        addError('plan_review_of_without_reviewer',
          `${label}.review_of is only valid when role is 'reviewer'`, { index, key: key || null });
      }

      let writePaths = [];
      if (entry.write_paths !== undefined) {
        const list = asStringArray(entry.write_paths);
        if (list.length > MAX_PATHS || list.some((value) => typeof value !== 'string')) {
          addError('plan_write_paths_invalid',
            `${label}.write_paths must be a string or an array of at most ${MAX_PATHS} strings`,
            { index, key: key || null });
        } else {
          try {
            writePaths = normalizeWritePaths(list);
          } catch (error) {
            addError('plan_write_paths_invalid', `${label}.write_paths: ${error.message}`, {
              index, key: key || null
            });
          }
          if (writePaths.some((value) => value.length > MAX_PATH_LENGTH)) {
            addError('plan_write_paths_invalid',
              `${label}.write_paths contains a path longer than ${MAX_PATH_LENGTH} characters`,
              { index, key: key || null });
          }
        }
      }
      if (role === 'reviewer' && writePaths.length > 0) {
        addError('reviewer_cannot_write',
          `${label} is a reviewer and cannot declare write_paths`, { index, key: key || null });
      }

      let dependsOn = [];
      if (entry.dependsOn !== undefined) {
        const list = asStringArray(entry.dependsOn);
        if (list.length > MAX_TASKS * 2 || list.some((value) => typeof value !== 'string' || !value.trim())) {
          addError('plan_depends_on_invalid',
            `${label}.dependsOn must be a task key/id or an array of non-empty strings`, {
              index, key: key || null
            });
        } else {
          dependsOn = uniqueStrings(list);
        }
      }

      rawTasks.push({
        index, key, agent, prompt, description, writePaths, dependsOn, role, reviewOf
      });
    });

    // Unknown keys/dependencies cannot be resolved until pass 1 is clean.
    if (errors.length > 0) {
      return { ok: false, errors, warnings, normalized: null };
    }

    // Pass 2: resolve dependency and review references.
    const resolved = [];
    for (const task of rawTasks) {
      if (task.dependsOn.includes(task.key)) {
        addError('plan_self_dependency',
          `task '${task.key}' depends on itself`, { index: task.index, key: task.key });
      }
      for (const ref of task.dependsOn) {
        if (planKeys.has(ref)) continue;
        if (this.store.getTask(ref)) continue;
        addError('plan_unknown_dependency',
          `task '${task.key}' depends on '${ref}', which is neither a plan key nor an existing task`,
          { index: task.index, key: task.key, dependency: ref });
      }

      let reviewOf = task.reviewOf;
      if (task.role === 'reviewer') {
        if (!planKeys.has(reviewOf)) {
          const target = this.store.getTask(reviewOf);
          if (!target) {
            addError('plan_review_of_unknown',
              `reviewer '${task.key}' reviews '${reviewOf}', which is neither a plan key nor an existing task`,
              { index: task.index, key: task.key, review_of: reviewOf });
          } else if (target.state !== ORCH_STATE.COMPLETED) {
            addError('plan_review_of_not_completed',
              `reviewer '${task.key}' targets existing task ${reviewOf}, which is ${target.state}; `
              + 'an existing review target must be COMPLETED', {
                index: task.index, key: task.key, review_of: reviewOf, state: target.state
              });
          }
        }
      } else {
        reviewOf = null;
      }

      const dependsOn = uniqueStrings([
        ...task.dependsOn,
        ...(task.role === 'reviewer' && reviewOf ? [reviewOf] : [])
      ]);
      resolved.push({ ...task, dependsOn, reviewOf });
    }

    if (errors.length > 0) {
      return { ok: false, errors, warnings, normalized: null };
    }

    // Pass 3: DAG cycle rejection, naming the whole cycle.
    const cycle = this._findKeyCycle(resolved);
    if (cycle) {
      addError('plan_dependency_cycle',
        `dependency cycle: ${cycle.join(' -> ')}`, { cycle });
      return { ok: false, errors, warnings, normalized: null };
    }

    // Pass 4: reviewer worktree requirement (3.3.x E-2).
    const reviewerWorkspace = this._reviewerWorkspace();
    for (const task of resolved) {
      if (task.role !== 'reviewer') continue;
      if (!reviewerWorkspace.ok) {
        addError('reviewer_requires_worktree',
          `reviewer '${task.key}' requires an isolated worktree; resolved workspace mode `
          + `'${reviewerWorkspace.mode}' cannot enforce read-only (${reviewerWorkspace.error})`,
          { index: task.index, key: task.key, workspace_mode: reviewerWorkspace.mode });
      }
    }

    // Pass 5: write-range overlaps must be ordered by a dependency edge.
    const workspace = this._planWorkspace();
    const rangeByKey = new Map();
    for (const task of resolved) {
      rangeByKey.set(task.key, this.scheduler._rangeForWorkspace({
        cwd: workspace.cwd,
        mode: workspace.mode,
        exclusive: task.role === 'reviewer' ? false : workspace.exclusive,
        paths: task.writePaths
      }));
    }
    const closureByKey = new Map();
    const closureOf = (task) => {
      if (!closureByKey.has(task.key)) {
        closureByKey.set(task.key, this._dependencyClosure(task.dependsOn, resolved));
      }
      return closureByKey.get(task.key);
    };
    for (let i = 0; i < resolved.length; i += 1) {
      for (let j = i + 1; j < resolved.length; j += 1) {
        const left = resolved[i];
        const right = resolved[j];
        const leftRange = rangeByKey.get(left.key);
        const rightRange = rangeByKey.get(right.key);
        if (!leftRange || !rightRange) continue;
        const overlaps = this.scheduler._rangesOverlap(leftRange, rightRange);
        if (overlaps.length === 0) continue;
        const ordered = closureOf(left).has(right.key) || closureOf(right).has(left.key);
        if (ordered) continue;
        addError('plan_write_range_conflict',
          `write range conflict: tasks '${left.key}' and '${right.key}' overlap on `
          + `${overlaps.join(', ')} with no dependency ordering; add dependsOn to serialise them`,
          {
            tasks: [left.key, right.key],
            overlapping_paths: overlaps
          });
      }
    }

    // Existing non-terminal tasks participate too, mirroring 3.2. A PENDING
    // conflict rejects the plan; a RUNNING overlap is a warning because the
    // Run-start gate parks the new task instead of overwriting anyone.
    if (errors.length === 0) {
      let others = [];
      try {
        others = this.store.nonTerminalTasks() || [];
      } catch { /* a store error is reported by the normal launch guards */ }
      for (const task of resolved) {
        const range = rangeByKey.get(task.key);
        if (!range) continue;
        const closure = closureOf(task);
        for (const other of others) {
          if (!other || !other.id) continue;
          if (closure.has(other.id)) continue;
          const otherRange = this.scheduler._rangeForTask(other);
          if (!otherRange || otherRange.length === 0) continue;
          const overlaps = this.scheduler._rangesOverlap(range, otherRange);
          if (overlaps.length === 0) continue;
          if (other.state === ORCH_STATE.PENDING) {
            addError('plan_write_range_conflict',
              `write range conflict: task '${task.key}' overlaps pending task ${other.id} `
              + `on ${overlaps.join(', ')}; add dependsOn to serialise the ranges`,
              {
                tasks: [task.key, other.id],
                overlapping_paths: overlaps,
                pending_task_id: other.id
              });
          } else {
            addWarning('plan_write_range_running',
              `task '${task.key}' overlaps running task ${other.id}; it will be parked until `
              + 'that writer finishes (add dependsOn to make it explicit)',
              {
                tasks: [task.key, other.id],
                overlapping_paths: overlaps,
                running_task_id: other.id
              });
          }
        }
      }
    }

    if (errors.length > 0) {
      return { ok: false, errors, warnings, normalized: null };
    }

    return {
      ok: true,
      errors: [],
      warnings,
      normalized: {
        chatId: effectiveChatId,
        name: planName,
        description: planDescription,
        tasks: resolved.map((task) => ({
          key: task.key,
          agent: task.agent,
          prompt: task.prompt,
          description: task.description,
          write_paths: task.writePaths,
          dependsOn: task.dependsOn,
          role: task.role,
          review_of: task.reviewOf
        }))
      }
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  _requirePlan(planId) {
    const row = planId ? this.store.getPlan(String(planId)) : null;
    if (!row) {
      throw new ProtocolError('plan_not_found', 404, `plan not found: ${planId ?? '(missing plan_id)'}`);
    }
    return row;
  }

  _requireEditable(row) {
    if (row.state === 'confirmed' || row.state === 'landed') {
      throw new ProtocolError('plan_already_confirmed', 409,
        `plan ${row.plan_id} is already ${row.state}; create a new plan to change it`);
    }
  }

  _draftOf(row) {
    try {
      return JSON.parse(row.draft_json);
    } catch {
      throw new ProtocolError('plan_corrupt', 409, `plan ${row.plan_id} has an unreadable draft`);
    }
  }

  _applyValidation(planId, draft, chatId) {
    let result;
    try {
      result = this.validateDraft(draft, { chatId });
    } catch (error) {
      result = {
        ok: false,
        errors: [{ code: 'plan_validation_failed', message: error.message }],
        warnings: [],
        normalized: null
      };
    }
    if (!result.ok) {
      this._storeRejected(planId, result);
      return this.describe(planId);
    }
    this.store.updatePlan(planId, {
      state: 'validated',
      validation_json: JSON.stringify({
        ok: true,
        errors: [],
        warnings: result.warnings,
        normalized: result.normalized
      }),
      validated_at: this._now(),
      validated_hash: hashNormalized(result.normalized),
      landing_error: null
    });
    return this.describe(planId);
  }

  _storeRejected(planId, result) {
    this.store.updatePlan(planId, {
      state: 'rejected',
      validation_json: JSON.stringify({
        ok: false,
        errors: result.errors,
        warnings: result.warnings ?? []
      }),
      validated_at: null,
      validated_hash: null
    });
  }

  // The workspace a plan task would resolve to. PlanDraft tasks never carry an
  // explicit cwd or workspace_mode: they use the safe default (worktree when
  // enabled and the base is a Git repository, otherwise the shared workspace).
  _planWorkspace() {
    const cwd = this.config.executorWorkspace || this.config.root;
    if (this.config.taskWorktrees === false) {
      return { cwd, mode: 'shared', exclusive: false };
    }
    const repoRoot = detectRepoRoot(this.config.worktreeBase || this.config.root);
    if (!repoRoot) {
      return { cwd, mode: 'shared', exclusive: true };
    }
    return { cwd, mode: 'worktree', exclusive: false };
  }

  _reviewerWorkspace() {
    if (this.config.taskWorktrees === false) {
      return { ok: false, mode: 'shared', error: 'taskWorktrees=false' };
    }
    const base = this.config.worktreeBase || this.config.root;
    const repoRoot = detectRepoRoot(base);
    if (!repoRoot) {
      return { ok: false, mode: 'shared', error: `not a git repository: ${base}` };
    }
    return { ok: true, mode: 'worktree' };
  }

  _dependencyClosure(startRefs, tasks) {
    const byKey = new Map(tasks.map((task) => [task.key, task]));
    const seen = new Set();
    const queue = [...startRefs];
    while (queue.length > 0) {
      const ref = queue.shift();
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      const planTask = byKey.get(ref);
      if (planTask) {
        queue.push(...planTask.dependsOn);
        continue;
      }
      // Existing task edges matter too: a plan task that depends on E is also
      // ordered after every task in E's dependency chain.
      const existing = this.store.getTask(ref);
      if (existing) queue.push(...this.scheduler._dependencyIdsOf(existing));
    }
    return seen;
  }

  _findKeyCycle(tasks) {
    const byKey = new Map(tasks.map((task) => [task.key, task]));
    const visiting = new Set();
    const done = new Set();
    const path = [];
    const visit = (key) => {
      if (visiting.has(key)) {
        const start = path.indexOf(key);
        return [...path.slice(start), key];
      }
      if (done.has(key)) return null;
      const task = byKey.get(key);
      if (!task) return null;
      visiting.add(key);
      path.push(key);
      for (const ref of task.dependsOn) {
        if (!byKey.has(ref)) continue;
        const cycle = visit(ref);
        if (cycle) return cycle;
      }
      path.pop();
      visiting.delete(key);
      done.add(key);
      return null;
    };
    for (const task of tasks) {
      const cycle = visit(task.key);
      if (cycle) return cycle;
    }
    return null;
  }

  _orderTasks(tasks) {
    const byKey = new Map(tasks.map((task) => [task.key, task]));
    const state = new Map();
    const out = [];
    const visit = (key) => {
      const current = state.get(key);
      if (current === 2) return;
      if (current === 1) {
        // Validation rejected cycles, so this is unreachable unless the stored
        // draft was tampered with between validation and confirmation.
        throw new Error(`dependency cycle at plan key '${key}'`);
      }
      state.set(key, 1);
      const task = byKey.get(key);
      for (const ref of task?.dependsOn ?? []) {
        if (byKey.has(ref)) visit(ref);
      }
      state.set(key, 2);
      if (task) out.push(task);
    };
    for (const task of tasks) visit(task.key);
    return out;
  }
}