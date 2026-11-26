/**
 * Loading mode A — sweep skeleton (2026-11-26).
 *
 * Replaces the bare spinner where the shape of the incoming content is known:
 * the chat list and the message stream. Both variants mirror the real layout
 * (row height, avatar size, bubble widths), so content can land without the
 * list jumping.
 *
 * The sweep is one soft translucent band travelling left -> right every
 * 1500ms (transform only). `prefers-reduced-motion` stops the band in CSS and
 * leaves still placeholders.
 */

const CHAT_NAME_WIDTHS = ['62%', '48%', '70%', '55%', '66%', '44%'];
const CHAT_PREVIEW_WIDTHS = ['86%', '72%', '92%', '64%', '80%', '58%'];

export function ChatListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div
      className="skeleton chat-skeleton"
      role="status"
      aria-busy="true"
      aria-live="polite"
    >
      <span className="sr-only">正在读取群聊…</span>
      {Array.from({ length: rows }, (_, index) => (
        <div className="chat-skeleton__row" key={index} aria-hidden="true">
          <span className="skeleton__block chat-skeleton__avatar" />
          <span className="chat-skeleton__lines">
            <span
              className="skeleton__block chat-skeleton__line"
              style={{ width: CHAT_NAME_WIDTHS[index % CHAT_NAME_WIDTHS.length] }}
            />
            <span
              className="skeleton__block chat-skeleton__line"
              style={{ width: CHAT_PREVIEW_WIDTHS[index % CHAT_PREVIEW_WIDTHS.length] }}
            />
          </span>
        </div>
      ))}
      <span className="skeleton__sweep" aria-hidden="true" />
    </div>
  );
}

export function MessageSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div
      className="skeleton msg-skeleton"
      role="status"
      aria-busy="true"
      aria-live="polite"
    >
      <span className="sr-only">正在读取消息…</span>
      {Array.from({ length: rows }, (_, index) => (
        <div className="msg-skeleton__row" key={index} aria-hidden="true">
          <span className="skeleton__block msg-skeleton__avatar" />
          <span className="skeleton__block msg-skeleton__bubble" />
        </div>
      ))}
      <span className="skeleton__sweep" aria-hidden="true" />
    </div>
  );
}