/**
 * Phase 2.5 (Q15=B) — front-end model for strong delivery receipts.
 *
 * The engine has two different facts and the UI must not blend them
 * (cross-review P2.5 E-4):
 *
 *  - the *delivery* fact: how far the handoff to each recipient got —
 *    `queued -> delivered -> read -> replied`;
 *  - the *conclusion* fact: the message/transport `status` (queued, held,
 *    failed, answered …), which the 2.3 status chip already renders.
 *
 * This module renders only the delivery fact. The rule that matters is the
 * card's acceptance: **`delivered` is never shown unless the receiver
 * acknowledged the handoff**. The engine declares that via `receipt_state` or
 * `acked_at`/`ack_source`; a bare transport `status === 'delivered'` from a
 * pre-2.5 row is downgraded to `queued` instead of being believed.
 *
 * Failure words (`held`/`failed`/`skipped`) stay themselves and are excluded
 * from the four-state row: the 2.3 queue surfaces already own the paused /
 * failed wording, and printing a paused delivery as `queued` (or as `delivered`)
 * would be a lie.
 *
 * Pure helpers (no React, no DOM) so `node --test` can pin every rule.
 */

import type { ChatDelivery, ChatMessage, ChatParticipantId, ChatReceipt } from '../types';

export type ReceiptState = 'queued' | 'delivered' | 'read' | 'replied';
export type ReceiptFailureState = 'failed' | 'held' | 'skipped';
export type ReceiptTone = 'neutral' | 'accent' | 'success' | 'warning' | 'error';

/** Display order; also the advancement order. */
export const RECEIPT_STATES: readonly ReceiptState[] = [
  'queued',
  'delivered',
  'read',
  'replied',
];

const RECEIPT_RANK: Record<ReceiptState, number> = {
  queued: 0,
  delivered: 1,
  read: 2,
  replied: 3,
};

const RECEIPT_STATE_SET = new Set<string>(RECEIPT_STATES);
const FAILURE_SET = new Set<string>(['failed', 'held', 'skipped']);

export function isReceiptState(value: string | null | undefined): value is ReceiptState {
  return value != null && RECEIPT_STATE_SET.has(value);
}

export function isReceiptFailureState(
  value: string | null | undefined,
): value is ReceiptFailureState {
  return value != null && FAILURE_SET.has(value);
}

export function receiptRank(state: string | null | undefined): number {
  return isReceiptState(state) ? RECEIPT_RANK[state] : -1;
}

export interface ReceiptMeta {
  state: ReceiptState;
  label: string;
  tone: ReceiptTone;
  /** One line explaining what the state does and does not claim. */
  hint: string;
}

const RECEIPT_META: Record<ReceiptState, ReceiptMeta> = {
  // Product copy mirrors docs/CHAT_BACKEND.md §7: creating a task is not
  // delivery, so the first state deliberately reads "未确认", not "已发送".
  queued: {
    state: 'queued',
    label: '未确认',
    tone: 'neutral',
    hint: '尚未收到接收方确认；创建任务/排队不算送达。',
  },
  delivered: {
    state: 'delivered',
    label: '已送达',
    tone: 'accent',
    hint: '接收方执行器已确认接手（ACK）；这不等于已读或已回复。',
  },
  read: {
    state: 'read',
    label: '已读',
    tone: 'success',
    hint: '接收方已通过读取面拉取到这条消息。',
  },
  replied: {
    state: 'replied',
    label: '已回复',
    tone: 'success',
    hint: '接收方已回复（reply_to 或任务结论）。',
  },
};

export function receiptMeta(state: string | null | undefined): ReceiptMeta | null {
  return isReceiptState(state) ? RECEIPT_META[state] : null;
}

/** Raw fields a receipt can be derived from (a delivery row or a receipt row). */
export interface ReceiptSource {
  status?: string | null;
  receipt_state?: string | null;
  state?: string | null;
  acked_at?: string | null;
  ack_source?: string | null;
  read_at?: string | null;
  replied_at?: string | null;
}

function has(value: string | null | undefined): boolean {
  return value != null && value.trim().length > 0;
}

/**
 * True only when the row records a receiver acknowledgement. A transport
 * status word alone is not proof (that is the whole point of Q15=B).
 */
