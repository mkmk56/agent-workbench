import { describeResolution, resolveAgyCommand } from '../config.js';
import { spawnProcess, appendPathOnce, terminateTree } from './process.js';

function truncate(value, max = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text;
}

// Build CLI arguments for `agy` (Antigravity CLI v1.5+).
// Decisions (ADR-0001 / I2 / I3):
//   - Print mode with structured JSON output (`-p`, `--output-format json`)
//   - Full permissions (`--dangerously-skip-permissions`) paired with worktree
//     isolation and per-agent concurrency cap (`WORKBENCH_AGY_MAX_PARALLEL_TASKS=1`)
//   - Native session resume via `--resume <conversation_id>`
export function buildAgyArgs(task, config = {}) {
  const args = [
    '-p', task.prompt,
    '--output-format', 'json',
    '--dangerously-skip-permissions'
  ];
  const timeoutMs = Number(task.timeout_ms ?? config.taskTimeoutMs ?? 0);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const secs = Math.max(30, Math.ceil(timeoutMs / 1000));
    args.push('--print-timeout', `${secs}s`);
  }
  if (task.model) args.push('--model', task.model);
  if (task.resume && task.session_id) args.push('--resume', task.session_id);
  return args;
}

// Parse `agy --output-format json` stdout into a normalized result object.
// Handles clean single-object JSON as well as trailing/leading diagnostic lines.
export function parseAgyJson(rawStdout) {
  const trimmed = String(rawStdout ?? '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty_output_possible_quota', payload: null };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, reason: null, payload: parsed };
    }
  } catch {
    // Fallback: scan lines from the end for the final JSON object.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i].trim();
      if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, reason: null, payload: parsed };
        }
      } catch {
        // continue scanning
      }
    }
  }
  return { ok: false, reason: 'invalid_json', payload: null };
}

export function buildAgyMetrics(payload, text, requestedModel = null) {
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : null;
  const input = Number(usage?.input_tokens ?? 0);
  const output = Number(usage?.output_tokens ?? 0);
  const thinking = Number(usage?.thinking_tokens ?? 0);
  const cacheRead = Number(usage?.cache_read_tokens ?? 0);
  const tokenUsage = usage
    ? {
      input,
      output,
      ...(thinking > 0 ? { thinking } : {}),
      cache_read: cacheRead,
      cache_creation: 0
    }
    : null;
  const durationSec = Number(payload?.duration_seconds);
  const latencyMs = Number.isFinite(durationSec) && durationSec >= 0
    ? Math.round(durationSec * 1000)
    : null;
  const conversationId = typeof payload?.conversation_id === 'string' && payload.conversation_id
    ? payload.conversation_id
    : null;
  const model = typeof payload?.model === 'string' && payload.model
    ? payload.model
    : (requestedModel || null);

  return {
    provider: 'google-antigravity',
    model,
    provider_request_id: conversationId,
    token_usage: tokenUsage,
    token_usage_json: tokenUsage ? JSON.stringify(tokenUsage) : null,
    cost_usd: null,
    latency_ms: latencyMs,
    duration_api_ms: latencyMs,
    ttft_ms: null,
    usage_source: usage ? 'json' : 'unknown',
    session_id: conversationId,
    response_summary: truncate(text)
  };
}

