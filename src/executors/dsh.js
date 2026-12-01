import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeResolution, resolveDshCommand } from '../config.js';
import { taskConfigDir, writeTaskMcpConfig } from '../mcp-config.js';
import { resolveAgentModel } from '../models.js';
import { spawnProcess, appendPathOnce, terminateTree } from './process.js';

const MAX_HISTORY_CHARS = 12000;

function truncate(value, max = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text;
}

// ---------------------------------------------------------------------------
// Phase 1.5 (Q1=B): explicit structured result for dsh.
//
// The headless profile prints the final assistant message and exits, and the
// old executor treated "exit 0 + non-empty stdout" as success. A run that only
// printed progress text (or stopped half-way) therefore looked COMPLETED, and
// the message layer auto-replied to it (cross-review E2 on 541c4d8).
//
// The executor now appends a result contract to the prompt and requires one
// machine-readable block in stdout. The block carries status/summary/files, so
// success is the agent's explicit statement instead of an inference from the
// exit code. No usable block means no result event; the scheduler then applies
// the 1.2 rule (FAILED, blocker=no_result) and posts no auto-reply.
// ---------------------------------------------------------------------------
export const RESULT_BEGIN = '<<<WORKBENCH_RESULT>>>';
export const RESULT_END = '<<<END_WORKBENCH_RESULT>>>';

// Placeholders are deliberately not valid JSON values: an agent that echoes the
// template instead of filling it in must fail parsing rather than report a
// fabricated success.
export const RESULT_CONTRACT = [
  '',
  '[agent-workbench result contract]',
  'Your run is not complete until your final answer contains exactly one result block:',
  RESULT_BEGIN,
  '{"status":"<success|failed|blocked>","summary":"<your conclusion, non-empty>","files":["<relative/path>"]}',
  RESULT_END,
  'Rules:',
  '- Replace every <...> placeholder. The block must be valid JSON on its own.',
  '- "status" is exactly one of "success", "failed", "blocked".',
  '- "summary" is required and non-empty; an empty summary counts as no result and the run is marked FAILED (no_result).',
  '- "files" lists paths you created or changed, relative to your task working directory; use [] when nothing changed.',
  '- Put the block at the very end of your final answer, after the prose, even when the answer is short.'
].join('\n');

const RESULT_STATUS_ALIASES = new Map([
  ['success', 'success'], ['succeeded', 'success'], ['ok', 'success'],
  ['completed', 'success'], ['done', 'success'], ['pass', 'success'], ['passed', 'success'],
  ['failed', 'failed'], ['failure', 'failed'], ['error', 'failed'], ['fail', 'failed'],
  ['blocked', 'blocked'], ['blocker', 'blocked']
]);

export function normalizeResultStatus(value) {
  if (typeof value !== 'string') return null;
  return RESULT_STATUS_ALIASES.get(value.trim().toLowerCase()) ?? null;
}

/**
 * Extract the executor result event from dsh stdout.
 *
 * Tolerant only about presentation (a fenced JSON body, several blocks where
 * the last one wins); strict about content (non-empty summary, known status),
 * because the whole point of Q1=B is that "something was printed" is not a
 * result.
 *
 * @param {string} stdout
 * @returns {{result: {status: string, summary: string, files: string[]}|null, reason: string|null}}
 */
