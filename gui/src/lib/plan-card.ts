/**
 * Phase 3.4 — pure model for the plan confirmation card.
 *
 * The engine owns every rule: a PlanDraft is validated server-side and only a
 * user confirmation (`plan_confirm`) lands it. The GUI is a faithful reader:
 * nothing in this module decides that a plan is valid, and nothing here
 * creates tasks. These helpers only turn the server snapshot into Chinese
 * labels, explain structured validation errors, and keep the list refresh from
 * resurrecting a stale "validated" row after the draft changed.
 *
 * Kept free of React/DOM so `node --test` can exercise the wording rules.
 */
import type {
  PlanDraftTask,
  PlanLandedTask,
  PlanRecord,
  PlanValidationError,
  PlanValidation,
} from '../types';

export const PLAN_STATE_LABELS: Record<string, string> = {
  draft: '草稿',
  validated: '已校验',
  rejected: '已拒绝',
  confirmed: '已确认',
  landed: '已落地',
};

export type PlanTone = 'neutral' | 'warning' | 'error' | 'success';

const PLAN_STATE_TONES: Record<string, PlanTone> = {
  draft: 'neutral',
  validated: 'success',
  rejected: 'error',
  confirmed: 'warning',
  landed: 'success',
};

/** Higher wins when two snapshots share the same `updated_at` (safety first:
 * a rejected row must never lose to an equally new "validated" row). */
const PLAN_STATE_RANK: Record<string, number> = {
  draft: 0,
  validated: 1,
  rejected: 2,
  confirmed: 3,
  landed: 4,
};

/** A just-landed plan keeps its result visible for this long. */
export const RECENT_LANDING_MS = 10 * 60 * 1000;
export const VISIBLE_PLAN_LIMIT = 6;

export function planStateLabel(state: string | null | undefined): string {
  if (state == null || state.trim().length === 0) {
    return '未知状态';
  }
  return PLAN_STATE_LABELS[state] ?? state;
}

export function planStateTone(state: string | null | undefined): PlanTone {
  if (state == null) {
    return 'neutral';
  }
  return PLAN_STATE_TONES[state] ?? 'neutral';
}

/** One sentence under the badge: what the state means for landing. */
export function planStateHint(plan: PlanRecord): string {
  switch (plan.state) {
    case 'draft':
      return '草稿尚未校验：不能确认，也不会创建任务。';
    case 'validated':
      return '已通过校验，等待用户确认；未确认前不会创建任务。';
    case 'rejected':
      return '校验未通过，不能确认。请修正草稿后重新校验。';
    case 'confirmed':
      return plan.landing_error
        ? '已确认，但落地失败；已创建的任务见下方，请按计划证据 §9 手工处理剩余任务。'
        : '已确认，正在按草稿创建任务…';
    case 'landed':
      return '已确认并落地：任务已按校验通过的草稿创建。';
    default:
      return `状态 ${plan.state} 不能确认。`;
  }
}

export function planCardTitle(plan: PlanRecord): string {
  const name = typeof plan.name === 'string' ? plan.name.trim() : '';
  if (name.length > 0) {
    return name;
  }
  const id = typeof plan.plan_id === 'string' ? plan.plan_id : '';
  return `计划 #${id.slice(0, 8) || '????????'}`;
}

/** Tasks the card renders: the validated snapshot when present, else the draft. */
export function planTaskList(plan: PlanRecord): PlanDraftTask[] {
  const normalized = plan.validation?.normalized?.tasks;
  if (Array.isArray(normalized) && normalized.length > 0) {
    return normalized;
  }
  const draft = plan.draft?.tasks;
  return Array.isArray(draft) ? draft : [];
}

export function planValidationErrors(plan: PlanRecord): PlanValidationError[] {
  const errors = plan.validation?.errors;
  return Array.isArray(errors) ? errors : [];
}

export function planValidationWarnings(plan: PlanRecord): PlanValidationError[] {
  const warnings = plan.validation?.warnings;
  return Array.isArray(warnings) ? warnings : [];
}

export function planTaskKey(task: PlanDraftTask, index: number): string {
  const key = typeof task.key === 'string' ? task.key.trim() : '';
  return key.length > 0 ? key : `#${index + 1}`;
}

export function planTaskAgent(task: PlanDraftTask): string {
  const agent = typeof task.agent === 'string' ? task.agent.trim() : '';
  return agent.length > 0 ? agent : '（未指定）';
}

