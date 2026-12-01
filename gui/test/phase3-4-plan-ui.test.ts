/**
 * Phase 3.4 — plan confirmation card specs (frontend).
 *
 * The card itself is React; these specs pin the pure rules it must never get
 * wrong:
 *  - only a `validated` plan offers confirmation; rejected/draft/landed never do;
 *  - structured validation errors are explained in Chinese with the task/paths
 *    the engine reported (not a raw token);
 *  - a list response that started before a confirmation cannot put back a
 *    stale "validated" snapshot;
 *  - landing failure is visible and never described as success;
 *  - the chat surface and IPC wiring actually exist (source-level checks).
 *
 * Run with: npm run test:chat
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  canConfirmPlan,
  describePlanConfirmFailure,
  MALFORMED_CONFIRM_ERROR,
  mergePlanRows,
  newerPlan,
  normalizePlan,
  parsePlanProtocolError,
  planCardTitle,
  planConfirmBlockedReason,
  planErrorTaskLabel,
  planErrorText,
  planLandedTasks,
  planStateHint,
  planStateLabel,
  planStateTone,
  planTaskCount,
  planTaskList,
  planValidationErrors,
  RECENT_LANDING_MS,
  upsertPlan,
  visibleChatPlans,
} from '../src/lib/plan-card.ts';
import { blockerLabel } from '../src/lib/labels.ts';
import { queueReasonLabel } from '../src/lib/task-queue.ts';
import type { PlanRecord } from '../src/types.ts';

const base = (overrides: Partial<PlanRecord> = {}): PlanRecord => ({
  plan_id: 'plan-1',
  state: 'validated',
  name: '计划一',
  validation: { ok: true, errors: [], warnings: [] },
  draft: {
    tasks: [
      { key: 'a', agent: 'dsh', prompt: '做 A', write_paths: ['gui/src/a.tsx'] },
      { key: 'b', agent: 'claude', prompt: '评审 B', role: 'reviewer', review_of: 'a' },
    ],
  },
  created_at: '2026-12-01T09:00:00.000Z',
  updated_at: '2026-12-01T09:00:00.000Z',
  ...overrides,
});

const source = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('3.4 GUI: plan state labels and tones are Chinese and distinct', () => {
  assert.equal(planStateLabel('draft'), '草稿');
  assert.equal(planStateLabel('validated'), '已校验');
  assert.equal(planStateLabel('rejected'), '已拒绝');
  assert.equal(planStateLabel('confirmed'), '已确认');
  assert.equal(planStateLabel('landed'), '已落地');
  assert.equal(planStateLabel('mystery'), 'mystery');
  assert.equal(planStateTone('validated'), 'success');
  assert.equal(planStateTone('rejected'), 'error');
  assert.equal(planStateTone('confirmed'), 'warning');
});

test('3.4 GUI: only a validated, positively-validated plan can be confirmed', () => {
  assert.equal(canConfirmPlan(base()), true);
  assert.equal(planConfirmBlockedReason(base()), null);

  assert.equal(canConfirmPlan(base({ state: 'draft' })), false);
  assert.match(planConfirmBlockedReason(base({ state: 'draft' })) ?? '', /校验/);

  assert.equal(canConfirmPlan(base({ state: 'rejected' })), false);
  assert.match(planConfirmBlockedReason(base({ state: 'rejected' })) ?? '', /未通过校验/);

  assert.equal(canConfirmPlan(base({ state: 'confirmed' })), false);
  assert.match(planConfirmBlockedReason(base({ state: 'confirmed' })) ?? '', /不会重复/);

  assert.equal(canConfirmPlan(base({ state: 'landed' })), false);

  // A server snapshot that says state=validated but validation.ok=false must
  // not offer the button either.
  assert.equal(canConfirmPlan(base({ validation: { ok: false, errors: [] } })), false);
  assert.match(
    planConfirmBlockedReason(base({ validation: { ok: false, errors: [] } })) ?? '',
    /不能确认/,
  );
});

test('3.4 GUI: confirmed-with-landing-error is never described as success', () => {
  const partial = base({
    state: 'confirmed',
    landing_error: 'task queue is full (8/8)',
    landed_tasks: [{ key: 'a', task_id: 'task-1' }],
  });
  assert.equal(canConfirmPlan(partial), false);
  assert.match(planStateHint(partial), /落地失败/);
  assert.match(planStateHint(partial), /§9/);
  assert.doesNotMatch(planStateHint(partial), /已完成|成功落地/);
});

test('3.4 GUI: structured errors name the task, paths and cycle', () => {
  const overlap = {
    code: 'plan_write_range_conflict',
    message: 'write range overlap without dependency ordering',
    tasks: ['api', 'ui'],
    overlapping_paths: ['src/tools.js'],
  };
  const overlapText = planErrorText(overlap);
  assert.match(overlapText, /api/);
  assert.match(overlapText, /ui/);
  assert.match(overlapText, /src\/tools\.js/);
  assert.match(overlapText, /dependsOn/);

  assert.match(
    planErrorText({ code: 'plan_dependency_cycle', cycle: ['a', 'b', 'a'] }),
    /a → b → a/,
  );
  assert.match(
    planErrorText({
      code: 'reviewer_requires_worktree',
      key: 'rc',
      workspace_mode: 'shared',
    }),
    /任务 rc.*shared.*worktree/,
  );
  assert.equal(
    planErrorText({
      code: 'plan_unknown_dependency',
      key: 'b',
      dependency: 'ghost',
    }).includes('ghost'),
    true,
  );
  assert.equal(planErrorTaskLabel({ code: 'x', key: 'task-a' }), '任务 task-a');
  assert.equal(planErrorTaskLabel({ code: 'x', index: 1 }), '任务 #2');
  assert.equal(planErrorTaskLabel({ code: 'x' }), null);
});

test('3.4 GUI: a newer landed snapshot wins over a stale validated list row', () => {
  const staleValidated = base({
    state: 'validated',
    updated_at: '2026-12-01T09:00:00.000Z',
  });
  const landedNow = base({
    state: 'landed',
    updated_at: '2026-12-01T09:01:00.000Z',
    landed_tasks: [{ key: 'a', task_id: 'task-1' }],
  });
  assert.equal(newerPlan(staleValidated, landedNow).state, 'landed');
  assert.equal(newerPlan(landedNow, staleValidated).state, 'landed');

  // Same timestamp: never resurrect "validated" over an equally new rejection.
  const rejectedNow = base({
    state: 'rejected',
    updated_at: '2026-12-01T09:01:00.000Z',
    validation: { ok: false, errors: [{ code: 'plan_empty' }] },
  });
  assert.equal(newerPlan(rejectedNow, base({ state: 'validated', updated_at: '2026-12-01T09:01:00.000Z' })).state, 'rejected');

  const merged = mergePlanRows([landedNow], [staleValidated]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.state, 'landed', 'the stale list response must not win');

  // Membership follows the server list: a plan that is no longer returned (or
  // was deleted) disappears instead of lingering forever.
  const dropped = mergePlanRows([base({ plan_id: 'gone' })], [landedNow]);
  assert.deepEqual(dropped.map((plan) => plan.plan_id), ['plan-1']);
});

test('3.4 GUI: upsertPlan replaces one row and keeps newest-first order', () => {
  const older = base({ plan_id: 'older', updated_at: '2026-12-01T08:00:00.000Z' });
  const newer = base({ plan_id: 'newer', updated_at: '2026-12-01T09:00:00.000Z' });
  const updated = upsertPlan([older, newer], base({
    plan_id: 'older',
    state: 'landed',
    updated_at: '2026-12-01T10:00:00.000Z',
  }));
  assert.deepEqual(updated.map((plan) => plan.plan_id), ['older', 'newer']);
  assert.equal(updated[0]?.state, 'landed');
});

test('3.4 GUI: the banner shows unlanded plans and only a fresh landed result', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const active = base({ plan_id: 'active', state: 'validated', updated_at: '2026-12-01T09:55:00.000Z' });
  const newerActive = base({
    plan_id: 'newer-active',
    state: 'draft',
    updated_at: '2026-12-01T09:58:00.000Z',
  });
  const landedFresh = base({
    plan_id: 'fresh',
    state: 'landed',
    landed_at: '2026-12-01T09:59:00.000Z',
    updated_at: '2026-12-01T09:59:00.000Z',
  });
  const landedOlder = base({
    plan_id: 'older-fresh',
    state: 'landed',
    landed_at: '2026-12-01T09:50:00.000Z',
    updated_at: '2026-12-01T09:50:00.000Z',
  });
  const landedStale = base({
    plan_id: 'stale',
    state: 'landed',
    landed_at: '2026-12-01T06:00:00.000Z',
    updated_at: '2026-12-01T06:00:00.000Z',
  });

  // A just-landed plan is the newest plan: its result is shown once, in order.
  assert.deepEqual(
    visibleChatPlans([landedFresh, active], now).map((plan) => plan.plan_id),
    ['active', 'fresh'],
  );
  // Input order must not matter (the rule is timestamp-based).
  assert.deepEqual(
    visibleChatPlans([active, landedFresh], now).map((plan) => plan.plan_id),
    ['active', 'fresh'],
  );
  // A landed plan that is no longer the newest plan is history, not a live card.
  assert.deepEqual(
    visibleChatPlans([newerActive, landedOlder], now).map((plan) => plan.plan_id),
    ['newer-active'],
  );
  // Nothing active: an old landing must not stay on screen forever.
  assert.deepEqual(visibleChatPlans([landedStale], now), []);
  // No plans -> no banner.
  assert.deepEqual(visibleChatPlans([], now), []);
  assert.equal(RECENT_LANDING_MS, 10 * 60 * 1000);
});

test('3.4 GUI: confirm failures are parsed from the engine JSON body', () => {
  const parsed = parsePlanProtocolError(
    '{"error":"plan_landing_failed","status":409,"message":"worktree allocation failed","landing_error":"x"}',
  );
  assert.equal(parsed?.code, 'plan_landing_failed');
  assert.equal(parsed?.status, 409);

  // The engine client prefixes the body, so the parser scans for the JSON.
  const prefixed = parsePlanProtocolError(
    '引擎错误：{"error":"forbidden","status":403,"message":"plan_confirm requires a human or master token"}',
  );
  assert.equal(prefixed?.code, 'forbidden');

  assert.equal(parsePlanProtocolError('plain text failure'), null);
  assert.equal(parsePlanProtocolError(null), null);

  const forbidden = describePlanConfirmFailure(
    '{"error":"forbidden","status":403,"message":"nope"}',
  );
  assert.match(forbidden.title, /只有用户可以确认/);
  assert.match(forbidden.detail, /403/);

  const stale = describePlanConfirmFailure(
    '{"error":"plan_stale_validation","status":409,"message":"stale"}',
  );
  assert.match(stale.title, /校验已过期/);
  assert.match(stale.detail, /重新校验/);

  const landing = describePlanConfirmFailure(
    '{"error":"plan_landing_failed","status":409,"message":"worktree allocation failed"}',
  );
  assert.match(landing.title, /落地失败/);
  assert.match(landing.detail, /§9/);

  const unknown = describePlanConfirmFailure('socket hang up');
  assert.equal(unknown.code, null);
  assert.match(unknown.detail, /socket hang up/);
});

test('3.4 GUI: defensive normalisation keeps the server data intact', () => {
  const raw = {
    plan_id: 'plan-x',
    state: 'landed',
    chat_id: 'chat-1',
    name: null,
    draft: { tasks: [{ key: 'a', agent: 'dsh', prompt: 'x' }] },
    validation: { ok: true, errors: [], warnings: [] },
    landed_tasks: [
      { key: 'a', task_id: 'task-1' },
      { key: 'bad', task_id: null },
    ],
    landed_at: '2026-12-01T09:00:00.000Z',
    updated_at: '2026-12-01T09:00:00.000Z',
  };
  const plan = normalizePlan(raw);
  assert.ok(plan);
  assert.equal(plan?.plan_id, 'plan-x');
  assert.deepEqual(planLandedTasks(plan!), [{ key: 'a', task_id: 'task-1' }]);
  assert.equal(planTaskCount(plan!), 1);
  assert.equal(planCardTitle(plan!), '计划 #plan-x');
  assert.equal(planValidationErrors(plan!).length, 0);

  // The validated snapshot wins over the raw draft when both are present.
  const normalized = base({
    validation: {
      ok: true,
      errors: [],
      normalized: { tasks: [{ key: 'only', agent: 'dsh', prompt: 'normalized' }] },
    },
  });
  assert.deepEqual(planTaskList(normalized).map((task) => task.key), ['only']);

  assert.equal(normalizePlan(null), null);
  assert.equal(normalizePlan({ state: 'validated' }), null);
});

test('3.4 GUI: 3.1 review E-4 tokens are labelled in Chinese', () => {
  assert.equal(blockerLabel('workspace_merge'), '工作区合并失败（worktree 已保留，需手工合并）');
  assert.match(queueReasonLabel('write_slot'), /独占写槽/);
  assert.match(queueReasonLabel('write_overlap'), /写范围/);
  assert.match(queueReasonLabel('waiting_on_dependency'), /依赖/);
  // Unknown values still fall through to the raw token instead of disappearing.
  assert.equal(blockerLabel('brand_new_blocker'), 'brand_new_blocker');
  assert.equal(queueReasonLabel('brand_new_reason'), 'brand_new_reason');
});

test('3.5 fold-in E-1: a late plan response from the previous chat is dropped', () => {
  const plans = source('src/lib/plans.ts');
  // A per-chat generation plus the captured chat id, not just a sequence
  // number: old request #1 and new request #1 must not be treated as the same
  // request when the chat changed in between.
  assert.match(plans, /const generation = useRef\(0\)/);
  assert.match(plans, /requestedChat !== chatId/);
  assert.match(plans, /generation\.current \+= 1/);
  const refreshBody = plans.slice(
    plans.indexOf('const refresh = useCallback'),
    plans.indexOf('const refreshPlan = useCallback'),
  );
  assert.match(refreshBody, /gen !== generation\.current/);
  assert.match(refreshBody, /requestedChat !== chatId/);
  // Single-plan refresh is guarded by the same generation.
  const refreshPlanBody = plans.slice(
    plans.indexOf('const refreshPlan = useCallback'),
    plans.indexOf('const applyPlan = useCallback'),
  );
  assert.match(refreshPlanBody, /gen !== generation\.current/);
});

test('3.5 fold-in E-3: a malformed success body is an unknown outcome, not success', () => {
  assert.match(MALFORMED_CONFIRM_ERROR, /无法识别/);
  assert.match(MALFORMED_CONFIRM_ERROR, /以卡片当前状态为准/);
  // It must not claim the landing succeeded while showing an error.
  assert.doesNotMatch(MALFORMED_CONFIRM_ERROR, /确认已提交|已成功创建|成功落地/);

  const plans = source('src/lib/plans.ts');
  // The malformed branch returns ok:false and never applies a plan snapshot.
  const confirmStart = plans.indexOf('export async function confirmPlanOnce');
  assert.ok(confirmStart >= 0);
  const body = plans.slice(
    plans.indexOf('const plan = normalizePlan(result.data)', confirmStart),
    plans.indexOf('return { ok: true, data: plan }', confirmStart),
  );
  assert.match(body, /ok: false/);
  assert.match(body, /MALFORMED_CONFIRM_ERROR/);
  assert.doesNotMatch(body, /applyPlan/);
});

test('3.4 GUI: chat page mounts the banner and the IPC path is wired', () => {
  const chatPage = source('src/pages/ChatPage.tsx');
  assert.match(chatPage, /import \{ ChatPlanBanner \}/);
  assert.match(chatPage, /<ChatPlanBanner chatId=\{chatId\} \/>/);

  const banner = source('src/components/ChatPlanBanner.tsx');
  assert.match(banner, /confirmPlanOnce/);
  assert.match(banner, /refreshPlan/);
  assert.match(banner, /describePlanConfirmFailure/);
  // The landing state is applied only after the engine says ok; a failure is
  // shown and the plan is re-read (partial landed_tasks / landing_error).
  const failureBranch = banner.indexOf('if (!result.ok)');
  const applyBranch = banner.indexOf('applyPlan(result.data)');
  assert.ok(failureBranch >= 0, 'the banner must branch on confirm failure');
  assert.ok(applyBranch > failureBranch, 'success is applied only after the failure branch');
  assert.match(
    banner.slice(failureBranch, applyBranch),
    /setConfirmErrors[\s\S]*refreshPlan\(planId\)/,
    'a failed confirm must be visible and re-read the plan',
  );

  const plans = source('src/lib/plans.ts');
  assert.match(plans, /planStatusOnce/);
  assert.match(plans, /mergePlanRows/);

  const preload = source('electron/preload.ts');
  assert.match(preload, /planStatus: \(planId: string\)/);
  assert.match(preload, /confirmPlan: \(planId: string\)/);
  assert.match(preload, /'engine:plan-confirm'/);

  const main = source('electron/main.ts');
  assert.match(main, /'engine:plan-list'/);
  assert.match(main, /'engine:plan-status'/);
  assert.match(main, /'engine:plan-confirm'/);
});