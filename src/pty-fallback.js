import { createRequire } from 'node:module';
import crossSpawn from 'cross-spawn';
import { buildExecutorEnv, stripAnsi } from './executors/process.js';

// ---------------------------------------------------------------------------
// Phase 2.7 (Q18=B): terminal (PTY) delivery fallback.
//
// Structured delivery is the only primary path: a chat message becomes a task
// whose prompt carries the message, and the CLI is spawned fresh for it. This
// module is the second, deliberately weaker path. It is attempted ONLY after
// the structured delivery has dead-lettered, so a working structured path can
// never be shadowed by a terminal.
//
// Readiness has two sources and they are ranked:
//   1. an explicit hook (`hookState()` -> 'ready' | 'busy' | null), which the
//      owning terminal session may provide from a CLI integration hook;
//   2. the captured terminal screen, ANSI-stripped and trimmed to its tail.
//
// Fail-closed rules, because a blind Enter into the wrong screen is worse than
// not delivering:
//   - an unknown screen state never receives text;
//   - a busy screen never receives text (a CLI that is already working would
//     buffer or swallow the line);
//   - prompt/busy patterns are data, overridable from config, so a CLI upgrade
//     that changes its prompt is a configuration change instead of a code
//     change, and an unrecognised prompt degrades to "not ready" rather than
//     guessing.
//
// Transport: `node-pty` is optional. The repo does not depend on it (no native
// build in this project), so an absent binding falls back to a piped child
// process. The pipe transport is enough for line-oriented CLIs that read
// stdin; a full-screen TUI needs the optional node-pty binding. The transport
// name is recorded on every successful attempt so the weaker path is visible.
// ---------------------------------------------------------------------------

// Prompt markers are matched against the last non-empty screen line only:
// matching the whole tail would treat an old prompt above fresh output as
// "ready".
export const DEFAULT_PROMPT_PATTERNS = [
  /^[❯>›»]\s*$/u, // Claude Code / generic REPL prompt
  /^[❯>›»]\s+.{0,120}$/u, // prompt with pre-filled input
  /for shortcuts/i,
  /bypass permissions/i,
  /^⏵⏵/u,
  /^PS [^>]*>\s*$/i, // PowerShell
  /^(?:[A-Za-z]:\\|[A-Za-z]:\/)[^>]*>\s*$/, // cmd.exe
  /^\$\s*$/, // POSIX shell
  /^#\s*$/ // root shell
];

// Busy markers are matched anywhere in the tail: a spinner or an interrupt
// hint stays on screen while the CLI works, and it must win over a stale
// prompt line above it.
export const DEFAULT_BUSY_PATTERNS = [
  /esc(?:ape)? to interrupt/i,
  /ctrl\+c to (?:cancel|stop)/i,
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u, // braille spinner frames
  /\b(?:thinking|working|running|searching|reading|editing|waiting)\b\s*(?:\.{2,}|…)/i
];

// Keep the tail small: the classifier only needs the current screen, not the
// whole session scrollback.
export const DEFAULT_MAX_SCREEN_CHARS = 8_000;

