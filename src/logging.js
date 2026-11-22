// ---------------------------------------------------------------------------
// Log redaction (defense in depth)
//
// logs/server.log and logs/server-direct.log are stdout/stderr captures of the
// engine process, so anything passed to console.* is persisted and may be read
// or shared later. Request metadata (notably `requestInfo.headers.authorization`)
// must never be written verbatim, even if a future logging path forgets to
// summarize its arguments.
//
// Two layers:
//   1. Key-based redaction for structured values (authorization, cookie, ...).
//   2. Value-based scrubbing for free text: the exact configured secret values
//      (read once from config into memory), `Bearer <token>` pairs, pachat_
//      access tokens and 64-character hex credentials.
//
// The secret values themselves are only ever compared in memory here; they are
// never embedded in code or written to a log line.
// ---------------------------------------------------------------------------

export const REDACTED = '<redacted>';

const SENSITIVE_KEY =
  /(authorization|cookie|token|secret|password|passwd|api[_-]?key|pairing_code|invite_code|code_hash)/i;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const ACCESS_TOKEN_VALUE = /\bpachat_[A-Za-z0-9_-]+/g;
const LEGACY_HEX_TOKEN_VALUE = /\b[0-9a-fA-F]{64}\b/g;

export function isSensitiveLogKey(key) {
  return typeof key === 'string' && SENSITIVE_KEY.test(key);
}

function secretList(secrets) {
  const unique = new Set();
  for (const value of secrets ?? []) {
    // Ignore empty/short values: replacing them everywhere would mangle the
    // log without protecting anything meaningful.
    if (typeof value === 'string' && value.length >= 16) unique.add(value);
  }
  // Longest first so one secret can never partially mask another.
  return [...unique].sort((a, b) => b.length - a.length);
}

// Build a text sanitizer bound to a set of known secrets. The returned function
// is safe to call for every log line.
export function createLogSanitizer(secrets = []) {
  const known = secretList(secrets);
  return function redactText(value) {
    let text = String(value ?? '');
    for (const secret of known) {
      if (text.includes(secret)) text = text.split(secret).join(REDACTED);
    }
    return text
      .replace(BEARER_VALUE, `Bearer ${REDACTED}`)
      .replace(ACCESS_TOKEN_VALUE, REDACTED)
      .replace(LEGACY_HEX_TOKEN_VALUE, REDACTED);
  };
}

// Gather every bearer credential the process knows about. Executors and agent
// tokens are included so a per-task token echoed into a log is scrubbed too.
export function collectLogSecrets(config = {}) {
  const values = [config?.token, config?.humanToken, config?.museToken];
  if (config?.agentTokens && typeof config.agentTokens === 'object') {
    values.push(...Object.values(config.agentTokens));
  }
  return values;
}

// Recursively redact a value before it is handed to console.*. Strings are
// scrubbed by value; object keys that name a credential are replaced wholesale.
// Errors keep their shape (name/stack) so failures remain diagnosable.
export function redactLogValue(value, redactText, depth = 0, seen = new WeakSet()) {
  if (depth > 6) return '<nested>';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    const clone = new Error(redactText(value.message));
    clone.name = value.name;
    if (value.stack) clone.stack = redactText(value.stack);
    return clone;
  }
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<buffer ${value.length} bytes>`;
  if (seen.has(value)) return '<circular>';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogValue(entry, redactText, depth + 1, seen));
  }
  const out = {};
  let entries;
  try {
    entries = Object.entries(value);
  } catch {
    return '<unserializable>';
  }
  for (const [key, entry] of entries) {
    if (isSensitiveLogKey(key)) {
      out[key] = REDACTED;
    } else {
      try {
        out[key] = redactLogValue(entry, redactText, depth + 1, seen);
      } catch {
        out[key] = '<unserializable>';
      }
    }
  }
  return out;
}

const INSTALLED = Symbol.for('agent-workbench.log-redaction');

// Wrap console.log/info/warn/error/debug so every argument passes through the
// redactor. Idempotent: a second call on the same console is a no-op, which
// keeps repeated imports (and tests) from stacking wrappers.
export function installConsoleRedaction(secrets = [], target = console) {
  if (!target || target[INSTALLED]) return false;
  const redactText = createLogSanitizer(secrets);
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = (...args) => {
      let safe;
      try {
        safe = args.map((arg) => redactLogValue(arg, redactText));
      } catch {
        safe = ['<unserializable log arguments>'];
      }
      return original.apply(target, safe);
    };
  }
  Object.defineProperty(target, INSTALLED, { value: true, enumerable: false });
  return true;
}