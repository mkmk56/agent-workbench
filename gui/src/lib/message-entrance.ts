/**
 * Which chat rows play the "new message" entrance (motion pass, 2026-11-25).
 *
 * The rule is deliberately not "every row you have not seen": that would
 * animate the first paint of a chat and every page of older history loaded by
 * "load earlier". A row animates only when it appears *after* the row that was
 * last on screen, i.e. it was appended to the live tail.
 *
 * Kept as a pure function so the stream does not need a browser to be tested.
 */
export function entranceKeys(
  stream: readonly { key: string }[],
  anchorKey: string | null,
  seen: ReadonlySet<string>,
): Set<string> {
  const entering = new Set<string>();
  if (anchorKey == null || stream.length === 0) {
    return entering;
  }
  const anchorIndex = stream.findIndex((item) => item.key === anchorKey);
  if (anchorIndex < 0) {
    // The anchor fell out of the window (filter change, chat switch): nothing
    // can be proven to be new, so nothing animates.
    return entering;
  }
  for (const item of stream.slice(anchorIndex + 1)) {
    if (!seen.has(item.key)) {
      entering.add(item.key);
    }
  }
  return entering;
}