export function evaluateAgyOutput(rawStdout, { exitCode = 0, stderr = '', requestedModel = null } = {}) {
  const parsed = parseAgyJson(rawStdout);
  if (!parsed.ok) {
    const errText = String(stderr || '').trim();
    const detail = parsed.reason === 'empty_output_possible_quota'
      ? (exitCode === 0
        ? 'agy exited 0 with empty stdout (possible quota exhaustion or silent abort)'
        : `agy exited ${exitCode} with empty stdout${errText ? `: ${truncate(errText, 240)}` : ''}`)
      : `agy returned unparseable JSON output${errText ? `: ${truncate(errText, 240)}` : ''}`;
    return {
      isError: true,
      text: detail,
      reason: parsed.reason,
      conversationId: null,
      tokens: { input: 0, output: 0 },
      metrics: null
    };
  }

  const payload = parsed.payload;
  const status = String(payload.status ?? '').trim().toUpperCase();
  const denied = Array.isArray(payload.denied_actions) ? payload.denied_actions : [];
  const responseText = typeof payload.response === 'string' ? payload.response.trim() : '';
  const errorMessage = typeof payload.error === 'string' ? payload.error.trim() : '';
  const conversationId = typeof payload.conversation_id === 'string' && payload.conversation_id
    ? payload.conversation_id
    : null;

  const isSuccess = status === 'SUCCESS' && denied.length === 0 && !errorMessage && exitCode === 0;
  let text = responseText;
  if (!isSuccess) {
    const parts = [];
    if (status && status !== 'SUCCESS') parts.push(`status=${status}`);
    if (errorMessage) parts.push(errorMessage);
    if (denied.length > 0) parts.push(`denied_actions=${denied.length}`);
    if (responseText) parts.push(responseText);
    text = parts.join(' | ') || `agy failed (exit=${exitCode})`;
  }

  const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : {};
  return {
    isError: !isSuccess,
    text,
    reason: isSuccess ? null : (denied.length > 0 ? 'permission_denied' : (status || 'agy_error').toLowerCase()),
    conversationId,
    tokens: {
      input: Number(usage.input_tokens ?? 0),
      output: Number(usage.output_tokens ?? 0)
    },
    metrics: buildAgyMetrics(payload, text, requestedModel)
  };
}

export const agyExecutor = {
  name: 'agy',
  resumeSupported: true,
  start(task, ctx) {
    const resolved = resolveAgyCommand();
    ctx.log('system', describeResolution(resolved));
    if (!resolved.found) {
      throw new Error('agy executable not found; install Antigravity CLI or set WORKBENCH_AGY_ENTRY');
    }
    const args = buildAgyArgs(task, ctx.config);
    ctx.log('system',
      `per-agent model=${task.model ?? 'cli-default'} source=${task.model_source ?? 'unknown'}`);

    const env = {};
    env.PATH = appendPathOnce(process.env.PATH, 'C:\\Claude\\pwsh7');
    // Pass LOCALAPPDATA (binary/cache directory) only; never pass APPDATA
    // (where engine credentials live).
    if (process.env.LOCALAPPDATA) env.LOCALAPPDATA = process.env.LOCALAPPDATA;

    const stdoutLines = [];
    const stderrLines = [];

    const child = spawnProcess({
      command: resolved.command,
      args,
      env,
      cwd: task.cwd || ctx.config.root,
      onLine: (stream, line) => {
        ctx.log(stream, line);
        if (stream === 'stdout') stdoutLines.push(line);
        else if (stream === 'stderr') stderrLines.push(line);
      },
      onExit: (info) => {
        const evaluated = evaluateAgyOutput(stdoutLines.join('\n'), {
          exitCode: info?.code ?? 0,
          stderr: stderrLines.join('\n'),
          requestedModel: task.model ?? null
        });
        if (evaluated.conversationId) {
          ctx.setSessionId(evaluated.conversationId);
        }
        if (evaluated.reason) {
          ctx.log('system', `agy result classification: ${evaluated.reason}`);
        }
        ctx.setResult({
          isError: evaluated.isError,
          text: evaluated.text,
          tokens: evaluated.tokens,
          metrics: evaluated.metrics
        });
        ctx.exit(info);
      }
    });

    const expectedImages = [resolved.command, resolved.entry, 'agy', 'agy.exe', 'cmd'].filter(Boolean);
    return {
      pid: child.pid,
      images: expectedImages,
      cancel: () => terminateTree(child.pid, {
        expectedImages,
        isAlive: () => child.exitCode === null && child.signalCode === null
      })
    };
  }
};
