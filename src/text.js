// Token estimation and summary truncation shared by the message protocol, the
// chat context builder and the approval cards. Kept in its own module so the
// context builder can use it without importing MessageService (and creating a
// needless cycle).

function isCjk(code) {
  return code >= 0x2e80;
}

// Conservative, tokenizer-free upper bound: one token per CJK character and
// one token per four remaining characters. It over-counts rather than under-
// counts, so a summary accepted here stays within the configured budget.
export function estimateTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (isCjk(ch.codePointAt(0))) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

export function truncateSummary(text, maxTokens) {
  const raw = String(text ?? '');
  const tokens = estimateTokens(raw);
  if (tokens <= maxTokens) return { text: raw, tokens, truncated: false };
  let used = 0;
  let out = '';
  for (const ch of raw) {
    const add = isCjk(ch.codePointAt(0)) ? 1 : 0.25;
    if (used + add > maxTokens) break;
    used += add;
    out += ch;
  }
  out = out.trimEnd();
  return { text: out, tokens: estimateTokens(out), truncated: true };
}

function summaryFromJsonText(raw) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && typeof value.summary === 'string') {
      return value.summary;
    }
  } catch { /* fall through to the tolerant extraction below */ }
  // Malformed JSON is still worth one attempt: agents occasionally emit a
  // nearly-valid object, and the summary string is the only part we need.
  const match = String(raw).match(/"summary"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`);
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * P1-8: turn a task's final result text into a human-readable title.
 *
 * Executors are instructed to end with
 *   <agent_reply>{"summary":"…","files":[…],"done":true}</agent_reply>
 * and the raw text is also what `task.summary` stores. The task list must not
 * show that protocol envelope: extract the JSON `summary`, fall back to the
 * first non-empty line, collapse whitespace and cap the length. `null` means
 * "nothing readable" — callers then show their own `任务 #id` fallback instead
 * of raw JSON. The full original text stays available in `task_status`.
 */
export function humanTaskTitle(text, max = 120) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  let candidate = null;
  const tagged = raw.match(/<agent_reply>\s*([\s\S]*?)\s*<\/agent_reply>/i);
  if (tagged) {
    candidate = summaryFromJsonText(tagged[1]);
  }
  if (candidate == null) {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      candidate = summaryFromJsonText(fenced[1]);
    }
  }
  if (candidate == null && /^\{[\s\S]*\}$/.test(raw)) {
    candidate = summaryFromJsonText(raw);
  }

  // Unparseable JSON-like output is not a title; let the caller use its id.
  if (candidate == null && /^[{[]/.test(raw) && /"[A-Za-z_][\w-]*"\s*:/.test(raw)) {
    return null;
  }

  const body = candidate != null
    ? String(candidate)
    : raw.replace(/<\/?agent_reply>/gi, ' ');
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const flat = firstLine.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const limit = Math.max(8, Number(max) || 120);
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

// Keep the newest messages that fit the budget. Input and output stay in
// ascending order; the oldest messages are dropped first.
export function fitMessagesToTokenBudget(messages, tokenBudget) {
  const budget = Math.max(64, Number(tokenBudget) || 6000);
  const picked = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    const cost = estimateTokens(item.body ?? item.summary ?? '') + 12;
    if (used + cost > budget && picked.length > 0) break;
    used += cost;
    picked.push(item);
  }
  picked.reverse();
  return { messages: picked, tokens: used, truncated: picked.length < messages.length };
}