export function hasReceiverAck(source: ReceiptSource): boolean {
  if (has(source.acked_at) || has(source.read_at) || has(source.replied_at)) {
    return true;
  }
  // The engine writes an ACK source ('executor', 'pty', 'reply', 'read',
  // 'legacy-unverified') whenever it records a real handoff.
  if (has(source.ack_source)) {
    return true;
  }
  return isReceiptState(source.receipt_state) && source.receipt_state !== 'queued';
}

/**
 * The honest receipt state of one row.
 *
 * Timestamps and the engine-declared `receipt_state`/`state` win. A bare
 * transport `status` may only tell us about failure and waiting; it may never
 * upgrade a row to `delivered`.
 */
export function receiptStateOf(
  source: ReceiptSource,
): ReceiptState | ReceiptFailureState | 'visible' | 'stored' | null {
  const declared = source.receipt_state ?? source.state ?? null;
  const status = source.status ?? null;
  // A reply is the strongest proof: the receiver saw the message and answered
  // it, so even a row parked/failed afterwards reports `replied` (backend
  // `deriveReceiptState()` has the same first branch).
  if (has(source.replied_at) || declared === 'replied') {
    return 'replied';
  }
  // Cross-review P2.5 E-R6: failure/park outranks the read/ACK milestones, in
  // the exact order of `src/receipts.js#deriveReceiptState()` (E-R1). E-1 keeps
  // `read_at` on a delivery that is still queued for dispatch; when that row is
  // later parked by the Q12 failure stop or fails to launch, the public receipt
  // must say `held`/`failed` instead of claiming the message was read — the 2.3
  // pause banner and a "已读" chip must never coexist for the same recipient.
  if (isReceiptFailureState(declared)) {
    return declared;
  }
  if (status === 'held') {
    return 'held';
  }
  if (status === 'failed' || status === 'dead_letter') {
    return 'failed';
  }
  if (status === 'skipped') {
    return 'skipped';
  }
  // Engine-declared milestones (it only writes these on real events).
  if (has(source.read_at) || declared === 'read') {
    return 'read';
  }
  if (
    has(source.acked_at)
    || has(source.ack_source)
    || declared === 'delivered'
  ) {
    return 'delivered';
  }
  // Observer words pass through untouched.
  if (declared === 'visible' || declared === 'stored') {
    return declared;
  }
  if (status === 'visible') {
    return 'visible';
  }
  if (status == null && declared == null) {
    return null;
  }
  // Still waiting — including a pre-2.5 `delivered` row with no ACK proof.
  return 'queued';
}

export interface RecipientReceipt {
  agent: ChatParticipantId | 'unknown';
  /** Four-state milestone, or the failure word this recipient is stuck in. */
  state: ReceiptState | ReceiptFailureState;
  /** Transport state the receipt came from (queued/dispatched/held/…). */
  status: string;
  meta: ReceiptMeta | null;
  acked_at: string | null;
  ack_source: string | null;
  read_at: string | null;
  replied_at: string | null;
  /** structured | pty — the transport that carried the handoff (Phase 2.7). */
  mode: string | null;
  /** Newest recorded moment, for the detail line. */
  updated_at: string | null;
  /** True for the pre-2.5 backfill (`ack_source='legacy-unverified'`). */
  legacy_unverified: boolean;
  /** True only for the four happy states (what the chip row renders). */
  actionable: boolean;
}

function text(value: string | null | undefined): string | null {
  return has(value) ? (value as string) : null;
}

function fromReceipt(receipt: ChatReceipt): RecipientReceipt | null {
  const state = receiptStateOf({
    status: receipt.status,
    state: receipt.state,
    acked_at: receipt.acked_at,
    ack_source: receipt.ack_source,
    read_at: receipt.read_at,
    replied_at: receipt.replied_at,
  });
  if (state == null || state === 'visible' || state === 'stored') {
    return null;
  }
  return build(receipt.agent, state, receipt.status, receipt, receipt.mode);
}

