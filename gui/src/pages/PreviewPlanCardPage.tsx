import { PlanConfirmationCard } from '../components/PlanConfirmationCard';
import type { PlanRecord } from '../types';

/**
 * Preview-only fixture page for the Phase 3.4 plan confirmation card
 * (route `#/preview/plan-card`, not linked from the nav rail).
 *
 * The real card is fed by the engine through `plan_status`; this page exists so
 * the card can be inspected in the dev build without a live engine — it covers
 * every state the card renders (validated / rejected / partial landing /
 * landed). It is lazy-loaded in App.tsx and never reachable from a production
 * screen.
 */
const validated: PlanRecord = {
  plan_id: 'plan_9f3c2a71-4b1e-4a2d-8f00-preview01',
  state: 'validated',
  chat_id: 'chat-preview',
  name: 'Phase 3.4 前端确认卡',
  description:
    '规划成员提交的草稿：先做卡片组件，再补 3.1 中文标签，最后做一次 GUI 门禁。',
  draft: {
    tasks: [
      {
        key: 'card',
        agent: 'dsh',
        prompt: '实现计划确认卡组件：状态、任务列表、校验错误、确认按钮。',
        description: '纯展示组件，数据来自 plan_status。',
        write_paths: ['gui/src/components/PlanConfirmationCard.tsx', 'gui/src/styles/plan-card.css'],
      },
      {
        key: 'labels',
        agent: 'dsh',
        prompt: '补 3.1 复核 E-4 的中文标签：blocker=workspace_merge、pending_reason=write_slot。',
        write_paths: ['gui/src/lib/labels.ts', 'gui/src/lib/task-queue.ts'],
        dependsOn: ['card'],
      },
      {
        key: 'review',
        agent: 'claude',
        prompt: '复核确认卡的确认门禁与落地结果展示，给出 approved / changes_requested。',
        role: 'reviewer',
        review_of: 'labels',
      },
    ],
  },
  validation: {
    ok: true,
    errors: [],
    warnings: [
      {
        code: 'plan_write_range_running',
        key: 'labels',
        message: 'overlaps a running task',
        running_task_id: 'b1d2f3a4-0000-4000-8000-00000000c0de',
      },
    ],
    normalized: {
      tasks: [
        {
          key: 'card',
          agent: 'dsh',
          prompt: '实现计划确认卡组件：状态、任务列表、校验错误、确认按钮。',
          description: '纯展示组件，数据来自 plan_status。',
          write_paths: ['gui/src/components/PlanConfirmationCard.tsx', 'gui/src/styles/plan-card.css'],
        },
        {
          key: 'labels',
          agent: 'dsh',
          prompt: '补 3.1 复核 E-4 的中文标签：blocker=workspace_merge、pending_reason=write_slot。',
          write_paths: ['gui/src/lib/labels.ts', 'gui/src/lib/task-queue.ts'],
          dependsOn: ['card'],
        },
        {
          key: 'review',
          agent: 'claude',
          prompt: '复核确认卡的确认门禁与落地结果展示，给出 approved / changes_requested。',
          role: 'reviewer',
          review_of: 'labels',
        },
      ],
    },
  },
  validated_at: '2026-12-01T09:20:00.000Z',
  validated_hash: 'preview',
  created_by: 'muse',
  created_at: '2026-12-01T09:18:00.000Z',
  updated_at: '2026-12-01T09:20:00.000Z',
};