export function planTaskRoleLabel(task: PlanDraftTask): string {
  return task.role === 'reviewer' ? '评审' : '作者';
}

export function planTaskWritePaths(task: PlanDraftTask): string[] {
  return Array.isArray(task.write_paths)
    ? task.write_paths.filter((value): value is string => typeof value === 'string')
    : [];
}

export function planTaskDependencies(task: PlanDraftTask): string[] {
  return Array.isArray(task.dependsOn)
    ? task.dependsOn.filter((value): value is string => typeof value === 'string')
    : [];
}

export function planTaskCount(plan: PlanRecord): number {
  return planTaskList(plan).length;
}

export function planReviewerCount(plan: PlanRecord): number {
  return planTaskList(plan).filter((task) => task.role === 'reviewer').length;
}

export function planLandedTasks(plan: PlanRecord): PlanLandedTask[] {
  const landed = plan.landed_tasks;
  if (!Array.isArray(landed)) {
    return [];
  }
  return landed.filter(
    (entry): entry is PlanLandedTask =>
      Boolean(entry) && typeof entry.task_id === 'string' && typeof entry.key === 'string',
  );
}

export function canConfirmPlan(plan: PlanRecord): boolean {
  return plan.state === 'validated' && plan.validation?.ok !== false;
}

/** Why the confirm button is unavailable; null when it is available. */
export function planConfirmBlockedReason(plan: PlanRecord): string | null {
  switch (plan.state) {
    case 'draft':
      return '需要先校验该计划。';
    case 'rejected':
      return '计划未通过校验，不能落地。';
    case 'confirmed':
    case 'landed':
      return '该计划已确认，不会重复创建任务。';
    case 'validated':
      return plan.validation?.ok === false ? '校验结果不是通过，不能确认。' : null;
    default:
      return `状态 ${plan.state} 不能确认。`;
  }
}