function fromDelivery(delivery: ChatDelivery): RecipientReceipt | null {
  const state = receiptStateOf({
    status: delivery.status,
    receipt_state: delivery.receipt_state,
    acked_at: delivery.acked_at,
    ack_source: delivery.ack_source,
    read_at: delivery.read_at,
    replied_at: delivery.replied_at,
  });
  if (state == null || state === 'visible' || state === 'stored') {
    return null;
  }
  return build(delivery.agent, state, delivery.status, delivery, delivery.mode);
}

function build(
  agent: ChatParticipantId | 'unknown',
  state: ReceiptState | ReceiptFailureState,
  status: string,
  source: ReceiptSource,
  mode: string | null | undefined,
): RecipientReceipt {
  const legacy = source.ack_source === 'legacy-unverified';
  const moments = [source.acked_at, source.read_at, source.replied_at]
    .filter((value): value is string => has(value))
    .sort();
  return {
    agent,
    state,
    status,
    meta: receiptMeta(state),
    acked_at: text(source.acked_at),
    ack_source: text(source.ack_source),
    read_at: text(source.read_at),
    replied_at: text(source.replied_at),
    mode: text(mode),
    updated_at: moments.length > 0 ? moments[moments.length - 1] : null,
    legacy_unverified: legacy,
    actionable: isReceiptState(state),
  };
}

/**
 * One receipt per recipient.
 *
 * `message.receipts` (the engine's per-recipient view) is authoritative when
 * present; the older `message.deliveries` rows are the fallback so an engine
 * that only exposes transport rows still renders honestly.
 */
export function perRecipientReceipts(message: ChatMessage): RecipientReceipt[] {
  const source =
    message.receipts != null && message.receipts.length > 0
      ? message.receipts.map(fromReceipt)
      : (message.deliveries ?? []).map(fromDelivery);
  const seen = new Set<string>();
  const result: RecipientReceipt[] = [];
  for (const receipt of source) {
    if (receipt == null || seen.has(receipt.agent)) {
      continue;
    }
    seen.add(receipt.agent);
    result.push(receipt);
  }
  return result;
}

/** The four-state chips a bubble renders (failure recipients excluded). */
export function messageReceipts(message: ChatMessage): RecipientReceipt[] {
  return perRecipientReceipts(message).filter((receipt) => receipt.actionable);
}

/** Recipients currently paused/failed — the 2.3 surfaces already show these. */
export function failedReceipts(message: ChatMessage): RecipientReceipt[] {
  return perRecipientReceipts(message).filter((receipt) => !receipt.actionable);
}

/**
 * The message-level aggregate: the least advanced actionable recipient, so one
 * agent's ACK cannot make a two-recipient dispatch look delivered. When every
 * recipient failed, the failure is the aggregate. `null` means no actionable
 * receipt (a user↔user/muse message or an observer-only row).
 */
export function messageReceiptState(
  message: ChatMessage,
): ReceiptState | ReceiptFailureState | null {
  const receipts = perRecipientReceipts(message);
  const actionable = receipts.filter((receipt) => receipt.actionable);
  if (actionable.length > 0) {
    return actionable.reduce<ReceiptState>(
      (lowest, receipt) =>
        receiptRank(receipt.state) < receiptRank(lowest)
          ? (receipt.state as ReceiptState)
          : lowest,
      actionable[0].state as ReceiptState,
    );
  }
  const failures = receipts.filter((receipt) => !receipt.actionable);
  if (failures.length > 0) {
    if (failures.some((receipt) => receipt.state === 'failed')) {
      return 'failed';
    }
    if (failures.some((receipt) => receipt.state === 'held')) {
      return 'held';
    }
    return 'skipped';
  }
  const declared = message.receipt_state ?? null;
  return isReceiptState(declared) || isReceiptFailureState(declared) ? declared : null;
}

export interface ReceiptDetail {
  acked_at: string | null;
  ack_source: string | null;
  read_at: string | null;
  replied_at: string | null;
  legacy_unverified: boolean;
}

/** Timestamps/source of one receipt, for the tooltip and the detail line. */
export function receiptDetail(receipt: RecipientReceipt): ReceiptDetail {
  return {
    acked_at: receipt.acked_at,
    ack_source: receipt.ack_source,
    read_at: receipt.read_at,
    replied_at: receipt.replied_at,
    legacy_unverified: receipt.legacy_unverified,
  };
}