export function normalizePatterns(patterns, fallback) {
  const list = Array.isArray(patterns) && patterns.length > 0 ? patterns : fallback;
  return list
    .map((pattern) => {
      if (pattern instanceof RegExp) return pattern;
      try {
        return new RegExp(String(pattern), 'i');
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Classify a captured terminal screen.
 *
 * @param {string} text raw screen text (ANSI escapes allowed)
 * @param {{promptPatterns?: (RegExp|string)[], busyPatterns?: (RegExp|string)[]}} [options]
 * @returns {{state: 'ready'|'busy'|'unknown', evidence: string|null}}
 */
export function classifyTerminalScreen(text, options = {}) {
  const clean = stripAnsi(String(text ?? ''))
    .replace(/\r/g, '')
    .replace(/\t/g, '  ');
  if (!clean.trim()) return { state: 'unknown', evidence: 'empty screen' };

  const lines = clean.split('\n').filter((line) => line.trim());
  if (lines.length === 0) return { state: 'unknown', evidence: 'empty screen' };
  const tail = lines.slice(-12).join('\n');
  const lastLine = lines[lines.length - 1].trim();

  const busyPatterns = normalizePatterns(options.busyPatterns, DEFAULT_BUSY_PATTERNS);
  for (const pattern of busyPatterns) {
    const match = tail.match(pattern);
    if (match) return { state: 'busy', evidence: match[0].trim() };
  }

  const promptPatterns = normalizePatterns(options.promptPatterns, DEFAULT_PROMPT_PATTERNS);
  for (const pattern of promptPatterns) {
    const match = lastLine.match(pattern);
    if (match) return { state: 'ready', evidence: match[0].trim() };
  }

  return { state: 'unknown', evidence: lastLine.slice(-120) };
}

// Bounded screen buffer. ANSI is stripped on the way in so consumers never
// have to reason about escape sequences.
export class PtyScreen {
  constructor(maxChars = DEFAULT_MAX_SCREEN_CHARS) {
    this.maxChars = Math.max(200, Number(maxChars) || DEFAULT_MAX_SCREEN_CHARS);
    this.buffer = '';
  }

  push(chunk) {
    const clean = stripAnsi(String(chunk ?? ''));
    if (!clean) return;
    this.buffer += clean;
    if (this.buffer.length > this.maxChars) {
      this.buffer = this.buffer.slice(-this.maxChars);
    }
  }

  text() {
    return this.buffer;
  }

  clear() {
    this.buffer = '';
  }
}

let nodePtyCache;

// Optional native PTY. Kept behind createRequire so a missing binding is a
// normal "pipe transport" outcome, not a load-time failure.
export function loadNodePty() {
  if (nodePtyCache !== undefined) return nodePtyCache;
  try {
    const require = createRequire(import.meta.url);
    nodePtyCache = require('node-pty');
  } catch {
    nodePtyCache = null;
  }
  return nodePtyCache;
}

// Wrap a node-pty terminal in the uniform handle. `onExit` is what makes
// alive() honest: without it a dead CLI would be reused forever and a stale
// prompt could be mistaken for a live one.
export function nodePtyHandle(term) {
  let exited = false;
  let settleExit = () => {};
  const exitedPromise = new Promise((resolve) => { settleExit = resolve; });
  try {
    term.onExit?.(() => {
      exited = true;
      settleExit();
    });
  } catch {
    // A binding without onExit degrades to "assume alive", same as before.
  }
  return {
    name: 'node-pty',
    pid: term.pid,
    write: (text) => term.write(text),
    onData: (callback) => term.onData(callback),
    alive: () => !exited,
    kill: () => { try { term.kill(); } catch { /* already gone */ } },
    error: () => null,
    exited: exitedPromise
  };
}

/**
 * Open a terminal transport for one agent.
 *
 * Returns a small, uniform handle:
 *   { name, pid, write(text), onData(cb), alive(), kill(), error(), exited }
 *
 * `error()` is null until the transport dies; `exited` settles on exit or on a
 * spawn failure, so callers (and tests) can observe a dead transport.
 *
 * A command that cannot start is a normal outcome, not a process-level crash:
 * the child's 'error' event is consumed here. An unhandled 'error' would throw
 * inside the engine and take the whole workbench down, which is exactly the
 * CLI-rename/misconfiguration case this fallback has to survive.
 *
 * @param {{command: string, args?: string[], cwd?: string, env?: object,
 *          cols?: number, rows?: number}} spec
 */
export function openPtyTransport(spec) {
  const {
    command, args = [], cwd, env = {}, cols = 120, rows = 40
  } = spec ?? {};
  if (!command) throw new Error('pty transport requires a command');
  const childEnv = buildExecutorEnv(env);

  const nodePty = loadNodePty();
  if (nodePty) {
    const term = nodePty.spawn(command, args, {
      name: 'xterm-color', cols, rows, cwd, env: childEnv
    });
    return nodePtyHandle(term);
  }

  const child = crossSpawn(command, args, {
    cwd,
    env: childEnv,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let spawnError = null;
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      spawnError = error;
      resolve();
    });
    child.once('exit', () => resolve());
  });
  // A stream error after the CLI exits is expected (EPIPE); without a listener
  // it becomes an uncaught exception.
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  return {
    name: 'pipe',
    pid: child.pid,
    write: (text) => {
      if (spawnError) throw new Error(`terminal command failed: ${spawnError.message}`);
      if (!child.stdin || child.stdin.destroyed) throw new Error('terminal stdin is closed');
      child.stdin.write(text);
    },
    onData: (callback) => {
      child.stdout?.on('data', callback);
      child.stderr?.on('data', callback);
    },
    alive: () => !spawnError && child.exitCode === null && child.signalCode === null,
    kill: () => { try { child.kill(); } catch { /* already gone */ } },
    error: () => spawnError?.message ?? null,
    exited
  };
}

export class PtySession {
  constructor({ agent, transport, hookState = null, maxScreenChars = DEFAULT_MAX_SCREEN_CHARS }) {
    this.agent = agent;
    this.transport = transport;
    this.hookState = typeof hookState === 'function' ? hookState : null;
    this.screen = new PtyScreen(maxScreenChars);
    transport?.onData?.((chunk) => this.screen.push(chunk));
  }

  get transportName() {
    return this.transport?.name ?? 'unknown';
  }

  snapshot() {
    return this.screen.text();
  }

  alive() {
    try {
      return this.transport?.alive ? Boolean(this.transport.alive()) : true;
    } catch {
      return false;
    }
  }

  // Hook first, screen text second. A hook that answers 'ready'/'busy' is
  // authoritative; anything else (null, 'unknown', an exception) falls through
  // to the screen so a broken hook degrades to the classifier, never to a
  // blind write.
  status(options = {}) {
    let hook = null;
    if (this.hookState) {
      try {
        hook = this.hookState();
      } catch {
        hook = null;
      }
    }
    if (hook === 'ready' || hook === 'busy') {
      return { state: hook, source: 'hook', evidence: 'hook' };
    }
    const classified = classifyTerminalScreen(this.snapshot(), options);
    return { ...classified, source: 'screen' };
  }

  write(text) {
    this.transport?.write?.(text);
  }

  close() {
    try {
      this.transport?.kill?.();
    } catch { /* already gone */ }
  }
}

/**
 * Terminal fallback for chat delivery.
 *
 * `attempt()` is synchronous by design: `MessageService.attemptChatDelivery`
 * is called from synchronous paths (message send, task-finished hook, sweep).
 * If the terminal is not ready right now the attempt is refused and reported;
 * the caller then keeps the structured dead-letter, which is the honest state.
 */
export class PtyFallbackService {
  constructor({
    config = {}, log = null, openTransport = openPtyTransport
  } = {}) {
    this.config = config;
    this.log = typeof log === 'function' ? log : () => {};
    this.openTransport = openTransport;
    this.sessions = new Map();
  }

  enabled() {
    return this.config?.ptyFallbackEnabled === true;
  }

  commandFor(agent) {
    const table = this.config?.ptyFallbackCommands;
    if (!table || typeof table !== 'object') return null;
    const entry = table[agent];
    if (!entry) return null;
    if (typeof entry === 'string') {
      return entry.trim() ? { command: entry.trim(), args: [] } : null;
    }
    if (typeof entry === 'object' && typeof entry.command === 'string' && entry.command.trim()) {
      return {
        command: entry.command.trim(),
        args: Array.isArray(entry.args) ? entry.args.map(String) : []
      };
    }
    return null;
  }

  registerSession(agent, session) {
    if (!agent || !session) throw new Error('registerSession requires an agent and a session');
    this.sessions.set(agent, session);
    return session;
  }

  getSession(agent) {
    return this.sessions.get(agent) ?? null;
  }

  // Reuse a live registered session; otherwise start the configured command
  // once. A configured command that fails to start is remembered as
  // unavailable for this attempt only, so a later attempt can retry.
  ensureSession(agent) {
    const existing = this.sessions.get(agent);
    if (existing && existing.alive()) return existing;
    if (existing) this.sessions.delete(agent);
    const spec = this.commandFor(agent);
    if (!spec) return null;
    try {
      const transport = this.openTransport({
        ...spec,
        cwd: this.config?.root,
        env: { TERM: 'xterm-256color' }
      });
      const session = new PtySession({
        agent,
        transport,
        maxScreenChars: this.config?.ptyFallbackMaxScreenChars
      });
      this.sessions.set(agent, session);
      this.log('system', `pty fallback: opened ${transport?.name ?? 'unknown'} terminal for ${agent} (pid ${transport?.pid ?? '?'})`);
      return session;
    } catch (error) {
      this.log('system', `pty fallback: cannot start a terminal for ${agent}: ${error.message}`);
      return null;
    }
  }

  /**
   * One delivery attempt over the terminal.
   *
   * @param {{agent: string, text: string, messageId?: string|null}} input
   * @returns {{status: string, mode: 'pty', reason?: string, transport?: string,
   *            state?: object}}
   */
  attempt({ agent, text }) {
    if (!this.enabled()) return { status: 'disabled', mode: 'pty', reason: 'PTY fallback is disabled' };
    if (!String(text ?? '').trim()) return { status: 'error', mode: 'pty', reason: 'empty delivery text' };

    const session = this.ensureSession(agent);
    if (!session) {
      return {
        status: 'unavailable', mode: 'pty', reason: 'no terminal session and no configured terminal command'
      };
    }
    if (!session.alive()) {
      this.sessions.delete(agent);
      return { status: 'unavailable', mode: 'pty', reason: 'terminal session has exited' };
    }

    const state = session.status({
      promptPatterns: this.config?.ptyFallbackPromptPatterns,
      busyPatterns: this.config?.ptyFallbackBusyPatterns
    });
    if (state.state === 'busy') {
      return { status: 'busy', mode: 'pty', reason: 'terminal is busy', state };
    }
    if (state.state !== 'ready') {
      // Fail closed: an unrecognised prompt is never typed into.
      return { status: 'not_ready', mode: 'pty', reason: 'terminal readiness not recognised', state };
    }

    try {
      session.write(`${String(text).replace(/\r?\n/g, '\r')}\r`);
    } catch (error) {
      return { status: 'error', mode: 'pty', reason: error.message, state };
    }
    return {
      status: 'delivered', mode: 'pty', transport: session.transportName, state
    };
  }

  shutdown() {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

// The text typed into a fallback terminal. It is self-contained because the
// terminal may not share the structured task's prompt context.
export function buildPtyDeliveryText(message, { replyInstruction = true } = {}) {
  const lines = [
    '[agent-workbench] Structured delivery failed; this message is being delivered through the PTY fallback.'
  ];
  if (message?.chat_id) lines.push(`chat_id: ${message.chat_id}`);
  if (message?.id) lines.push(`message_id: ${message.id}`);
  if (message?.seq !== undefined && message?.seq !== null) lines.push(`seq: ${message.seq}`);
  lines.push('');
  lines.push(String(message?.body ?? '').trim());
  if (replyInstruction) {
    lines.push('');
    lines.push('Reply through the agent-workbench MCP tools (send_chat_message, reply_to set to this message).');
  }
  return lines.join('\n');
}