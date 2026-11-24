// Canonical live-status derivation for the built-in chat participants.
//
// P1-10: the HUD, the sidebar strip and the chat header used to describe an
// agent from three different places (task_list, agent_info, chat_status).
// Every server payload that describes an agent's live status now comes from
// this module, so `chat_status.agents`, `chat_status.participants` and
// `list_chats.agent_states` cannot drift apart:
//
//   - a local executor's status is the latest real sub-task in the chat,
//     collapsed back to idle after a short terminal TTL;
//   - Muse is an external process, so its status is the presence lease, never
//     task activity.
//
// The raw engine state (`WORKING`, `BLOCKED`, …) stays next to the status word
// so clients never have to re-derive it from a string.
import { deriveState } from './state.js';

// Real task states mapped to the status words a chat participant shows.
export const AGENT_STATUS = Object.freeze({
  PENDING: 'pending',
  STARTING: 'pending',
  WORKING: 'working',
  WAITING: 'waiting',
  BLOCKED: 'blocked',
  STALE: 'blocked',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

const TERMINAL_ORCH = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const DEFAULT_TERMINAL_TTL_MS = 60_000;

/**
 * Status for one local executor (claude / dsh) from its latest chat task.
 * No task means idle. A terminal status is shown for `terminalTtlMs` and then
 * collapses to idle, so a finished run does not look forever busy.
 */
export function deriveAgentStatus(task, {
  now = Date.now(),
  terminalTtlMs = DEFAULT_TERMINAL_TTL_MS
} = {}) {
  if (!task) {
    return { status: 'idle', state: null, task_id: null, updated_at: null };
  }
  const state = deriveState(task, now);
  if (TERMINAL_ORCH.has(state)) {
    const ttl = Math.max(0, Number(terminalTtlMs) || 0);
    const updated = Date.parse(task.updated_at || task.created_at || '');
    if (Number.isFinite(updated) && now - updated >= ttl) {
      return {
        status: 'idle',
        state: null,
        task_id: null,
        updated_at: task.updated_at ?? null,
        last_terminal_state: state
      };
    }
  }
  return {
    status: AGENT_STATUS[state] ?? 'idle',
    state,
    task_id: task.id,
    updated_at: task.updated_at ?? null
  };
}

/**
 * Presence status for Muse. Muse is an external process, so "idle" is not
 * evidence that it is alive; the polling/heartbeat lease is. A stale lease is
 * offline, otherwise Muse is online and `needs_muse` turns that into the
 * "waiting for Muse" status.
 */
export function deriveMuseStatus({
  presence = null,
  now = Date.now(),
  leaseTtlMs = 5 * 60 * 1000,
  needsMuse = false,
  lastMessageAt = null
} = {}) {
  const ttl = Math.max(1000, Number(leaseTtlMs) || 5 * 60 * 1000);
  const lastSeen = presence ? Date.parse(presence.last_seen_at) : NaN;
  const online = Number.isFinite(lastSeen) && now - lastSeen <= ttl;
  return {
    status: !online ? 'offline' : (needsMuse ? 'needs_reply' : 'online'),
    online,
    needs_reply: needsMuse,
    state: null,
    task_id: null,
    last_seen_at: presence?.last_seen_at ?? null,
    lease_expires_at: presence?.lease_expires_at ?? null,
    updated_at: lastMessageAt ?? null
  };
}