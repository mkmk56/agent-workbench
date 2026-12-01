/**
 * Phase 3.4 — plan draft data layer for the confirmation card.
 *
 * All reads go through the engine's `plan_*` tools via IPC; the renderer never
 * holds a token. `plan_status` is the authoritative refresh source and
 * `plan_confirm` is the user-only landing step, so a failure here is always
 * surfaced (never swallowed) and the caller re-reads the plan afterwards to
 * show partial state / `landing_error`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EngineResult, PlanRecord } from '../types';
import { MALFORMED_CONFIRM_ERROR, mergePlanRows, normalizePlan, upsertPlan } from './plan-card';

const NO_MAIN = '主进程未连接（浏览器预览）。';

function normalizeList(raw: unknown): PlanRecord[] {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return [];
  }
  const plans = (raw as { plans?: unknown }).plans;
  if (!Array.isArray(plans)) {
    return [];
  }
  return plans
    .map((entry) => normalizePlan(entry))
    .filter((entry): entry is PlanRecord => entry != null);
}

export async function planListOnce(
  chatId: string | null,
  limit = 10,
): Promise<EngineResult<PlanRecord[]>> {
  if (!window.workbench) {
    return { ok: false, error: NO_MAIN };
  }
  try {
    const result = await window.workbench.listPlans({
      ...(chatId == null ? {} : { chatId }),
      limit,
    });
    if (!result.ok) {
      return result;
    }
    return { ok: true, data: normalizeList(result.data) };
  } catch {
    return { ok: false, error: '读取计划列表失败。' };
  }
}

export async function planStatusOnce(planId: string): Promise<EngineResult<PlanRecord>> {
  if (!window.workbench) {
    return { ok: false, error: NO_MAIN };
  }
  try {
    const result = await window.workbench.planStatus(planId);
    if (!result.ok) {
      return result;
    }
    const plan = normalizePlan(result.data);
    if (plan == null) {
      return { ok: false, error: '引擎返回了无法识别的计划数据。' };
    }
    return { ok: true, data: plan };
  } catch {
    return { ok: false, error: '读取计划状态失败。' };
  }
}

/**
 * The user confirmation step. An engine 403/409 arrives as `{ok:false,error}`
 * carrying the structured body; `describePlanConfirmFailure` turns it into copy
 * for the card. A successful result is the landed plan snapshot.
 */
export async function confirmPlanOnce(planId: string): Promise<EngineResult<PlanRecord>> {
  if (!window.workbench) {
    return { ok: false, error: NO_MAIN };
  }
  try {
    const result = await window.workbench.confirmPlan(planId);
    if (!result.ok) {
      return result;
    }
    const plan = normalizePlan(result.data);
    if (plan == null) {
      // Phase 3.5 fold-in E-3: a 2xx with an unparseable body is an unknown
      // outcome, not a success. Wording must never claim the confirmation
      // landed, because the caller refreshes plan_status immediately after and
      // a landed snapshot would otherwise sit next to a false success line.
      return { ok: false, error: MALFORMED_CONFIRM_ERROR };
    }
    return { ok: true, data: plan };
  } catch {
    return { ok: false, error: '确认计划失败。' };
  }
}

/**
 * Plan drafts for one chat. Polls `plan_list` and merges rows by `updated_at`,
 * so a list response that started before a draft edit / confirmation can never
 * put back a stale "validated" snapshot.
 */
export function useChatPlans(
  chatId: string | null,
  pollMs = 4_000,
): {
  plans: PlanRecord[];
  error: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
  refreshPlan: (planId: string) => Promise<EngineResult<PlanRecord>>;
  applyPlan: (plan: PlanRecord) => void;
} {
  const [plans, setPlans] = useState<PlanRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  const requestSeq = useRef(0);
  // Phase 3.5 fold-in E-1: a per-chat generation makes a late response from the
  // previous chat impossible to apply. Sequence numbers alone could collide
  // (old request #1 vs new chat's request #1) and paint chat A's plans into
  // chat B's banner.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (chatId == null) {
      setPlans([]);
      setLoading(false);
      return;
    }
    if (!window.workbench) {
      setError(NO_MAIN);
      setLoading(false);
      return;
    }
    requestSeq.current += 1;
    const seq = requestSeq.current;
    const gen = generation.current;
    const requestedChat = chatId;
    const result = await planListOnce(requestedChat);
    if (
      !alive.current ||
      gen !== generation.current ||
      requestedChat !== chatId ||
      seq !== requestSeq.current
    ) {
      return;
    }
    if (!result.ok) {
      setError(result.error);
      setLoading(false);
      return;
    }
    setPlans((previous) => mergePlanRows(previous, result.data));
    setError(null);
    setLoading(false);
  }, [chatId]);

  const refreshPlan = useCallback(async (planId: string) => {
    const gen = generation.current;
    const result = await planStatusOnce(planId);
    if (!alive.current || gen !== generation.current) {
      return result;
    }
    if (result.ok) {
      setPlans((previous) => upsertPlan(previous, result.data));
    }
    return result;
  }, []);

  const applyPlan = useCallback((plan: PlanRecord) => {
    setPlans((previous) => upsertPlan(previous, plan));
  }, []);

  useEffect(() => {
    alive.current = true;
    requestSeq.current = 0;
    generation.current += 1;
    setPlans([]);
    setError(null);
    setLoading(true);
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) {
        void refresh();
      }
    }, pollMs);
    // Returning to the tab must not keep a pre-confirmation snapshot on
    // screen: re-read immediately instead of waiting for the next tick.
    const onVisibility = () => {
      if (!document.hidden) {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [chatId, pollMs, refresh]);

  return { plans, error, loading, refresh, refreshPlan, applyPlan };
}