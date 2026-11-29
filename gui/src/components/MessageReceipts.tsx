import {
  ackSourceLabel,
  messageReceipts,
  receiptAgentLabel,
  type RecipientReceipt,
} from '../lib/chat-receipts';
import type { ChatMessage } from '../lib/chat';
import { formatClock } from '../lib/labels';

/**
 * Phase 2.5 (Q15=B) — the per-recipient strong receipt row.
 *
 * Four states are rendered separately: 未确认 / 已送达 / 已读 / 已回复, one chip
 * per recipient, so a two-agent dispatch cannot be summarised into one word.
 * The chips are the *delivery* fact only: the message's own status (queued,
 * held, failed, answered) stays in the bubble's status chip, per the E-4 rule
 * that receipt facts and conclusion facts are shown in two places.
 *
 * `held`/`failed` recipients are deliberately not rendered here — the 2.3 queue
 * surfaces already label them 已暂停/投递失败, and a paused handoff is not one
 * of the four states.
 */
function detailTitle(receipt: RecipientReceipt): string {
  const lines: string[] = [];
  if (receipt.meta != null) {
    lines.push(receipt.meta.hint);
  }
  if (receipt.acked_at != null) {
    const source = ackSourceLabel(receipt.ack_source) ?? '未知来源';
    lines.push(`接收方确认：${formatClock(receipt.acked_at)}（${source}）`);
  } else if (receipt.legacy_unverified) {
    lines.push('升级前的历史记录，没有接收方确认凭据。');
  }
  if (receipt.read_at != null) {
    lines.push(`已读：${formatClock(receipt.read_at)}`);
  }
  if (receipt.replied_at != null) {
    lines.push(`回复：${formatClock(receipt.replied_at)}`);
  }
  if (receipt.mode != null) {
    lines.push(`投递通道：${receipt.mode}`);
  }
  return lines.join('\n');
}

export function MessageReceipts({ message }: { message: ChatMessage }) {
  const receipts = messageReceipts(message);
  if (receipts.length === 0) {
    return null;
  }
  return (
    <div className="chat-receipts" role="list" aria-label="回执（按接收方）">
      <span className="chat-receipts__label" aria-hidden="true">
        回执
      </span>
      {receipts.map((receipt) => {
        const meta = receipt.meta;
        return (
          <span
            key={receipt.agent}
            role="listitem"
            className={`chat-receipt chat-receipt--${receipt.state}`}
            data-receipt-state={receipt.state}
            title={detailTitle(receipt)}
          >
            <span className="chat-receipt__agent">{receiptAgentLabel(receipt.agent)}</span>
            <span className="chat-receipt__dot" aria-hidden="true" />
            <span className="chat-receipt__state">{meta?.label ?? receipt.state}</span>
            {receipt.legacy_unverified && (
              <span className="chat-receipt__legacy">旧记录</span>
            )}
          </span>
        );
      })}
    </div>
  );
}