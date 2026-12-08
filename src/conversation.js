import { randomUUID } from 'node:crypto';
import { LOCAL_EXECUTOR_PARTICIPANTS, isLocalExecutorParticipant } from './agents.js';

// Phase P.2 (ADR-0001 D2): CrewVela §7.2 three-mode peer conversation engine.
//
// Supported modes:
//   - parallel:   all selected members respond concurrently (capped at 3)
//   - discussion: members speak sequentially, each seeing prior replies
//   - exchange:   members may @-mention each other for multi-turn dialogue,
//                 strictly bounded by `min(members * (maxRounds + 1), 24)`
//
// Every round enforces a hard wall-clock ceiling (default 10 min) and supports
// immediate human interruption (`interrupt`), which cancels in-flight tasks
// and freezes further turns.

export const CONVERSATION_MODES = Object.freeze(['parallel', 'discussion', 'exchange']);
export const DEFAULT_ROUND_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_EXCHANGE_TURNS = 24;
export const MAX_PARALLEL_CONVERSATION_WORKERS = 3;

const PEER_MENTION_RE = /@(claude|dsh|agy|antigravity|muse)(?![A-Za-z0-9_])/gi;

export function normalizeConversationMode(value, fallback = 'parallel') {
  if (value === undefined || value === null || value === '') return fallback;
  const mode = String(value).trim().toLowerCase();
  if (!CONVERSATION_MODES.includes(mode)) {
    throw new Error(`invalid conversation mode '${value}'; expected ${CONVERSATION_MODES.join(', ')}`);
  }
  return mode;
}

export function computeExchangeCap(memberCount, maxRounds = 2) {
  const members = Math.max(1, Number(memberCount) || 1);
  const rounds = Math.max(0, Math.min(8, Math.floor(Number(maxRounds) || 0)));
  return Math.min(members * (rounds + 1), MAX_EXCHANGE_TURNS);
}

export function extractPeerMentions(text, allowedParticipants, excludeSelf = null) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const allowed = new Set(allowedParticipants);
  const found = [];
  PEER_MENTION_RE.lastIndex = 0;
  let match;
  while ((match = PEER_MENTION_RE.exec(text)) !== null) {
    const raw = match[1].toLowerCase();
    const id = raw === 'antigravity' ? 'agy' : raw;
    if (id === excludeSelf) continue;
    if (allowed.has(id) && !found.includes(id)) found.push(id);
  }
  return found;
}

function buildRoundPrompt({ mode, basePrompt, speaker, turnIndex, maxTurns, transcript }) {
  const header = [
    `[Peer Group Conversation · mode=${mode} · speaker=${speaker} · turn=${turnIndex}/${maxTurns}]`,
    mode === 'exchange'
      ? 'You are an equal peer member. You may @mention another member (e.g. @claude, @dsh, @agy) if you want them to respond next, or conclude without @mentions.'
      : 'You are an equal peer member in a group discussion. Share your honest perspective concisely.'
  ];
  if (transcript.length > 0) {
    header.push('', '--- Prior public replies in this round ---');
    for (const entry of transcript) {
      header.push(`[${entry.speaker}]: ${entry.text}`);
    }
    header.push('--- End prior replies ---');
  }
  header.push('', 'Topic / Request:', basePrompt);
  return header.join('\n');
}

export class ConversationSupervisor {
  constructor({ store, scheduler, config = {}, messages = null }) {
    this.store = store;
    this.scheduler = scheduler;
    this.config = config;
    this.messages = messages;
    this.activeRounds = new Map();
    this.lastRounds = new Map();
    this.taskToRound = new Map();
  }

  _resolveParticipants(chatId, requested) {
    if (Array.isArray(requested) && requested.length > 0) {
      const cleaned = [];
      for (const raw of requested) {
        const id = String(raw ?? '').trim().toLowerCase();
        const normalized = id === 'antigravity' ? 'agy' : id;
        if (!isLocalExecutorParticipant(normalized)) {
          throw new Error(`unsupported local conversation participant: ${raw}`);
        }
        if (!cleaned.includes(normalized)) cleaned.push(normalized);
      }
      return cleaned;
    }
    const existing = this.store?.listChatParticipants?.(chatId) ?? [];
    const activeLocals = existing
      .map((p) => p.participant_id)
      .filter((id) => isLocalExecutorParticipant(id) && this.scheduler?.executors?.[id]);
    if (activeLocals.length > 0) return [...new Set(activeLocals)];
    return LOCAL_EXECUTOR_PARTICIPANTS.filter((id) => Boolean(this.scheduler?.executors?.[id]));
  }

  _snapshot(round) {
    if (!round) return null;
    return {
      round_id: round.id,
      chat_id: round.chatId,
      mode: round.mode,
      status: round.status,
      initiated_by: round.initiatedBy,
      participants: [...round.participants],
      turns_completed: round.transcript.length,
      turns_dispatched: round.dispatchedCount,
      max_turns: round.maxTurns,
      active_tasks: [...round.activeTasks],
      queued_speakers: [...round.queue],
      started_at: round.startedAt,
      ended_at: round.endedAt,
      interrupt_reason: round.interruptReason,
      transcript: round.transcript.map((item) => ({ ...item }))
    };
  }

  status(chatId) {
    return this._snapshot(this.activeRounds.get(chatId) ?? this.lastRounds.get(chatId) ?? null);
  }

