import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import crossSpawn from 'cross-spawn';

function truncate(value, max = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text;
}

// Build CLI arguments for `agy` (Antigravity CLI v1.5+).
// Locked decisions:
//   - Print mode with structured JSON output (`-p`, `--output-format json`)
//   - Full permissions (`--dangerously-skip-permissions`) paired with worktree
//     isolation and per-agent concurrency cap (`WORKBENCH_AGY_MAX_PARALLEL_TASKS=1`)
//   - `--print-timeout` omitted by default (0 = unlimited) unless explicitly set
//   - Native session resume via `--resume <conversation_id>`
export function buildAgyArgs(task, config = {}) {
  const args = [
    '-p', task.prompt,
    '--output-format', 'json',
    '--dangerously-skip-permissions'
  ];
  const explicitTimeoutS = Number(task.print_timeout_s ?? config.agyPrintTimeoutS ?? 0);
  if (Number.isFinite(explicitTimeoutS) && explicitTimeoutS > 0) {
    args.push('--print-timeout', `${Math.max(30, Math.ceil(explicitTimeoutS))}s`);
  }
  if (task.model) args.push('--model', task.model);
  if (task.resume && task.session_id) args.push('--resume', task.session_id);
  return args;
}

// Parse `agy --output-format json` stdout into a normalized result object.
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

function triggerSession1Runner(taskName, ctx) {
  try {
    const child = crossSpawn('schtasks.exe', ['/Run', '/TN', taskName], {
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref?.();
    child.on('error', () => { /* scheduled 1-min safety poll will still pick up */ });
  } catch (error) {
    ctx.log('system', `agy runner on-demand trigger skipped: ${error.message}`);
  }
}

// A2 Session 1 Runner Executor:
// Never spawns agy.exe directly inside the engine's Windows session (which may
// be Session 0 without desktop DPAPI access). Instead enqueues a job JSON into
// `data/agy-queue/pending/<taskId>.json`, triggers the Session 1 Interactive
// Scheduled Task `AgentWorkbenchAgyRunner`, and polls `results/<taskId>.json`.
export const agyExecutor = {
  name: 'agy',
  resumeSupported: true,
  start(task, ctx) {
    const queueRoot = ctx.config.agyQueueDir
      || join(ctx.config.dataDir || join(ctx.config.root, 'data'), 'agy-queue');
    const pendingDir = join(queueRoot, 'pending');
    const resultsDir = join(queueRoot, 'results');
    const cancelDir = join(queueRoot, 'cancel');
    mkdirSync(pendingDir, { recursive: true });
    mkdirSync(resultsDir, { recursive: true });
    mkdirSync(cancelDir, { recursive: true });

    const args = buildAgyArgs(task, ctx.config);
    const runnerTaskName = ctx.config.agyRunnerTaskName || 'AgentWorkbenchAgyRunner';
    const pollMs = Math.max(100, Number(ctx.config.agyPollMs ?? 400));

    ctx.log('system',
      `agy A2 Session 1 runner queue=${queueRoot} task=${runnerTaskName} `
      + `model=${task.model ?? 'cli-default'} source=${task.model_source ?? 'unknown'}`);

    const pendingTmp = join(pendingDir, `${task.id}.json.tmp`);
    const pendingPath = join(pendingDir, `${task.id}.json`);
    const resultPath = join(resultsDir, `${task.id}.json`);
    const cancelPath = join(cancelDir, `${task.id}.flag`);

    const jobPayload = {
      task_id: task.id,
      cwd: task.cwd || ctx.config.root,
      args,
      resume: Boolean(task.resume),
      session_id: task.session_id || null,
      model: task.model || null,
      created_at: new Date().toISOString()
    };
    writeFileSync(pendingTmp, JSON.stringify(jobPayload, null, 2), 'utf8');
    renameSync(pendingTmp, pendingPath);

    if (ctx.config.agyDisableSchtasksTrigger !== true) {
      triggerSession1Runner(runnerTaskName, ctx);
    }

    let settled = false;
    const pollTimer = setInterval(() => {
      if (settled) return;
      if (!existsSync(resultPath)) return;
      let raw;
      try {
        raw = readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '');
      } catch {
        return; // still finishing write/move
      }
      let runnerResult;
      try {
        runnerResult = JSON.parse(raw);
      } catch {
        return;
      }
      settled = true;
      clearInterval(pollTimer);
      try { unlinkSync(resultPath); } catch { /* ignore */ }

      const stdout = String(runnerResult.stdout ?? '');
      const stderr = String(runnerResult.stderr ?? '');
      const exitCode = Number.isFinite(Number(runnerResult.exit_code))
        ? Number(runnerResult.exit_code)
        : 1;

      if (stdout) ctx.log('stdout', stdout.trim());
      if (stderr) ctx.log('stderr', stderr.trim());
      ctx.log('system',
        `agy runner finished session=S${runnerResult.session_id_os ?? '?'} `
        + `runner_pid=${runnerResult.runner_pid ?? '?'} exit=${exitCode} `
        + `cancelled=${Boolean(runnerResult.cancelled)}`);

      const evaluated = evaluateAgyOutput(stdout, {
        exitCode,
        stderr,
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
      ctx.exit({ code: exitCode, signal: runnerResult.cancelled ? 'SIGTERM' : null });
    }, pollMs);
    pollTimer.unref?.();

    return {
      pid: null,
      images: ['agy', 'agy.exe'],
      cancel: () => {
        if (settled) return { confirmed: true };
        // If the job is still pending and not claimed by runner yet, remove it directly.
        if (existsSync(pendingPath)) {
          try {
            unlinkSync(pendingPath);
            settled = true;
            clearInterval(pollTimer);
            ctx.exit({ code: 143, signal: 'SIGTERM' });
            return { confirmed: true };
          } catch { /* fall through to cancel flag */ }
        }
        try {
          writeFileSync(cancelPath, new Date().toISOString(), 'utf8');
        } catch { /* ignore */ }
        return { confirmed: true };
      }
    };
  }
};
