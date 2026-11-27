import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import crossSpawn from 'cross-spawn';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text) {
  return String(text).replace(ANSI, '');
}

// Executors only receive what they need to run. The engine environment holds
// the master/human/Muse tokens, database paths and credential locations; none
// of it may leak into an agent process.
//
// The user-profile variables are deliberately absent: with APPDATA /
// LOCALAPPDATA / USERPROFILE / HOMEDRIVE / HOMEPATH / USERNAME inherited, an
// executor can deterministically rebuild
// %APPDATA%\agent-workbench\credentials\engine.env and read the master token.
// APPDATA and LOCALAPPDATA are actually removed. USERPROFILE/HOMEDRIVE/
// HOMEPATH/USERNAME are re-synthesized by Node for its own child processes
// even when omitted (verified on Windows), so this is defence in depth, not a
// hard boundary. The primary control is that human/Muse are independent
// secrets, so a leaked master no longer yields the Muse dispatch capability.
const BASE_ENV_KEYS_WIN = [
  'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PATH',
  'TEMP', 'TMP',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'USERDOMAIN', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'OS', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'CLAUDE_CONFIG_DIR'
];
const BASE_ENV_KEYS_POSIX = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TERM', 'TZ', 'CLAUDE_CONFIG_DIR'
];

// Never inherited from the engine, and removed even if a caller passes one by
// mistake. Per-task MCP credentials are injected deliberately by executors.
const BLOCKED_ENV_KEYS = new Set([
  'MCP_BEARER_TOKEN', 'MCP_HUMAN_TOKEN', 'MCP_MUSE_TOKEN',
  'MCP_DATA_DIR', 'MCP_DB_PATH', 'MCP_LOG_DIR',
  'WORKBENCH_ENV_FILE', 'WORKBENCH_CLAUDE_ENV_JSON'
]);

// Set by the engine to a dedicated temp directory outside the executor
// workspace. Inherited TEMP/TMP normally point inside %LOCALAPPDATA%\Temp,
// which reveals the profile path even when LOCALAPPDATA itself is removed from
// the allow-list. Keeping the redirect outside the workspace also satisfies
// the Windows ACL sandbox precondition (temp root must be outside the
// workspace root); a nested path makes every dsh command fail closed.
let executorTempDir = null;

export function setExecutorTempDir(dir) {
  executorTempDir = dir ? String(dir) : null;
}

// Append a directory to a PATH-style value once (case-insensitive
// dedup, so repeated restarts never stack the same entry).
export function appendPathOnce(pathValue, dir) {
  const parts = String(pathValue || '').split(';').filter(Boolean);
  if (!parts.some((part) => part.toLowerCase() === String(dir).toLowerCase())) parts.push(dir);
  return parts.join(';');
}

export function buildExecutorEnv(extra = {}) {
  const keys = process.platform === 'win32' ? BASE_ENV_KEYS_WIN : BASE_ENV_KEYS_POSIX;
  const env = {};
  for (const key of keys) {
    if (process.platform === 'win32' && executorTempDir && (key === 'TEMP' || key === 'TMP')) {
      env[key] = executorTempDir;
      continue;
    }
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) continue;
    if (BLOCKED_ENV_KEYS.has(key)) continue;
    env[key] = String(value);
  }
  return env;
}

export function spawnProcess({ command, prefixArgs = [], args, cwd, env, onLine, onExit }) {
  let exited = false;
  let outBuf = '';
  let errBuf = '';

  const emitLines = (stream, chunk) => {
    const clean = stripAnsi(chunk);
    const prev = stream === 'stderr' ? errBuf : outBuf;
    const parts = (prev + clean).split(/\r?\n/);
    const rest = parts.pop() ?? '';
    if (stream === 'stderr') errBuf = rest; else outBuf = rest;
    for (const line of parts) onLine(stream, line);
  };

  // Explicit allow-list, never a copy of process.env. The old behaviour let
  // executors read the master bearer token and impersonate user/Muse.
  const childEnv = buildExecutorEnv(env);

  const child = crossSpawn(command, [...prefixArgs, ...args], {
    cwd,
    windowsHide: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (d) => emitLines('stdout', d));
  child.stderr.on('data', (d) => emitLines('stderr', d));

  const finish = (info) => {
    if (exited) return;
    exited = true;
    if (outBuf) onLine('stdout', outBuf);
    if (errBuf) onLine('stderr', errBuf);
    outBuf = '';
    errBuf = '';
    onExit(info);
  };

  child.on('exit', (code, signal) => finish({ code, signal, pid: child.pid }));
  child.on('error', (error) => finish({ code: null, signal: null, pid: child.pid, error }));

  return child;
}

// ---------------------------------------------------------------------------
// R4: a kill is not a request, it is an operation with an outcome.
//
// The old killTree() fired taskkill and ignored its exit code, so a denied or
// failed kill looked identical to a successful one: the task was marked
// CANCELLED while the child kept running (and burning tokens). The helpers
// below report what happened, verify the PID still belongs to a process from
// the launch chain before killing it (PID reuse safety), and retry once.
// ---------------------------------------------------------------------------

function runFile(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error
      });
    });
  });
}

