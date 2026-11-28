import { CircleAlert } from '../ui/icons';
import { chatQueueNotice, chatQueueSummary } from '../lib/chat-queue-status';
import type { ChatParticipant } from '../types';

/**
 * Phase 2.3 (Q12 B) — the chat-level queue notice.
 *
 * The engine reports delivery counts per participant in `chat_status`. This
 * banner is the only place the whole chat can see that messages are waiting,
 * and — more importantly — that some of them are *paused* (Q12 failure stop)
 * and will not be auto-sent. A held message must never be described as
 * "queued": the reader has to resend it.
 *
 * Nothing is rendered when every count is zero, so a healthy chat is quiet.
 */
export function QueueNoticeBanner({
  participants,
}: {
  participants: readonly ChatParticipant[];
}) {
  const notice = chatQueueNotice(chatQueueSummary(participants));
  if (notice == null) {
    return null;
  }
  return (
    <div
      className={`chat-queue-banner${notice.tone === 'warning' ? ' is-warning' : ''}`}
      role="status"
      aria-label="消息队列状态"
    >
      <CircleAlert size={14} aria-hidden="true" />
      <span className="chat-queue-banner__text">
        <span className="chat-queue-banner__title">{notice.title}</span>
        {notice.detail}
      </span>
    </div>
  );
}