const rejected: PlanRecord = {
  plan_id: 'plan_1a2b3c4d-preview-rejected',
  state: 'rejected',
  chat_id: 'chat-preview',
  name: '写范围未串行化的计划',
  draft: {
    tasks: [
      {
        key: 'api',
        agent: 'claude',
        prompt: '改后端接口。',
        write_paths: ['src/tools.js'],
      },
      {
        key: 'ui',
        agent: 'dsh',
        prompt: '改前端调用。',
        write_paths: ['src/tools.js'],
      },
      {
        key: 'rc',
        agent: 'claude',
        prompt: '共享模式评审。',
        role: 'reviewer',
        review_of: 'ui',
      },
    ],
  },
  validation: {
    ok: false,
    errors: [
      {
        code: 'plan_write_range_conflict',
        message: 'write range overlap without dependency ordering',
        tasks: ['api', 'ui'],
        overlapping_paths: ['src/tools.js'],
      },
      {
        code: 'reviewer_requires_worktree',
        key: 'rc',
        message: 'reviewer requires a real worktree',
        workspace_mode: 'shared',
      },
      {
        code: 'plan_dependency_cycle',
        message: 'dependency cycle',
        cycle: ['api', 'ui', 'api'],
      },
    ],
    warnings: [],
  },
  created_by: 'muse',
  created_at: '2026-12-01T09:30:00.000Z',
  updated_at: '2026-12-01T09:31:00.000Z',
};

const partial: PlanRecord = {
  plan_id: 'plan_partial-preview-0002',
  state: 'confirmed',
  chat_id: 'chat-preview',
  name: '部分落地的计划',
  draft: {
    tasks: [
      { key: 'a', agent: 'dsh', prompt: '第一个任务', write_paths: ['gui/src/App.tsx'] },
      { key: 'b', agent: 'dsh', prompt: '第二个任务', dependsOn: ['a'] },
    ],
  },
  validation: { ok: true, errors: [], warnings: [] },
  confirmed_by: 'user',
  confirmed_at: '2026-12-01T09:40:00.000Z',
  landing_error: 'task queue is full (8/8): waiting_task b was not created',
  landed_tasks: [{ key: 'a', task_id: '7c9d0e11-2222-4333-8444-555566667777' }],
  created_by: 'muse',
  created_at: '2026-12-01T09:38:00.000Z',
  updated_at: '2026-12-01T09:40:05.000Z',
};

const landed: PlanRecord = {
  plan_id: 'plan_landed-preview-0003',
  state: 'landed',
  chat_id: 'chat-preview',
  name: '已落地的计划',
  draft: {
    tasks: [
      { key: 'a', agent: 'dsh', prompt: '任务 A', write_paths: ['gui/src/App.tsx'] },
      { key: 'b', agent: 'claude', prompt: '任务 B', dependsOn: ['a'] },
    ],
  },
  validation: { ok: true, errors: [], warnings: [] },
  confirmed_by: 'user',
  confirmed_at: '2026-12-01T09:50:00.000Z',
  landed_at: '2026-12-01T09:50:02.000Z',
  landed_tasks: [
    { key: 'a', task_id: '11111111-2222-4333-8444-555566667777' },
    { key: 'b', task_id: '88888888-9999-4aaa-8bbb-ccccddddeeee' },
  ],
  created_by: 'muse',
  created_at: '2026-12-01T09:48:00.000Z',
  updated_at: '2026-12-01T09:50:02.000Z',
};

export function PreviewPlanCardPage() {
  return (
    <section className="chat-page">
      <header className="chat-welcome__recent-head">
        <h1 className="page-title">计划确认卡（预览）</h1>
        <p className="dim small">
          仅用于开发构建的视觉核对；生产入口在群聊页，由 plan_status 驱动。
        </p>
      </header>
      <div className="chat-plan-banner">
        <div className="chat-plan-banner__head">
          <span className="chat-plan-banner__title">计划确认</span>
          <span className="chat-plan-banner__meta">4 个计划 · 用户确认后才会创建任务</span>
        </div>
        <div className="chat-plan-banner__list">
          <PlanConfirmationCard plan={validated} onConfirm={() => {}} />
          <PlanConfirmationCard plan={rejected} />
          <PlanConfirmationCard plan={partial} />
          <PlanConfirmationCard plan={landed} defaultExpanded={false} />
        </div>
      </div>
    </section>
  );
}