export function parseDshResult(stdout) {
  const text = String(stdout ?? '');
  if (!text.trim()) return { result: null, reason: 'stdout is empty' };
  const begin = text.lastIndexOf(RESULT_BEGIN);
  const end = text.lastIndexOf(RESULT_END);
  if (begin < 0) return { result: null, reason: 'no WORKBENCH_RESULT block' };
  if (end < begin) return { result: null, reason: 'WORKBENCH_RESULT block is not terminated' };

  let body = text.slice(begin + RESULT_BEGIN.length, end).trim();
  const fenced = body.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) body = fenced[1].trim();

  let payload;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    return { result: null, reason: `WORKBENCH_RESULT is not valid JSON (${error.message})` };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { result: null, reason: 'WORKBENCH_RESULT is not a JSON object' };
  }

  const summary = typeof payload.summary === 'string' ? payload.summary.trim() : '';
  if (!summary) return { result: null, reason: 'WORKBENCH_RESULT has an empty summary' };
  // Defence in depth for the contract template: if the agent pasted it back
  // verbatim, the placeholder prose is not a conclusion.
  if (/<[^<>]+>/.test(summary) && /your conclusion|non-empty/i.test(summary)) {
    return { result: null, reason: 'WORKBENCH_RESULT still contains template placeholders' };
  }

  const status = normalizeResultStatus(payload.status);
  if (!status) {
    return { result: null, reason: `WORKBENCH_RESULT has an unknown status: ${String(payload.status)}` };
  }

  const files = Array.isArray(payload.files)
    ? [...new Set(payload.files
      .filter((file) => typeof file === 'string' && file.trim())
      .map((file) => file.trim()))].slice(0, 200)
    : [];

  return { result: { status, summary, files }, reason: null };
}

function dshHome() {
  return process.env.DSH_HOME ? String(process.env.DSH_HOME) : join(homedir(), '.dsh');
}

// dsh exposes a global usage ledger (not per task). Read it before and after a
// task and attribute only the events that appeared inside that window. This is
// best effort: two concurrent dsh tasks can interleave, so usage_source says
// 'dsh-ledger' rather than claiming per-call precision.
function readLedger() {
  try {
    const path = join(dshHome(), '.dshw-usage.json');
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(doc?.events) ? doc.events : [];
  } catch {
    return null;
  }
}

function ledgerBaseline() {
  const events = readLedger();
  if (!events) return null;
  return events.reduce((max, event) => Math.max(max, Number(event?.ts ?? 0)), 0);
}

function ledgerDelta(baseline) {
  if (baseline === null) return null;
  const events = readLedger();
  if (!events) return null;
  const fresh = events.filter((event) => Number(event?.ts ?? 0) > baseline);
  if (fresh.length === 0) return { events: [], cost: null, tokens: null, model: null };
  const cost = fresh.reduce((sum, event) => sum + (Number(event.cost) || 0), 0);
  const tokens = fresh.reduce((sum, event) => sum + (Number(event.tokens) || 0), 0);
  const model = [...fresh].reverse().find((event) => typeof event.model === 'string')?.model ?? null;
  return { events: fresh, cost, tokens, model };
}

// dsh stores sessions per workspace as
//   <DSH_HOME>/sessions/--C-Claude-agent-workbench-workspace--/session-<uuid>/
// The escaped directory collapses runs of separators to one dash.
export function dshSessionIdFor(cwd, startedAtMs) {
  try {
    const escaped = `--${String(cwd).replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '')}--`;
    const dir = join(dshHome(), 'sessions', escaped);
    let best = null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue;
      const info = statSync(join(dir, entry.name));
      if (info.mtimeMs < startedAtMs - 5000) continue;
      if (!best || info.mtimeMs > best.mtimeMs) best = { name: entry.name, mtimeMs: info.mtimeMs };
    }
    return best ? best.name.replace(/^session-/, '') : null;
  } catch {
    return null;
  }
}

