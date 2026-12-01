import { ChevronDown, ChevronUp, CircleAlert, CircleCheck, ListChecks, Terminal } from '../ui/icons';
import { useState } from 'react';
import { AppBadge, AppButton } from '../ui/astryx';
import { formatRelative } from '../lib/labels';
import {
  canConfirmPlan,
  planCardTitle,
  planConfirmBlockedReason,
  planErrorCode,
  planErrorText,
  planLandedTasks,
  planReviewerCount,
  planStateHint,
  planStateLabel,
  planStateTone,
  planTaskAgent,
  planTaskCount,
  planTaskDependencies,
  planTaskKey,
  planTaskList,
  planTaskRoleLabel,
  planTaskWritePaths,
  planValidationErrors,
  planValidationWarnings,
  planWarningText,
} from '../lib/plan-card';
import type { PlanRecord } from '../types';
import '../styles/plan-card.css';

/**
 * Phase 3.4 — one PlanDraft confirmation card.
 *
 * Everything shown here comes from the engine snapshot: the draft tasks, the
 * structured validation result, the confirmation record and the landed task
 * mapping. The confirm button exists only for `validated`; a rejected plan
 * explains which rule failed and never offers landing. Nothing is optimistic:
 * after `plan_confirm` the card is re-read from `plan_status`.
 */