function planTimestamp(plan: PlanRecord): number {
  const raw = plan.updated_at ?? plan.landed_at ?? plan.confirmed_at ?? plan.created_at;
  const parsed = raw == null ? Number.NaN : Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pick the newer of two snapshots of the same plan. `updated_at` is written by
 * every plan mutation, so a list response that started before a confirmation
 * (or a draft edit) cannot overwrite the fresher local row.
 */
export function newerPlan(current: PlanRecord | null | undefined, incoming: PlanRecord): PlanRecord {
  if (!current) {
    return incoming;
  }
  const currentAt = planTimestamp(current);
  const incomingAt = planTimestamp(incoming);
  if (incomingAt > currentAt) {
    return incoming;
  }
  if (incomingAt < currentAt) {
    return current;
  }
  // Same millisecond (or both unparsable): prefer the row that is further
  // along, but never prefer "validated" over an equally new rejection.
  const currentRank = PLAN_STATE_RANK[current.state] ?? -1;
  const incomingRank = PLAN_STATE_RANK[incoming.state] ?? -1;
  return incomingRank >= currentRank ? incoming : current;
}

/**
 * Merge a fresh `plan_list` response into the local rows. Membership comes
 * from the server list (a plan that fell out of the window disappears), while
 * every surviving row keeps whichever snapshot is newer.
 */
export function mergePlanRows(
  current: readonly PlanRecord[] | null | undefined,
  incoming: readonly PlanRecord[] | null | undefined,
): PlanRecord[] {
  const byId = new Map<string, PlanRecord>();
  for (const row of current ?? []) {
    if (row && typeof row.plan_id === 'string' && row.plan_id.length > 0) {
      byId.set(row.plan_id, row);
    }
  }
  const merged: PlanRecord[] = [];
  for (const row of incoming ?? []) {
    if (!row || typeof row.plan_id !== 'string' || row.plan_id.length === 0) {
      continue;
    }
    merged.push(newerPlan(byId.get(row.plan_id), row));
  }
  return merged.sort((left, right) => planTimestamp(right) - planTimestamp(left));
}

/** Replace one plan in place (used after `plan_status` / `plan_confirm`). */
export function upsertPlan(
  current: readonly PlanRecord[],
  incoming: PlanRecord,
): PlanRecord[] {
  const next = [...current];
  const index = next.findIndex((row) => row.plan_id === incoming.plan_id);
  if (index >= 0) {
    next[index] = newerPlan(next[index], incoming);
  } else {
    next.push(incoming);
  }
  return next.sort((left, right) => planTimestamp(right) - planTimestamp(left));
}

/**
 * Which cards the chat banner shows: every unlanded plan, plus the newest
 * landed plan while it is still the newest plan and its result is recent
 * enough to be the thing the user just did. Older landed plans are history and
 * stay only in `plan_status` / the audit trail.
 */
export function visibleChatPlans(
  plans: readonly PlanRecord[],
  now = Date.now(),
  limit = VISIBLE_PLAN_LIMIT,
): PlanRecord[] {
  // Callers keep the list newest-first, but the rule is order-independent.
  const ordered = [...plans].sort((left, right) => planTimestamp(right) - planTimestamp(left));
  const active = ordered.filter((plan) => plan.state !== 'landed');
  const newest = ordered[0];
  const result = active.slice(0, limit);
  if (newest != null && newest.state === 'landed') {
    const landedAtRaw = newest.landed_at ?? newest.updated_at ?? newest.created_at;
    const landedAt = landedAtRaw == null ? Number.NaN : Date.parse(landedAtRaw);
    const fresh = !Number.isFinite(landedAt) || now - landedAt <= RECENT_LANDING_MS;
    if (fresh) {
      result.push(newest);
    }
  }
  return result.slice(0, limit);
}

/* ------------------------------------------------------------------ *
 * Validation wording
 * ------------------------------------------------------------------ */

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function listText(values: unknown): string {
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string').join('、')
    : '';
}

/** "任务 a" / "任务 #2" / null when the error is plan-level. */
export function planErrorTaskLabel(error: PlanValidationError): string | null {
  const key = asText(error.key).trim();
  if (key.length > 0) {
    return `任务 ${key}`;
  }
  if (typeof error.index === 'number' && Number.isFinite(error.index) && error.index >= 0) {
    return `任务 #${error.index + 1}`;
  }
  return null;
}

/**
 * A readable sentence for one structured error. Every branch names the task
 * and the concrete field/paths/cycle the engine reported, so the card never
 * just repeats a machine code.
 */
export function planErrorText(error: PlanValidationError): string {
  const task = planErrorTaskLabel(error);
  // Trailing space keeps Latin keys readable next to Chinese copy
  // ("任务 rc 是 Reviewer…" rather than "任务 rc是 Reviewer…").
  const at = task == null ? '' : `${task} `;
  switch (error.code) {
    case 'plan_unknown_field':
      return `计划含有未知字段 '${asText(error.field)}'。`;
    case 'plan_unknown_task_field':
      return `${at}含有未知字段 '${asText(error.field)}'。`;
    case 'plan_tasks_required':
      return 'PlanDraft 必须包含 tasks 数组。';
    case 'plan_empty':
      return '计划至少需要一个任务。';
    case 'plan_too_large': {
      const count = typeof error.tasks === 'number' ? error.tasks : null;
      const limit = typeof error.limit === 'number' ? error.limit : null;
      return `计划任务数${count == null ? '' : ` ${count}`}超过上限${limit == null ? '' : ` ${limit}`}。`;
    }
    case 'plan_chat_mismatch':
      return `传入的 chat_id '${asText(error.chat_id)}' 与草稿内的 '${asText(error.draft_chat_id)}' 不一致。`;
    case 'plan_chat_not_found':
      return `群聊不存在：${asText(error.chat_id)}。`;
    case 'plan_task_invalid':
      return `${at}必须是对象。`;
    case 'plan_key_required':
      return `${at}缺少非空的 key。`;
    case 'plan_key_invalid':
      return `${at}的 key 过长。`;
    case 'plan_duplicate_key':
      return `任务 key '${asText(error.key)}' 重复。`;
    case 'plan_key_shadows_task':
      return `任务 key '${asText(error.key)}' 与已有任务 ID 冲突，请换一个 plan key。`;
    case 'plan_agent_required':
      return `${at}缺少成员（agent）。`;
    case 'plan_no_executors':
      return `${at}无法校验：当前没有配置任何执行器。`;
    case 'plan_member_not_executor':
      return `${at}的成员 '${asText(error.agent)}' 不是已配置的执行器。`;
    case 'plan_member_not_in_chat':
      return `${at}的成员 '${asText(error.agent)}' 不是该群聊的参与者。`;
    case 'plan_prompt_required':
      return `${at}缺少 prompt。`;
    case 'plan_prompt_too_long':
      return `${at}的 prompt 过长。`;
    case 'plan_field_invalid':
      return `${at}字段 '${asText(error.field) || '?'}' 不合法。`;
    case 'plan_role_invalid':
      return `${at}的 role 只能是 author 或 reviewer。`;
    case 'plan_review_of_required':
      return `${at}是 Reviewer，必须指定 review_of。`;
    case 'plan_review_of_without_reviewer':
      return `${at}声明了 review_of，但 role 不是 reviewer。`;
    case 'plan_write_paths_invalid':
      return `${at}的 write_paths 不合法。`;
    case 'reviewer_cannot_write':
      return `${at}是 Reviewer，不能声明写范围。`;
    case 'plan_depends_on_invalid':
      return `${at}的 dependsOn 不合法。`;
    case 'plan_self_dependency':
      return `${at}依赖了自己。`;
    case 'plan_unknown_dependency':
      return `${at}依赖的 '${asText(error.dependency)}' 既不是计划内 key，也不是已有任务。`;
    case 'plan_review_of_unknown':
      return `${at}的评审目标 '${asText(error.review_of)}' 既不是计划内 key，也不是已有任务。`;
    case 'plan_review_of_not_completed':
      return `${at}的评审目标 '${asText(error.review_of)}' 当前是 ${asText(error.state)}；已存在的评审目标必须是 COMPLETED。`;
    case 'plan_dependency_cycle': {
      const cycle = Array.isArray(error.cycle)
        ? error.cycle.filter((value): value is string => typeof value === 'string')
        : [];
      return `依赖成环：${cycle.length > 0 ? cycle.join(' → ') : '（未给出路径）'}。`;
    }
    case 'reviewer_requires_worktree':
      return `${at}是 Reviewer，但当前 workspace 模式 '${asText(error.workspace_mode) || 'shared'}' 无法强制只读；Reviewer 必须在真实 worktree 中运行。`;
    case 'plan_write_range_conflict': {
      const tasks = Array.isArray(error.tasks) ? error.tasks : [];
      const left = asText(tasks[0]);
      const right = asText(tasks[1]);
      const paths = listText(error.overlapping_paths);
      const pending = asText(error.pending_task_id);
      const who = pending.length > 0
        ? `任务 '${left}' 与待执行任务 ${pending}`
        : `任务 '${left}' 与 '${right}'`;
      return `${who} 的写范围重叠（${paths || '未给出路径'}），但没有依赖排序；请加 dependsOn 串行化。`;
    }
    case 'plan_write_range_running':
      return `${at}与正在运行的任务 ${asText(error.running_task_id)} 写范围重叠；会被停放等待写槽。`;
    default:
      return asText(error.message).trim() || `未识别的校验错误：${error.code}`;
  }
}

/** Short machine code shown next to the sentence (auditable, not the message). */
export function planErrorCode(error: PlanValidationError): string {
  return error.code;
}

/** A warning sentence; warnings never block confirmation. */
export function planWarningText(error: PlanValidationError): string {
  return planErrorText(error);
}

/* ------------------------------------------------------------------ *
 * Confirm failure (engine protocol errors)
 * ------------------------------------------------------------------ */

export interface PlanProtocolError {
  code: string;
  status: number | null;
  message: string;
  details: Record<string, unknown>;
}

/**
 * `plan_confirm` failures reach the renderer as `{ok:false,error}` where the
 * error text is the engine's structured JSON body. Parse it defensively: an
 * unreadable message must still be shown verbatim.
 */
export function parsePlanProtocolError(raw: unknown): PlanProtocolError | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const text = raw.trim();
  if (text.length === 0) {
    return null;
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.error !== 'string') {
      return null;
    }
    return {
      code: record.error,
      status: typeof record.status === 'number' ? record.status : null,
      message: typeof record.message === 'string' ? record.message : record.error,
      details: record,
    };
  } catch {
    return null;
  }
}

