// Phase 2.5 (Q15=B): strong delivery receipts.
//
// A chat delivery has one transport state (`status`) and one public receipt
// state. The four receipt states are deliberately ordered:
//
//   queued    -> stored/queued, no receiver confirmation yet
//   delivered -> the receiving executor acknowledged the handoff (or the PTY
//                transport confirmed the write)
//   read      -> the receiving agent pulled the message through a read surface
//   replied   -> the receiving agent published a reply to it
//
// `delivered` is NEVER inferred from "a task row was created". Only an explicit
// ack (acked_at/ack_source) moves a delivery out of `queued`. Failure states
// (failed/held/skipped) stay visible as themselves instead of being mislabelled
// as one of the four happy states.

export const RECEIPT_STATES = ['queued', 'delivered', 'read', 'replied'];

const RECEIPT_RANK = { queued: 0, delivered: 1, read: 2, replied: 3 };

const FAILURE_STATES = new Set(['failed', 'held', 'skipped']);

export function deriveReceiptState(delivery = {}) {
  if (!delivery) return 'queued';
  if (delivery.replied_at || delivery.receipt_state === 'replied') return 'replied';
  // E-R1 (2.5 errata): the transport failure/park states outrank the
  // read/ack milestones. E-1 keeps `read_at` on a row that is still queued for
  // dispatch; if that row later fails to launch (failed/not_acknowledged) or
  // is parked by the Q12 failure stop (held), the public receipt must report
  // the failure instead of claiming the message was read. A reply still wins:
  // it is proof the receiving agent actually saw and answered the message.
  if (FAILURE_STATES.has(delivery.status)) return delivery.status;
  if (delivery.status === 'dead_letter') return 'failed';
  if (delivery.read_at || delivery.receipt_state === 'read') return 'read';
  if (delivery.acked_at || delivery.receipt_state === 'delivered') return 'delivered';
  if (delivery.status === 'visible') return 'visible';
  return 'queued';
}

// Aggregate a message's action deliveries (visibility rows are not deliveries
// in the receipt sense). The aggregate is the LEAST advanced recipient so that
// one agent acknowledging cannot make a two-agent dispatch look delivered while
// the other has not confirmed anything. When every action delivery failed, the
// failure is the aggregate instead of a misleading `queued`.
export function aggregateReceiptState(deliveries = []) {
  const action = (deliveries ?? []).filter((delivery) => delivery && delivery.status !== 'visible');
  if (action.length === 0) return 'stored';
  const states = action.map(deriveReceiptState);
  const actionable = states.filter((state) => RECEIPT_RANK[state] !== undefined);
  if (actionable.length === 0) {
    if (states.includes('failed')) return 'failed';
    if (states.includes('held')) return 'held';
    if (states.includes('skipped')) return 'skipped';
    return 'queued';
  }
  return actionable.reduce(
    (lowest, state) => (RECEIPT_RANK[state] < RECEIPT_RANK[lowest] ? state : lowest),
    actionable[0]
  );
}

export function receiptRank(state) {
  return RECEIPT_RANK[state] ?? -1;
}