import type { ChatAgentId, ChatMember } from '../types';

export type PeerConversationMode = 'parallel' | 'discussion' | 'exchange' | 'chat';

export interface ConversationModeOption {
  id: PeerConversationMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const CONVERSATION_MODE_OPTIONS: readonly ConversationModeOption[] = Object.freeze([
  {
    id: 'parallel',
    label: '并行回应',
    shortLabel: '并行',
    description: '所选成员同时各自发表观点（最多 3 路并发）',
  },
  {
    id: 'discussion',
    label: '依次讨论',
    shortLabel: '讨论',
    description: '按成员顺序依次发言，后者可见前序公开回复',
  },
  {
    id: 'exchange',
    label: '多轮互聊',
    shortLabel: '互聊',
    description: '成员间可自由互相 @ 追问（带轮次与 10 分钟硬上限）',
  },
  {
    id: 'chat',
    label: '仅留言',
    shortLabel: '留言',
    description: '仅发送公开消息，不自动触发多成员轮转',
  },
]);

export interface ConversationRoundView {
  round_id: string;
  mode: PeerConversationMode;
  status: 'running' | 'completed' | 'interrupted';
  turns_completed: number;
  max_turns: number;
  participants: string[];
  interrupt_reason?: string | null;
}

export interface DynamicMemberHudSlot {
  id: string;
  displayName: string;
  status: string;
  isBuiltin: boolean;
}

const DEFAULT_NAMES: Record<ChatAgentId, string> = {
  muse: 'Muse',
  claude: 'Claude',
  dsh: 'dsh',
  agy: 'Antigravity',
};

const BUILTIN_SET = new Set<string>(['muse', 'claude', 'dsh', 'agy']);

/**
 * Phase P.5 (ADR-0001): build uniform dynamic HUD slots from the member table
 * and live status map, replacing the legacy privileged `museSlot`.
 */
export function buildDynamicMemberSlots(
  agentStates: Record<string, { status?: string } | string | undefined> | null | undefined,
  members: readonly ChatMember[] = [],
): DynamicMemberHudSlot[] {
  const seen = new Map<string, DynamicMemberHudSlot>();

  for (const member of members) {
    if (member.role === 'owner' || member.agent_id === 'user') continue;
    const id = member.participant_id || member.agent_id;
    if (!id) continue;
    const raw = agentStates?.[id];
    const status = typeof raw === 'string' ? raw : (raw?.status ?? 'idle');
    seen.set(id, {
      id,
      displayName: member.display_name || DEFAULT_NAMES[id as ChatAgentId] || id,
      status,
      isBuiltin: BUILTIN_SET.has(id),
    });
  }

  for (const [id, raw] of Object.entries(agentStates ?? {})) {
    if (seen.has(id)) continue;
    const status = typeof raw === 'string' ? raw : (raw?.status ?? 'idle');
    seen.set(id, {
      id,
      displayName: DEFAULT_NAMES[id as ChatAgentId] || id,
      status,
      isBuiltin: BUILTIN_SET.has(id),
    });
  }

  return [...seen.values()];
}

export function canInterruptRound(round: ConversationRoundView | null | undefined): boolean {
  return Boolean(round && round.status === 'running');
}

export function relayBadgeText(message: { from?: string; relay_for?: string | null } | null | undefined): string | null {
  if (!message) return null;
  if (message.relay_for === 'human') {
    return message.from === 'muse' ? '经 Muse 代人类转达' : '代人类转达';
  }
  return null;
}

export function modeOptionById(mode: string | null | undefined): ConversationModeOption {
  return CONVERSATION_MODE_OPTIONS.find((item) => item.id === mode) ?? CONVERSATION_MODE_OPTIONS[0];
}