export function PlanConfirmationCard({
  plan,
  onConfirm,
  isConfirming = false,
  confirmError = null,
  defaultExpanded,
}: {
  plan: PlanRecord;
  onConfirm?: (planId: string) => void;
  isConfirming?: boolean;
  confirmError?: string | null;
  /** Landed result cards start collapsed; everything else starts open. */
  defaultExpanded?: boolean;
}) {
  const [open, setOpen] = useState(defaultExpanded ?? plan.state !== 'landed');
  const tasks = planTaskList(plan);
  const reviewers = planReviewerCount(plan);
  const errors = planValidationErrors(plan);
  const warnings = planValidationWarnings(plan);
  const landed = planLandedTasks(plan);
  const tone = planStateTone(plan.state);
  const stateLabel = planStateLabel(plan.state);
  const blockedReason = planConfirmBlockedReason(plan);
  const bodyId = `plan-body-${plan.plan_id.replace(/[^A-Za-z0-9_-]/g, '')}`;
  const confirmedAt = plan.confirmed_at ?? null;
  const confirmedBy = plan.confirmed_by ?? null;

  return (
    <article
      className={`plan-card plan-card--${tone}`}
      aria-label={`计划确认卡：${planCardTitle(plan)}`}
    >
      <header className="plan-card__head">
        <button
          type="button"
          className="plan-card__toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((value) => !value)}
        >
          <ListChecks size={16} aria-hidden="true" className="plan-card__icon" />
          <span className="plan-card__title">{planCardTitle(plan)}</span>
          <AppBadge tone={tone} label={stateLabel} />
          <span className="plan-card__counts">
            {planTaskCount(plan)} 个任务
            {reviewers > 0 ? ` · ${reviewers} 个评审` : ''}
          </span>
          <span className="plan-card__chevron" aria-hidden="true">
            {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </span>
        </button>
      </header>

      <div id={bodyId} className="plan-card__body" hidden={!open}>
        <p
          className={`plan-card__hint plan-card__hint--${plan.state === 'rejected' || plan.state === 'confirmed' ? 'warning' : 'normal'}`}
        >
          {plan.state === 'landed' && <CircleCheck size={13} aria-hidden="true" />}
          {plan.state === 'rejected' && <CircleAlert size={13} aria-hidden="true" />}
          <span>{planStateHint(plan)}</span>
        </p>

        {typeof plan.description === 'string' && plan.description.trim().length > 0 && (
          <p className="plan-card__desc">{plan.description}</p>
        )}

        {tasks.length === 0 ? (
          <p className="plan-card__empty">计划没有任务（后端应已拒绝该草稿）。</p>
        ) : (
          <ol className="plan-card__tasks">
            {tasks.map((task, index) => {
              const key = planTaskKey(task, index);
              const writePaths = planTaskWritePaths(task);
              const dependencies = planTaskDependencies(task);
              const isReviewer = task.role === 'reviewer';
              return (
                <li className="plan-task" key={`${key}-${index}`}>
                  <div className="plan-task__head">
                    <span className="plan-task__key mono">{key}</span>
                    <span className="plan-task__agent">
                      <Terminal size={12} aria-hidden="true" />
                      {planTaskAgent(task)}
                    </span>
                    <span className={`plan-task__role${isReviewer ? ' is-reviewer' : ''}`}>
                      {planTaskRoleLabel(task)}
                      {isReviewer && task.review_of != null ? ` · ${String(task.review_of)}` : ''}
                    </span>
                  </div>
                  {typeof task.description === 'string' && task.description.trim().length > 0 && (
                    <p className="plan-task__desc">{task.description}</p>
                  )}
                  <p className="plan-task__prompt">{task.prompt ?? '（未给出 prompt）'}</p>
                  {(writePaths.length > 0 || dependencies.length > 0) && (
                    <div className="plan-task__facts">
                      {writePaths.length > 0 && (
                        <span className="plan-task__fact">
                          <span className="plan-task__fact-label">写范围</span>
                          {writePaths.map((path) => (
                            <code className="plan-task__path" key={path}>
                              {path}
                            </code>
                          ))}
                        </span>
                      )}
                      {dependencies.length > 0 && (
                        <span className="plan-task__fact">
                          <span className="plan-task__fact-label">依赖</span>
                          {dependencies.join('、')}
                        </span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        {warnings.length > 0 && (
          <div className="plan-card__validation plan-card__validation--warning" role="status">
            <p className="plan-card__validation-title">
              <CircleAlert size={13} aria-hidden="true" />
              校验警告（不阻止确认）
            </p>
            <ul className="plan-card__error-list">
              {warnings.map((warning, index) => (
                <li className="plan-card__error" key={`${warning.code}-${index}`}>
                  <code className="plan-card__code">{planErrorCode(warning)}</code>
                  <span>{planWarningText(warning)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {errors.length > 0 && (
          <div className="plan-card__validation plan-card__validation--error" role="alert">
            <p className="plan-card__validation-title">
              <CircleAlert size={13} aria-hidden="true" />
              校验未通过，计划不能落地
            </p>
            <ul className="plan-card__error-list">
              {errors.map((error, index) => (
                <li className="plan-card__error" key={`${error.code}-${index}`}>
                  <code className="plan-card__code">{planErrorCode(error)}</code>
                  <span>{planErrorText(error)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {landed.length > 0 && (
          <section className="plan-card__landed" aria-label="落地结果">
            <p className="plan-card__landed-title">已创建 {landed.length} 个任务</p>
            <ul className="plan-card__landed-list">
              {landed.map((entry) => (
                <li key={entry.task_id}>
                  <code className="mono">{entry.key}</code>
                  <span className="plan-card__arrow" aria-hidden="true">
                    →
                  </span>
                  <a className="text-link mono" href={`#/tasks/${entry.task_id}`}>
                    {entry.task_id.slice(0, 8)}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}

        {plan.landing_error != null && plan.landing_error.trim().length > 0 && (
          <p className="plan-card__landing-error" role="alert">
            <strong>落地失败：</strong>
            {plan.landing_error}
            {landed.length > 0
              ? `（已创建 ${landed.length} 个任务，剩余任务需手工创建，见计划证据 §9）`
              : '（没有任务创建成功，计划未落地）'}
          </p>
        )}

        {(confirmedBy != null || confirmedAt != null) && (
          <p className="plan-card__meta-line">
            确认人 {confirmedBy ?? '未知'}
            {confirmedAt != null ? ` · ${formatRelative(confirmedAt)}` : ''}
          </p>
        )}

        {canConfirmPlan(plan) ? (
          <div className="plan-card__confirm">
            <AppButton
              label={isConfirming ? '正在确认…' : '确认并创建任务'}
              tone="primary"
              icon={<CircleCheck size={15} />}
              isLoading={isConfirming}
              isDisabled={isConfirming}
              onClick={() => onConfirm?.(plan.plan_id)}
            />
            <p className="plan-card__hint">
              确认后才会创建任务；Muse/执行器不能确认。
            </p>
          </div>
        ) : (
          blockedReason != null &&
          plan.state !== 'landed' && (
            <p className="plan-card__hint">{blockedReason}</p>
          )
        )}

        {confirmError != null && (
          <p className="plan-card__confirm-error" role="alert">
            <CircleAlert size={13} aria-hidden="true" />
            {confirmError}
          </p>
        )}
      </div>
    </article>
  );
}