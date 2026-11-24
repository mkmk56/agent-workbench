import type { ReactNode } from 'react';

/**
 * P2-13: the single empty / loading language for the whole console.
 *
 * Before this, the chat stream, Discover, Files, Tasks, Task detail and the
 * chat sidebar each drew their own empty state (centred glyph + title, dashed
 * card, Astryx default) and loading was a spinner here, a bare sentence there.
 * Both components below share one frame, so a page never changes shape when it
 * moves from "loading" to "empty". `page` is the bounded dashed panel for a
 * page region; `inline` is the compact version for a stream or sidebar.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  variant = 'page',
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  variant?: 'page' | 'inline';
}) {
  return (
    <div className={`state-view state-view--empty state-view--${variant}`} role="status">
      {icon != null && (
        <span className="state-view__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <p className="state-view__title">{title}</p>
      {description != null && <p className="state-view__desc">{description}</p>}
      {action != null && <div className="state-view__action">{action}</div>}
    </div>
  );
}

export function LoadingState({
  label = '正在读取…',
  variant = 'page',
}: {
  label?: string;
  variant?: 'page' | 'inline';
}) {
  return (
    <div
      className={`state-view state-view--loading state-view--${variant}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="state-view__spinner" aria-hidden="true" />
      <p className="state-view__desc">{label}</p>
    </div>
  );
}