/* ------------------------------------------------------------------ *
 * chat_status.receipts — per-agent four-state counts
 * ------------------------------------------------------------------ */

export interface AgentReceiptCounts {
  agent: string;
  counts: Record<ReceiptState, number>;
  total: number;
}

export interface ChatReceiptSummary {
  agents: AgentReceiptCounts[];
  totals: Record<ReceiptState, number>;
  total: number;
}

const AGENT_ORDER = ['claude', 'dsh', 'agy', 'muse'];

function emptyCounts(): Record<ReceiptState, number> {
  return { queued: 0, delivered: 0, read: 0, replied: 0 };
}

/**
 * Normalize `chat_status.receipts` into the four states per agent.
 *
 * Only `queued/delivered/read/replied` are counted — `held`/`failed` counts
 * stay in the 2.3 queue banner so the chat never shows the same paused row in
 * two places with two words.
 */
export function chatReceiptSummary(
  receipts: Record<string, Record<string, number>> | undefined | null,
): ChatReceiptSummary {
  const totals = emptyCounts();
  const agents: AgentReceiptCounts[] = [];
  if (receipts != null) {
    for (const [agent, raw] of Object.entries(receipts)) {
      const counts = emptyCounts();
      for (const state of RECEIPT_STATES) {
        const value = Number(raw?.[state] ?? 0);
        counts[state] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
      }
      const total = RECEIPT_STATES.reduce((sum, state) => sum + counts[state], 0);
      if (total === 0) {
        continue;
      }
      agents.push({ agent, counts, total });
      for (const state of RECEIPT_STATES) {
        totals[state] += counts[state];
      }
    }
  }
  agents.sort((a, b) => {
    const ai = AGENT_ORDER.indexOf(a.agent);
    const bi = AGENT_ORDER.indexOf(b.agent);
    if (ai !== -1 || bi !== -1) {
      return (ai === -1 ? AGENT_ORDER.length : ai) - (bi === -1 ? AGENT_ORDER.length : bi);
    }
    return a.agent.localeCompare(b.agent);
  });
  const total = RECEIPT_STATES.reduce((sum, state) => sum + totals[state], 0);
  return { agents, totals, total };
}

/** "已回复 2 · 已读 1 · 已送达 3 · 未确认 1" (newest state first, zeros hidden). */
export function formatReceiptCounts(counts: Record<ReceiptState, number>): string {
  const parts: string[] = [];
  for (const state of [...RECEIPT_STATES].reverse()) {
    if (counts[state] > 0) {
      parts.push(`${RECEIPT_META[state].label} ${counts[state]}`);
    }
  }
  return parts.join(' · ');
}

/**
 * Map a `chat_members` row onto the `chat_status.receipts` key.
 * Members are stored as `claude` or `agent_claude`; the receipt map uses the
 * participant handle.
 */
export function receiptAgentKey(agentId: string, participantId?: string | null): string {
  if (participantId != null && participantId.trim().length > 0) {
    return participantId;
  }
  return agentId.startsWith('agent_') ? agentId.slice('agent_'.length) : agentId;
}

export const RECEIPT_AGENT_LABELS: Record<string, string> = {
  muse: 'Muse',
  claude: 'Claude',
  dsh: 'dsh',
  agy: 'Antigravity',
  user: '你',
  unknown: '未知接收方',
};

export function receiptAgentLabel(agent: string): string {
  return RECEIPT_AGENT_LABELS[agent] ?? agent;
}

/**
 * Human label for `ack_source`. The engine's tokens stay authoritative in the
 * data; this only stops the tooltip from showing a bare English word to the
 * reader. Unknown tokens pass through instead of being hidden.
 */
export function ackSourceLabel(source: string | null | undefined): string | null {
  if (source == null || source.trim().length === 0) {
    return null;
  }
  switch (source) {
    case 'executor':
      return '执行器已接手';
    case 'pty':
      return 'PTY 写入成功';
    case 'reply':
      return '回复回执';
    case 'read':
      return '读取面';
    case 'legacy-unverified':
      return '升级前记录（无确认凭据）';
    default:
      return source;
  }
}