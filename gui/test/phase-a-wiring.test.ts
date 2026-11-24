/**
 * Phase A wiring specs (P1-8 / P1-10).
 *
 *  - P1-8: the task list uses the engine's clean `title`; an explicit null
 *    falls back to `任务 #id` instead of printing raw agent_reply JSON, while
 *    an engine without the field keeps the old first-line behavior.
 *  - P1-10: the canonical per-agent state from `list_chats.agent_states` is
 *    parsed once and shared; the HUD aggregates it with one deterministic
 *    priority instead of inventing a parallel status.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeChat } from '../src/lib/chat.ts';
import {
  hudStateFromAgentState,
  resolveLiveAgentStates,
} from '../src/lib/agent-status.ts';
import { taskTitle } from '../src/lib/labels.ts';
import type { ChatAgentLiveState, ChatSummary, EngineTaskSummary } from '../src/types.ts';

const task = (overrides: Partial<EngineTaskSummary> = {}): EngineTaskSummary => ({
  task_id: 'abcdef12-3456-7890-abcd-ef1234567890',
  session_id: 'session-1',
  agent: 'claude',
  state: 'COMPLETED',
  created_at: '2026-11-24T06:00:00.000Z',
  updated_at: '2026-11-24T06:05:00.000Z',
  summary: '<agent_reply>{"summary":"原始 JSON 不应出现在列表"}</agent_reply>',
  ...overrides,
});

const live = (
  state: string,
  overrides: Partial<ChatAgentLiveState> = {},
): ChatAgentLiveState => ({
  state,
  label: state,
  task_id: null,
  updated_at: null,
  ...overrides,
});

const chat = (
  id: string,
  states?: Partial<Record<'muse' | 'claude' | 'dsh', ChatAgentLiveState>>,
): ChatSummary => ({
  chat_id: id,
  name: id,
  status: 'active',
  last_message_at: null,
  last_message_preview: null,
  needs_muse: false,
  agents: { muse: 'online', claude: 'idle', dsh: 'idle' },
  agent_states: states,
});

test('P1-8: a clean engine title wins over the raw summary', () => {
  assert.equal(taskTitle(task({ title: 'D1/D2 live 重测 PASS' })), 'D1/D2 live 重测 PASS');
});

test('P1-8: an explicit null title never falls back to raw JSON', () => {
  assert.equal(taskTitle(task({ title: null })), '任务 #abcdef12');
  assert.equal(taskTitle(task({ title: '   ' })), '任务 #abcdef12');
});

test('P1-8: older engines without title keep the first-line fallback', () => {
  assert.equal(
    taskTitle(task({ summary: '第一行结论\n第二行' })),
    '第一行结论',
  );
});

test('P1-10: normalizeChat turns agent_states into the shared AgentState vocabulary', () => {
  const parsed = normalizeChat({
    chat_id: 'chat-1',
    name: '群',
    needs_muse: true,
    agents: { muse: 'online', claude: 'working', dsh: 'idle' },
    agent_states: {
      muse: { status: 'online', online: true, state: null },
      claude: { status: 'working', state: 'WORKING', task_id: 't-1' },
      dsh: { status: 'offline', online: false, state: null },
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.agent_states?.muse?.state, 'idle');
  assert.equal(parsed.agent_states?.claude?.state, 'working');
  assert.equal(parsed.agent_states?.claude?.task_id, 't-1');
  // Unknown values still fail closed (the presence dot treats them as offline).
  assert.equal(parsed.agent_states?.dsh?.state, 'unknown');
});

test('P1-10: the HUD aggregate keeps the most actionable state per agent', () => {
  const states = resolveLiveAgentStates([
    chat('a', { claude: live('idle'), dsh: live('completed') }),
    chat('b', { claude: live('working', { task_id: 't-1' }), dsh: live('failed') }),
    chat('c', { claude: live('waiting'), dsh: live('blocked') }),
  ]);
  // A chat waiting for the user outranks another chat's running task, matching
  // the HUD's previous precedence.
  assert.equal(states.claude?.state, 'waiting');
  // blocked outranks failed and completed.
  assert.equal(states.dsh?.state, 'blocked');
  assert.equal(states.muse, null);

  const working = resolveLiveAgentStates([
    chat('a', { claude: live('idle') }),
    chat('b', { claude: live('working', { task_id: 't-1' }) }),
  ]);
  assert.equal(working.claude?.state, 'working');
  assert.equal(working.claude?.task_id, 't-1');

  // A fresh failure in another chat must not paint the capsule red while this
  // agent is running: the task-only HUD also checked active tasks first.
  const runningOverFailure = resolveLiveAgentStates([
    chat('a', { claude: live('failed') }),
    chat('b', { claude: live('working') }),
  ]);
  assert.equal(runningOverFailure.claude?.state, 'working');

  // With nothing running, the failure still surfaces.
  const onlyFailure = resolveLiveAgentStates([
    chat('a', { claude: live('failed') }),
    chat('b', { claude: live('idle') }),
  ]);
  assert.equal(onlyFailure.claude?.state, 'failed');
});

test('P1-10: a chat list without agent_states yields no invented state', () => {
  const states = resolveLiveAgentStates([chat('a')]);
  assert.deepEqual(states, { muse: null, claude: null, dsh: null });
});

test('P1-10: HUD capsule states are derived from the shared AgentState', () => {
  assert.equal(hudStateFromAgentState('working'), 'working');
  assert.equal(hudStateFromAgentState('starting'), 'working');
  assert.equal(hudStateFromAgentState('waiting'), 'waiting');
  assert.equal(hudStateFromAgentState('blocked'), 'error');
  assert.equal(hudStateFromAgentState('stale'), 'error');
  assert.equal(hudStateFromAgentState('failed'), 'error');
  assert.equal(hudStateFromAgentState('completed'), 'idle');
  assert.equal(hudStateFromAgentState('idle'), 'idle');
});