  startRound({
    chatId,
    mode = 'parallel',
    prompt,
    participants = null,
    initiatedBy = 'user',
    maxRounds = 2,
    timeoutMs = DEFAULT_ROUND_TIMEOUT_MS,
    cwd = null
  }) {
    if (!chatId) throw new Error('chat_id is required to start a conversation round');
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt is required to start a conversation round');
    }
    const existing = this.activeRounds.get(chatId);
    if (existing && existing.status === 'running') {
      throw new Error(`chat ${chatId} already has an active conversation round (${existing.id}); interrupt it first`);
    }

    const normalizedMode = normalizeConversationMode(mode);
    const members = this._resolveParticipants(chatId, participants);
    if (members.length === 0) {
      throw new Error('no available local peer members to participate in this conversation');
    }

    const maxTurns = normalizedMode === 'exchange'
      ? computeExchangeCap(members.length, maxRounds)
      : members.length;
    const clampedTimeout = Math.max(5_000, Math.min(60 * 60 * 1000, Number(timeoutMs) || DEFAULT_ROUND_TIMEOUT_MS));

    const round = {
      id: randomUUID(),
      chatId,
      mode: normalizedMode,
      basePrompt: prompt.trim(),
      initiatedBy,
      participants: members,
      maxRounds,
      maxTurns,
      cwd: cwd || this.config.executorWorkspace || this.config.root,
      status: 'running',
      queue: [...members],
      activeTasks: new Set(),
      dispatchedCount: 0,
      transcript: [],
      startedAt: new Date().toISOString(),
      endedAt: null,
      interruptReason: null,
      timer: null
    };

    round.timer = setTimeout(() => {
      this.interrupt(chatId, { reason: 'round_timeout', by: 'system' });
    }, clampedTimeout);
    round.timer.unref?.();

    this.activeRounds.set(chatId, round);
    this.lastRounds.set(chatId, round);

    this._pumpRound(round);
    return this._snapshot(round);
  }

  _pumpRound(round) {
    if (!round || round.status !== 'running') return;

    const concurrency = round.mode === 'parallel'
      ? Math.min(MAX_PARALLEL_CONVERSATION_WORKERS, round.participants.length)
      : 1;

    while (
      round.status === 'running'
      && round.activeTasks.size < concurrency
      && round.queue.length > 0
      && round.dispatchedCount < round.maxTurns
    ) {
      const speaker = round.queue.shift();
      round.dispatchedCount += 1;
      const turnPrompt = buildRoundPrompt({
        mode: round.mode,
        basePrompt: round.basePrompt,
        speaker,
        turnIndex: round.dispatchedCount,
        maxTurns: round.maxTurns,
        transcript: round.transcript
      });
      const created = this.scheduler.createTask({
        agent: speaker,
        prompt: turnPrompt,
        cwd: round.cwd,
        chatId: round.chatId,
        workspaceMode: 'shared'
      });
      round.activeTasks.add(created.task_id);
      this.taskToRound.set(created.task_id, { round, speaker, turnIndex: round.dispatchedCount });
    }

    if (round.activeTasks.size === 0 && (round.queue.length === 0 || round.dispatchedCount >= round.maxTurns)) {
      this._finishRound(round, 'completed');
    }
  }

  onTaskSettled(taskId, { state, summary = '', text = '' } = {}) {
    const binding = this.taskToRound.get(taskId);
    if (!binding) return null;
    this.taskToRound.delete(taskId);
    const { round, speaker, turnIndex } = binding;
    round.activeTasks.delete(taskId);

    const body = String(text || summary || '').trim();
    round.transcript.push({
      turn: turnIndex,
      speaker,
      task_id: taskId,
      state: state || 'COMPLETED',
      text: body || `(${state || 'COMPLETED'})`
    });

    if (round.status === 'running' && round.mode === 'exchange' && body) {
      const mentioned = extractPeerMentions(body, round.participants, speaker);
      for (const nextSpeaker of mentioned) {
        if (round.dispatchedCount + round.queue.length >= round.maxTurns) break;
        round.queue.push(nextSpeaker);
      }
    }

    if (round.status === 'running') {
      this._pumpRound(round);
    }
    return this._snapshot(round);
  }

  interrupt(chatId, { reason = 'human_interrupt', by = 'user' } = {}) {
    const round = this.activeRounds.get(chatId);
    if (!round || round.status !== 'running') {
      return { ok: true, interrupted: false, cancelled_tasks: [], round: this.status(chatId) };
    }
    round.interruptReason = `${reason} (by ${by})`;
    round.queue.length = 0;
    const cancelled = [];
    for (const taskId of [...round.activeTasks]) {
      try {
        this.scheduler?.cancelTask?.(taskId, { reason: round.interruptReason });
        cancelled.push(taskId);
      } catch {
        // best-effort cancel
      }
      this.taskToRound.delete(taskId);
    }
    round.activeTasks.clear();
    this._finishRound(round, 'interrupted');
    return {
      ok: true,
      interrupted: true,
      cancelled_tasks: cancelled,
      round: this._snapshot(round)
    };
  }

  _finishRound(round, finalStatus) {
    if (round.timer) {
      clearTimeout(round.timer);
      round.timer = null;
    }
    round.status = finalStatus;
    round.endedAt = new Date().toISOString();
    if (this.activeRounds.get(round.chatId) === round) {
      this.activeRounds.delete(round.chatId);
    }
    this.lastRounds.set(round.chatId, round);
  }

  shutdown() {
    for (const chatId of [...this.activeRounds.keys()]) {
      this.interrupt(chatId, { reason: 'service_shutdown', by: 'system' });
    }
  }
}