export interface PlanConfirmFailure {
  code: string | null;
  title: string;
  detail: string;
}

/**
 * Phase 3.5 fold-in E-3: a 2xx confirmation whose body cannot be parsed is an
 * unknown outcome. The copy must say so and point at the refreshed snapshot --
 * never "确认已提交" beside an error, because that reads as a success prompt.
 */
export const MALFORMED_CONFIRM_ERROR =
  '引擎返回了无法识别的确认结果，无法确认任务是否已创建；已重新读取计划状态，请以卡片当前状态为准。';

const CONFIRM_FAILURE_TEXT: Record<string, { title: string; detail: string }> = {
  forbidden: {
    title: '只有用户可以确认',
    detail: '当前凭据没有确认权限（403）。计划只会因用户确认而落地，Muse/执行器不能确认。',
  },
  plan_not_validated: {
    title: '计划尚未校验',
    detail: '该计划不是“已校验”状态，不能确认；请先校验。',
  },
  plan_invalid: {
    title: '计划不再满足校验规则',
    detail: '确认时重新校验失败，计划已转为“已拒绝”；请修正草稿后重新校验。',
  },
  plan_stale_validation: {
    title: '校验已过期',
    detail: '草稿在校验后发生了变化，已退回“草稿”；请重新校验后再确认。',
  },
  plan_already_confirmed: {
    title: '计划已确认',
    detail: '该计划已确认或已落地，不会重复创建任务。',
  },
  plan_landing_failed: {
    title: '落地失败（可见失败）',
    detail: '创建任务时出错；已创建的任务会保留在下方落地结果里，请按计划证据 §9 手工处理剩余任务。',
  },
  plan_not_found: {
    title: '计划不存在',
    detail: '该计划可能已被删除或 plan_id 无效。',
  },
};

