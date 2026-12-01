import { ListChecks, RefreshCw } from '../ui/icons';
import { useCallback, useMemo, useState } from 'react';
import { PlanConfirmationCard } from './PlanConfirmationCard';
import {
  confirmPlanOnce,
  useChatPlans,
} from '../lib/plans';
import {
  describePlanConfirmFailure,
  visibleChatPlans,
} from '../lib/plan-card';

/**
 * Phase 3.4 — the per-chat plan confirmation surface.
 *
 * A planning member submits a PlanDraft through the engine; the engine persists
 * it and reports its state. This banner is the GUI half of the acceptance rule
 * "未校验的计划不落地；用户未确认不创建任务": it renders the server snapshot,
 * explains why a rejected plan cannot land, and offers the user-only confirm
 * button. State is re-read from `plan_status` after every confirmation and on a
 * poll, so a draft edited elsewhere can never keep a stale "validated" look.
 */
export function ChatPlanBanner({ chatId }: { chatId: string }) {
  const { plans, error, refresh, refreshPlan, applyPlan } = useChatPlans(chatId);
  const visible = useMemo(() => visibleChatPlans(plans), [plans]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmErrors, setConfirmErrors] = useState<Record<string, string>>({});

  const handleConfirm = useCallback(
    async (planId: string) => {
      setConfirming(planId);
      setConfirmErrors((previous) => {
        if (previous[planId] == null) {
          return previous;
        }
        const next = { ...previous };
        delete next[planId];
        return next;
      });
      try {
        const result = await confirmPlanOnce(planId);
        if (!result.ok) {
          const failure = describePlanConfirmFailure(result.error);
          setConfirmErrors((previous) => ({
            ...previous,
            [planId]: `${failure.title}：${failure.detail}`,
          }));
          // A failed landing is not a dead end for the reader: re-read the
          // plan so the partial `landed_tasks` / `landing_error` are visible.
          await refreshPlan(planId);
          return;
        }
        applyPlan(result.data);
        await refreshPlan(planId);
        await refresh();
      } finally {
        setConfirming((current) => (current === planId ? null : current));
      }
    },
    [applyPlan, refresh, refreshPlan],
  );

  if (visible.length === 0) {
    return null;
  }

  return (
    <section className="chat-plan-banner" aria-label="计划确认">
      <header className="chat-plan-banner__head">
        <ListChecks size={14} aria-hidden="true" />
        <span className="chat-plan-banner__title">计划确认</span>
        <span className="chat-plan-banner__meta">
          {visible.length} 个计划 · 用户确认后才会创建任务
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm chat-plan-banner__refresh"
          onClick={() => void refresh()}
          aria-label="刷新计划状态"
        >
          <RefreshCw size={13} aria-hidden="true" />
          刷新
        </button>
        {error != null && (
          <span className="chat-plan-banner__error" role="status">
            读取失败：{error}（显示的是上次读到的状态）
          </span>
        )}
      </header>
      <div className="chat-plan-banner__list">
        {visible.map((plan) => (
          <PlanConfirmationCard
            key={plan.plan_id}
            plan={plan}
            onConfirm={handleConfirm}
            isConfirming={confirming === plan.plan_id}
            confirmError={confirmErrors[plan.plan_id] ?? null}
          />
        ))}
      </div>
    </section>
  );
}