function stitchPrompt(history, prompt) {
  if (!history || history.length === 0) return prompt;
  const lines = ['The following is the transcript of our earlier conversation in this session. Continue from it.', ''];
  let size = 0;
  const picked = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    const text = String(m.text || '');
    if (size + text.length > MAX_HISTORY_CHARS) break;
    size += text.length;
    picked.push(m);
  }
  picked.reverse();
  for (const m of picked) {
    lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`);
    lines.push('');
  }
  lines.push('---');
  lines.push('New message:');
  lines.push(prompt);
  return lines.join('\n');
}

// Phase 2.6 (Q14=B): dsh has no `--model` flag. Its model comes from the
// headless profile's `agent-default-model` entry, so the engine writes a
// per-task patch overlay and passes it with --patch. The patch lives in the
// task-scoped credential directory, which finish() already removes.
export function dshModelPatchPath(config, taskId) {
  return join(taskConfigDir(config, taskId), 'dsh-model.yml');
}

export function writeDshModelPatch(config, { taskId, provider, model }) {
  if (!taskId) throw new Error('taskId is required for a dsh model patch');
  if (!provider || !model) throw new Error('dsh model patch requires provider and model');
  const path = dshModelPatchPath(config, taskId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // JSON.stringify gives a valid YAML double-quoted scalar and keeps a model
  // name from being interpreted as YAML syntax.
  const body = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
    ''
  ].join('\n');
  writeFileSync(path, body, { encoding: 'utf8', mode: 0o600 });
  return path;
}

export const dshExecutor = {
  name: 'dsh',
  resumeSupported: false,
  start(task, ctx) {
    // Same rule as claude: resolve per launch so an upgraded/replaced dsh is
    // picked up without restarting the engine.
    const resolved = resolveDshCommand();
    ctx.log('system', describeResolution(resolved));
    if (!resolved.found) {
      throw new Error('dsh executable not found; set WORKBENCH_DSH_ENTRY or add dsh to PATH');
    }
    // The contract is appended after the task text (and after the stitched
    // history on a resume) so it is the last instruction the model reads.
    const prompt = `${task.resume ? stitchPrompt(ctx.history, task.prompt) : task.prompt}${RESULT_CONTRACT}`;
    const startedAt = Date.now();
    const ledgerBefore = ledgerBaseline();
    let out = '';
    let errText = '';
    let providerRequestId = null;
    // dsh has no built-in MCP client today, but its scoped credential and
    // config path are injected so a future tool bridge cannot accidentally
    // inherit the master token.
    // 2026-11-18 user decision: full permissions for all agents.
    // dsh sandbox is broken on Win10 19045 (restricted-token spawn
    // dies 0xC0000142), so run it unconfined. Overridable via the
    // engine environment (DSH_PERMISSION_MODE).
    // These non-credential keys live outside the try: if the MCP config
    // write throws, env must still carry them, otherwise dsh silently
    // falls back to workspace-write and 0xC0000142 recurs (review 7fcc225).
    // Engine session predates the registry user-PATH update; append the
    // PowerShell 7 dir so bare `pwsh` resolves for dsh children.
    let env = {
      DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'danger-full-access',
      PATH: appendPathOnce(process.env.PATH, 'C:\\Claude\\pwsh7')
    };
    try {
      const mcpConfigPath = writeTaskMcpConfig(ctx.config, {
        agent: 'dsh',
        taskId: task.id,
        token: task.auth_token,
        chatId: task.chat_id || null,
        bridge: task.bridge ?? null
      });
      env = {
        ...env,
        WORKBENCH_MCP_CONFIG: mcpConfigPath,
        WORKBENCH_MCP_URL: ctx.config.mcpUrl,
        WORKBENCH_MCP_TOKEN: task.auth_token
      };
      // Phase 3.5: dsh has no built-in MCP client today, but the bridge URL is
      // exported (with the token in its private config file) for the same
      // future client wiring the engine token already anticipates.
      if (task.bridge?.url) {
        env.WORKBENCH_RUN_BRIDGE_URL = task.bridge.url;
        env.WORKBENCH_RUN_BRIDGE_TOKEN = task.bridge.token;
      }
      ctx.log('system', `dsh task-bound mcp config=${mcpConfigPath} (token injected via env)`);
    } catch (error) {
      ctx.log('system', `dsh mcp config unavailable: ${error.message}`);
    }
    // Phase 2.6: make the member's model explicit for this launch. The patch
    // overrides agent-default-model after the profile layer; no patch means the
    // engine had no model to pass and the CLI profile default applies.
    let modelPatch = null;
    if (task.model) {
      const modelInfo = resolveAgentModel(ctx.config, 'dsh');
      if (modelInfo.provider) {
        try {
          modelPatch = writeDshModelPatch(ctx.config, {
            taskId: task.id,
            provider: modelInfo.provider,
            model: task.model
          });
          ctx.log('system',
            `dsh per-agent model provider=${modelInfo.provider} model=${task.model} patch=${modelPatch}`);
        } catch (error) {
          ctx.log('system', `dsh per-agent model patch unavailable: ${error.message}`);
        }
      } else {
        ctx.log('system',
          `dsh per-agent model ${task.model} has no provider; profile default applies`);
      }
    } else {
      ctx.log('system', 'dsh per-agent model not configured; profile default applies');
    }
    const args = ['--profile', 'headless'];
    if (modelPatch) args.push('--patch', modelPatch);
    args.push(prompt);
    const child = spawnProcess({
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      env,
      cwd: task.cwd || ctx.config.root,
      onLine: (stream, line) => {
        ctx.log(stream, line);
        if (stream === 'stdout') out += `${line}\n`;
        if (stream === 'stderr') {
          errText += `${line}\n`;
          const match = /request[_\s-]?id\s*[:=]\s*([A-Za-z0-9._:-]+)/i.exec(line);
          if (match) providerRequestId = match[1];
        }
      },
      onExit: (info) => {
        // Q1=B: only an explicit result block is a result. Progress text on
        // stdout is evidence, never a conclusion.
        const parsed = parseDshResult(out);
        const ledger = ledgerDelta(ledgerBefore);
        const hasLedger = Boolean(ledger && ledger.events.length > 0);
        // The ledger reports a total, not an input/output split. Record the
        // total and leave the split null instead of inventing numbers.
        const tokenUsage = hasLedger
          ? { input: null, output: null, total_tokens: ledger.tokens, source: 'dsh-ledger' }
          : null;
        if (parsed.result) {
          ctx.log('system',
            `dsh result block accepted: status=${parsed.result.status} files=${parsed.result.files.length}`);
          ctx.setResult({
            // The block states the outcome; the scheduler still fails a
            // non-zero exit, so the process result cannot be upgraded by a
            // hopeful "success".
            isError: parsed.result.status !== 'success',
            text: parsed.result.summary,
            status: parsed.result.status,
            files: parsed.result.files,
            source: 'dsh-result-marker',
            tokens: null,
            metrics: {
              provider: ctx.config?.dshProvider ?? null,
              model: hasLedger ? ledger.model : null,
              provider_request_id: providerRequestId,
              token_usage: tokenUsage,
              token_usage_json: tokenUsage ? JSON.stringify(tokenUsage) : null,
              cost_usd: hasLedger ? ledger.cost : null,
              latency_ms: Date.now() - startedAt,
              duration_api_ms: null,
              ttft_ms: null,
              usage_source: hasLedger ? 'dsh-ledger' : 'unknown',
              session_id: dshSessionIdFor(task.cwd || ctx.config?.root, startedAt),
              request_summary: truncate(errText),
              response_summary: truncate(parsed.result.summary)
            }
          });
        } else {
          // No result event at all: keep the reason in the task log so the
          // FAILED/no_result verdict is auditable instead of mysterious.
          ctx.log('system',
            `dsh finished without a usable result block: ${parsed.reason}; the scheduler will mark the run no_result`);
          if (out.trim()) ctx.log('system', `dsh stdout tail: ${truncate(out, 400)}`);
        }
        ctx.exit(info);
      }
    });
    // The same identity list is persisted on the Run (E1) so a restarted
    // engine can verify a reused PID before killing it.
    const expectedImages = [resolved.command, resolved.entry, 'cmd', 'node'].filter(Boolean);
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