/** Turn a failed `plan_confirm` into card copy that never claims success. */
export function describePlanConfirmFailure(raw: unknown): PlanConfirmFailure {
  const parsed = parsePlanProtocolError(raw);
  if (parsed == null) {
    const fallback = typeof raw === 'string' && raw.trim().length > 0
      ? raw.trim()
      : '引擎未返回错误详情。';
    return { code: null, title: '确认失败', detail: fallback };
  }
  const known = CONFIRM_FAILURE_TEXT[parsed.code];
  const status = parsed.status == null ? '' : `HTTP ${parsed.status} · `;
  if (known) {
    return {
      code: parsed.code,
      title: known.title,
      detail: `${known.detail}（${status}${parsed.code}）`,
    };
  }
  return {
    code: parsed.code,
    title: '确认失败',
    detail: `${parsed.message}（${status}${parsed.code}）`,
  };
}

/* ------------------------------------------------------------------ *
 * Defensive normalisation
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Coerce an engine payload into a `PlanRecord` without inventing values.
 * Returns null only when the payload has no usable plan id.
 */
export function normalizePlan(raw: unknown): PlanRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  const planId = typeof raw.plan_id === 'string' ? raw.plan_id : '';
  if (planId.length === 0) {
    return null;
  }
  const record: PlanRecord = {
    plan_id: planId,
    state: typeof raw.state === 'string' ? raw.state : 'draft',
  };
  if (typeof raw.chat_id === 'string' || raw.chat_id === null) {
    record.chat_id = raw.chat_id as string | null;
  }
  if (typeof raw.name === 'string' || raw.name === null) {
    record.name = raw.name as string | null;
  }
  if (typeof raw.description === 'string' || raw.description === null) {
    record.description = raw.description as string | null;
  }
  record.draft = isRecord(raw.draft) ? (raw.draft as PlanRecord['draft']) : null;
  record.validation = isRecord(raw.validation)
    ? (raw.validation as PlanValidation)
    : null;
  if (typeof raw.landing_error === 'string' || raw.landing_error === null) {
    record.landing_error = raw.landing_error as string | null;
  }
  if (Array.isArray(raw.landed_tasks)) {
    record.landed_tasks = raw.landed_tasks as PlanLandedTask[];
  }
  const copyTimestamp = (
    key:
      | 'validated_at'
      | 'validated_hash'
      | 'confirmed_by'
      | 'confirmed_at'
      | 'landed_at'
      | 'created_by'
      | 'created_at'
      | 'updated_at',
  ): void => {
    const value = raw[key];
    if (typeof value === 'string' || value === null) {
      record[key] = value;
    }
  };
  for (const key of [
    'validated_at',
    'validated_hash',
    'confirmed_by',
    'confirmed_at',
    'landed_at',
    'created_by',
    'created_at',
    'updated_at',
  ] as const) {
    copyTimestamp(key);
  }
  return record;
}