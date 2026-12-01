/**
 * Phase 2.3 front-end model for the Q12 queue policy (Q12=B).
 *
 * Pure helpers only (no React, no DOM globals) so the wording rules can be
 * exercised with `node --test`. The engine already reports everything the UI
 * needs:
 *
 *  - `task_list` rows: `pending_reason` + `queue_position` while PENDING;
 *  - `task_status.queue`: same fields plus `queued_ms` / `timeout_ms`;
 *  - `task_start` failure: `task queue is full (N/M) …` (code `queue_full`).
 *
 * Nothing here invents a position, a wait time or a timeout: when the engine
 * omits a field the UI says it is unknown instead of guessing.
 */

import type { TaskQueueInfo } from '../types';

export type QueueTone = 'neutral' | 'warning' | 'error';

/** Why a PENDING task is not running. Values come from `_queueInfo` in the engine. */
export const QUEUE_REASON_LABELS: Record<string, string> = {
  ready: '已就绪，等待执行槽位',
  max_parallel: '并发已满，等待其他任务结束',
  dsh_parallel: 'dsh 并发已满，等待其他 dsh 任务结束',
  session_lease: '同一会话有任务在跑，等待它结束',
  not_queued: '不在排队队列中',
  // Phase 3.1 (3.1 review E-4): a shared/non-worktree task must hold the one
  // exclusive write slot, so later cards wait for it instead of writing over it.
  write_slot: '等待独占写槽（共享工作区同一时间只允许一个任务写入）',
  // Phase 3.2: an overlapping declared write range waits for the running owner.
  write_overlap: '写范围与运行中任务重叠，等待写槽',
  // Phase 3.3: DAG scheduling — dependents stay PENDING, not failed.
  waiting_on_dependency: '等待依赖任务完成',
  dependency_failed: '依赖任务失败，本任务将随之失败',
  // The card's own names, so a future engine that renames the reason still
  // renders something a reader can act on instead of a raw token.
  queue_full: '队列已满',
};

export function queueReasonLabel(reason: string | null | undefined): string {
  if (reason == null || reason.trim().length === 0) {
    return '等待中（引擎未给出原因）';
  }
  return QUEUE_REASON_LABELS[reason] ?? reason;
}

/** "45 秒" / "2 分 10 秒" / "1 小时 5 分" — never a fake precision. */
export function formatWait(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) {
    return '未知';
  }
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours} 小时 ${minutes} 分`;
  }
  if (minutes > 0) {
    return `${minutes} 分 ${seconds} 秒`;
  }
  return `${seconds} 秒`;
}

/** Remaining ms before the queue window expires; null when the engine gives no window. */
export function queueRemainingMs(
  queue: Pick<TaskQueueInfo, 'queued_ms' | 'timeout_ms'> | null | undefined,
  now = Date.now(),
): number | null {
  void now;
  const waited = queue?.queued_ms;
  const timeout = queue?.timeout_ms;
  if (waited == null || timeout == null || !Number.isFinite(waited) || !Number.isFinite(timeout)) {
    return null;
  }
  if (timeout <= 0) {
    return null;
  }
  return Math.max(0, timeout - waited);
}

export interface TaskQueueView {
  /** FIFO position, 1-based; null when the engine did not report one. */
  position: number | null;
  pendingReason: string;
  reasonLabel: string;
  waitedLabel: string;
  /** "约剩 8 分 12 秒" or null when there is no window. */
  remainingLabel: string | null;
  expired: boolean;
  tone: QueueTone;
  title: string;
  detail: string;
}

/**
 * One sentence the task list / detail / inspector can render directly.
 *
 * `expired` is true once the queue window has passed. The engine settles such
 * a task as FAILED/queue_timeout; until that write lands the UI says "已超时,
 * 等待结算" rather than silently dropping the row or showing it as running.
 */
export function taskQueueView(
  queue: TaskQueueInfo | null | undefined,
  now = Date.now(),
): TaskQueueView | null {
  if (queue == null) {
    return null;
  }
  void now;
  const position =
    queue.position != null && Number.isFinite(queue.position) && queue.position > 0
      ? Math.floor(queue.position)
      : null;
  const waitedLabel = formatWait(queue.queued_ms);
  const remaining = queueRemainingMs(queue, now);
  const expired = remaining === 0 && queue.timeout_ms != null;
  const reasonLabel = queueReasonLabel(queue.pending_reason);
  const remainingLabel =
    remaining != null && remaining > 0 ? `约剩 ${formatWait(remaining)}后超时` : null;

  const title = position != null ? `排队第 ${position} 位` : '排队中';
  const parts = [reasonLabel, `已等待 ${waitedLabel}`];
  if (remainingLabel != null) {
    parts.push(remainingLabel);
  }
  if (expired) {
    parts.push('已超时，等待引擎结算');
  }

  return {
    position,
    pendingReason: queue.pending_reason,
    reasonLabel,
    waitedLabel,
    remainingLabel,
    expired,
    tone: expired ? 'error' : position != null ? 'warning' : 'neutral',
    title,
    detail: parts.join(' · '),
  };
}

/**
 * Compact list-row hint: "第 3 位 · 并发已满". Returns null when the engine
 * did not report anything (non-pending task or an older engine).
 */
export function taskRowQueueHint(row: {
  queuePosition: number | null;
  pendingReason: string | null;
}): string | null {
  const reason =
    row.pendingReason != null && row.pendingReason.trim().length > 0
      ? queueReasonLabel(row.pendingReason)
      : null;
  const position =
    row.queuePosition != null && Number.isFinite(row.queuePosition) && row.queuePosition > 0
      ? Math.floor(row.queuePosition)
      : null;
  if (position == null && reason == null) {
    return null;
  }
  if (position == null) {
    return reason;
  }
  const prefix = `第 ${position} 位`;
  return reason == null ? prefix : `${prefix} · ${reason}`;
}

export type TaskStartErrorKind = 'queue_full' | 'other';

export interface TaskStartErrorView {
  kind: TaskStartErrorKind;
  title: string;
  detail: string;
  queueSize: number | null;
  queueLimit: number | null;
}

const QUEUE_FULL = /queue is full\s*\((\d+)\s*\/\s*(\d+)\)/i;

/**
 * Turn the engine's `task_start` failure text into something a person can act
 * on. A queue cap rejection carries no task id by design (the engine checks
 * before allocating a row), so the notice must say that explicitly.
 */
export function parseTaskStartError(message: string | null | undefined): TaskStartErrorView {
  const raw = typeof message === 'string' ? message.trim() : '';
  const match = QUEUE_FULL.exec(raw);
  if (match != null) {
    const queueSize = Number(match[1]);
    const queueLimit = Number(match[2]);
    return {
      kind: 'queue_full',
      title: '任务队列已满，任务未创建',
      detail:
        `当前排队 ${queueSize}/${queueLimit}。请等待运行中的任务结束或取消排队任务后再派发；`
        + '队列已满时引擎不会创建任务行，也不会产生孤儿任务。',
      queueSize,
      queueLimit,
    };
  }
  return {
    kind: 'other',
    title: '任务创建失败',
    detail: raw.length > 0 ? raw : '引擎未返回错误详情。',
    queueSize: null,
    queueLimit: null,
  };
}