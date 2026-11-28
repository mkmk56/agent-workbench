/**
 * Phase 2.3 front-end model for chat delivery queues.
 *
 * The engine has two delivery concepts the chat surfaces must not confuse:
 *
 *  - `queued` / `pending` / `retry`: still waiting, will be sent automatically;
 *  - `held`: Q12 failure stop — the round before it failed, so the engine
 *    pauses the message and never auto-sends it. The card requires it to read
 *    as *paused*, not as "still queued".
 *
 * Pure helpers (no React, no DOM) so `node --test` can pin the wording.
 */

import type { ChatDelivery, ChatMessage, ChatParticipant } from '../types';

export type DeliveryTone = 'neutral' | 'accent' | 'success' | 'warning' | 'error';

export interface DeliveryMeta {
  label: string;
  tone: DeliveryTone;
  /** One line of why, when the state needs explaining. */
  hint: string | null;
}

const DELIVERY_META: Record<string, DeliveryMeta> = {
  pending: { label: '待投递', tone: 'neutral', hint: null },
  queued: { label: '排队中', tone: 'neutral', hint: '正在等待执行器空闲，稍后会自动外发。' },
  retry: { label: '重试中', tone: 'warning', hint: '上次投递未成功，引擎会按退避重试。' },
  dispatched: { label: '已派发', tone: 'accent', hint: '已创建任务，等待执行器开始处理。' },
  delivered: { label: '已投递', tone: 'accent', hint: null },
  stored: { label: '已存储', tone: 'neutral', hint: null },
  visible: { label: '可见', tone: 'neutral', hint: null },
  answered: { label: '已回复', tone: 'success', hint: null },
  // Q12 failure stop (2.3): explicitly paused, not queued.
  held: {
    label: '已暂停',
    tone: 'warning',
    hint: '失败即停：上一条任务失败，这条消息不会自动外发；请确认后重新发送。',
  },
  skipped: { label: '已跳过', tone: 'neutral', hint: null },
  failed: { label: '投递失败', tone: 'error', hint: null },
  dead_letter: { label: '投递失败', tone: 'error', hint: '重试已耗尽，引擎不再自动投递。' },
};

export function deliveryStatusMeta(status: string | null | undefined): DeliveryMeta | null {
  if (status == null || status.trim().length === 0) {
    return null;
  }
  return DELIVERY_META[status] ?? { label: status, tone: 'neutral', hint: null };
}

/**
 * The label a chat bubble shows for a message.
 *
 * Delivery rows win over the message-row aggregate when they disagree, because
 * the row aggregate can lag behind a delivery transition (holding a delivery
 * does not rewrite the message row). A held delivery must never render as
 * queued.
 */
export function messageDeliveryStatus(message: ChatMessage): DeliveryMeta | null {
  const deliveries = message.deliveries ?? [];
  const statuses = deliveries.map((delivery) => delivery.status);
  if (statuses.includes('held')) {
    return DELIVERY_META.held;
  }
  if (statuses.includes('failed') || statuses.includes('dead_letter')) {
    return DELIVERY_META.failed;
  }
  const row = deliveryStatusMeta(message.status);
  if (row != null) {
    return row;
  }
  if (statuses.includes('queued') || statuses.includes('pending') || statuses.includes('retry')) {
    return DELIVERY_META.queued;
  }
  return null;
}

/** The engine's reason for the paused/held delivery, when it recorded one. */
export function heldDeliveryReason(message: ChatMessage): string | null {
  const held = (message.deliveries ?? []).find((delivery) => delivery.status === 'held');
  const error = held?.error?.trim();
  return error != null && error.length > 0 ? error : null;
}

/* ------------------------------------------------------------------ *
 * Chat-level queue banner (chat_status.participants)
 * ------------------------------------------------------------------ */

export interface AgentQueueState {
  agent: string;
  /** pending + queued + retry: still waiting, will auto-send. */
  queued: number;
  /** Q12 failure stop: paused, never auto-sent. */
  held: number;
  failed: number;
}

function count(statuses: Record<string, number> | undefined, names: readonly string[]): number {
  if (statuses == null) {
    return 0;
  }
  let total = 0;
  for (const name of names) {
    const value = Number(statuses[name] ?? 0);
    if (Number.isFinite(value) && value > 0) {
      total += value;
    }
  }
  return total;
}

/** One participant's queue state, or null when nothing is waiting on it. */
export function agentQueueState(participant: ChatParticipant): AgentQueueState | null {
  const statuses = participant.delivery_status ?? {};
  const queued = count(statuses, ['pending', 'queued', 'retry'])
    || Number(participant.pending_deliveries ?? 0);
  const held = count(statuses, ['held']);
  const failed = count(statuses, ['failed', 'dead_letter']);
  if (queued === 0 && held === 0 && failed === 0) {
    return null;
  }
  return { agent: participant.id, queued, held, failed };
}

export interface ChatQueueSummary {
  agents: AgentQueueState[];
  queued: number;
  held: number;
  failed: number;
}

export function chatQueueSummary(participants: readonly ChatParticipant[]): ChatQueueSummary {
  const agents: AgentQueueState[] = [];
  for (const participant of participants) {
    const state = agentQueueState(participant);
    if (state != null) {
      agents.push(state);
    }
  }
  return {
    agents,
    queued: agents.reduce((sum, agent) => sum + agent.queued, 0),
    held: agents.reduce((sum, agent) => sum + agent.held, 0),
    failed: agents.reduce((sum, agent) => sum + agent.failed, 0),
  };
}

export interface ChatQueueNotice {
  tone: 'warning' | 'info';
  title: string;
  detail: string;
}

/**
 * The banner text for a chat. Held rows dominate: they are the ones the reader
 * must act on, and describing them as "queued" would be a lie. A chat with
 * only normal queueing gets an informational line; nothing waiting yields null
 * so the banner disappears entirely.
 */
export function chatQueueNotice(summary: ChatQueueSummary): ChatQueueNotice | null {
  if (summary.held > 0) {
    const names = summary.agents
      .filter((agent) => agent.held > 0)
      .map((agent) => `${agent.agent} ${agent.held} 条`)
      .join('、');
    const queuedNote =
      summary.queued > 0 ? `另有 ${summary.queued} 条仍在正常排队，会自动外发。` : '没有其他排队中的消息。';
    return {
      tone: 'warning',
      title: `${summary.held} 条排队消息已暂停（失败即停）`,
      detail: `${names} 因上一条任务失败被引擎暂停，不会自动外发；请确认后重新发送。${queuedNote}`,
    };
  }
  if (summary.queued > 0) {
    const names = summary.agents
      .filter((agent) => agent.queued > 0)
      .map((agent) => `${agent.agent} ${agent.queued} 条`)
      .join('、');
    return {
      tone: 'info',
      title: `${summary.queued} 条消息排队中`,
      detail: `${names} 等待执行器空闲后自动外发。`,
    };
  }
  return null;
}

/** Delivery rows with a held state, for per-message rendering. */
export function heldDeliveries(message: ChatMessage): ChatDelivery[] {
  return (message.deliveries ?? []).filter((delivery) => delivery.status === 'held');
}