// Compare only the executable stem: tasklist prints "node.exe", while the
// resolved command may be a full path or a cross-spawn .cmd shim.
export function normalizeImageName(value) {
  const base = String(value ?? '').split(/[\\/]/).pop() || '';
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, '').toLowerCase();
}

async function liveProcessImage(pid) {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return { exists: error.code === 'EPERM', image: null };
    }
    let image = null;
    try { image = normalizeImageName(readFileSync(`/proc/${pid}/comm`, 'utf8').trim()); } catch { /* /proc may be absent */ }
    return { exists: true, image };
  }
  const result = await runFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  const line = result.stdout.split(/\r?\n/).find((row) => row.trim().startsWith('"'));
  if (!line) return { exists: false, image: null };
  const columns = line.match(/"([^"]*)"/g)?.map((cell) => cell.slice(1, -1)) ?? [];
  return { exists: true, image: columns[0] ? normalizeImageName(columns[0]) : null };
}

async function killOnce(pid) {
  if (process.platform === 'win32') {
    const result = await runFile('taskkill', ['/PID', String(pid), '/T', '/F']);
    if (result.code === 0) return { ok: true, method: 'taskkill' };
    const output = `${result.stdout} ${result.stderr}`;
    // 128 / "not found" means the process already exited: the desired state.
    if (result.code === 128 || /not found|no running instance|没有运行/i.test(output)) {
      return { ok: true, method: 'already-exited' };
    }
    return {
      ok: false,
      reason: `taskkill exit ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
    };
  }
  let lastError = null;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
      return { ok: true, method: 'sigkill' };
    } catch (error) {
      if (error.code === 'ESRCH') return { ok: true, method: 'already-exited' };
      lastError = error;
    }
  }
  return { ok: false, reason: lastError ? `${lastError.code}: ${lastError.message}` : 'kill failed' };
}

/**
 * Terminate a process tree and report whether it is confirmed gone.
 * Never rejects: callers turn the result into task state.
 *
 * @param {number|null} pid
 * @param {{expectedImages?: string[], isAlive?: (() => boolean)|null}} options
 * @returns {Promise<{ok: boolean, method?: string, reason?: string, attempts?: number}>}
 */
export async function terminateTree(pid, { expectedImages = [], isAlive = null } = {}) {
  if (!pid) return { ok: true, method: 'no-pid' };
  // The child object knows whether Node has seen it exit. After exit the PID
  // may already belong to another process, so never taskkill it.
  if (typeof isAlive === 'function' && !isAlive()) return { ok: true, method: 'already-exited' };
  try {
    const live = await liveProcessImage(pid);
    if (!live.exists) return { ok: true, method: 'already-exited' };

    const expected = new Set(expectedImages.map(normalizeImageName).filter(Boolean));
    if (expected.size > 0 && live.image && !expected.has(live.image)) {
      return {
        ok: false,
        reason: `pid ${pid} identity mismatch: expected ${[...expected].join('|')}, found ${live.image}`
      };
    }

    const first = await killOnce(pid);
    if (first.ok) return { ...first, attempts: 1 };
    // R4 secondary force kill: the first taskkill can race a still-starting
    // process tree. One more attempt before we declare the stop unverified.
    const second = await killOnce(pid);
    if (second.ok) return { ...second, attempts: 2 };
    return { ok: false, reason: second.reason || first.reason, attempts: 2 };
  } catch (error) {
    return { ok: false, reason: `kill error: ${error.message}` };
  }
}

// Backward-compatible fire-and-forget wrapper. Existing callers (startup
// reconciliation, shutdown) pass the optional callback and ignore the promise.
export function killTree(pid, done) {
  const promise = terminateTree(pid);
  if (typeof done === 'function') promise.then(done);
  return promise;
}