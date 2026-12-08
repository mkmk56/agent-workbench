import { resolve, join, dirname } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  deriveAgentTokens, deriveHumanToken, deriveMuseToken
} from './auth.js';
import { credentialDir, loadEngineEnv } from './credentials.js';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

// Credentials live outside the repository. The legacy repo-root workbench.env
// is still read once (with a warning) so an existing installation can start
// and run scripts/install-credentials.mjs; after migration the executor cwd
// and environment no longer expose any token file.
const envLoad = loadEngineEnv({ legacyPaths: [resolve(root, 'workbench.env')] });

function readSettingsEnv(path) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  return doc && typeof doc.env === 'object' && doc.env ? doc.env : {};
}

// Claude's gateway settings normally live in ~/.claude/settings.json. In a
// container that file may be mounted (default path or WORKBENCH_CLAUDE_SETTINGS)
// or the same env block may be supplied inline as WORKBENCH_CLAUDE_ENV_JSON.
// The inline form wins when both are present.
function loadClaudeEnv() {
  const env = {};
  const explicitPath = process.env.WORKBENCH_CLAUDE_SETTINGS;
  const settingsPath = explicitPath || join(homedir(), '.claude', 'settings.json');
  try {
    Object.assign(env, readSettingsEnv(settingsPath));
  } catch (error) {
    if (explicitPath) {
      // Do not include the parser message: JSON.parse echoes part of the input,
      // which may contain an API token.
      throw new Error(`cannot load WORKBENCH_CLAUDE_SETTINGS (${settingsPath}): ${error.code || 'unreadable or invalid JSON'}`);
    }
    // The default per-user settings file is optional.
  }

  const inline = process.env.WORKBENCH_CLAUDE_ENV_JSON;
  if (inline !== undefined && inline !== '') {
    let parsed;
    try {
      parsed = JSON.parse(inline);
    } catch {
      // Same reason as above: never echo the parser message or the raw value.
      throw new Error('WORKBENCH_CLAUDE_ENV_JSON is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('WORKBENCH_CLAUDE_ENV_JSON must be a JSON object');
    }
    for (const [key, value] of Object.entries(parsed)) env[key] = String(value);
  }

  // The raw JSON may contain an API token. Remove it before executors inherit
  // process.env; the parsed values still reach claude through config.claudeEnv.
  delete process.env.WORKBENCH_CLAUDE_ENV_JSON;
  return env;
}

// Phase 2.6 (Q14=B): dsh selects its model through the headless profile's
// `agent-default-model` entry. Reading that value here is only a fallback for
// an installation that has not set WORKBENCH_DSH_MODEL: the executor still
// passes the resolved provider/model explicitly as a per-task --patch overlay,
// so the Run never depends on the profile changing between launches.
function loadDshProfileDefaults() {
  const home = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
  const profile = process.env.WORKBENCH_DSH_PROFILE || 'headless';
  const path = join(home, 'profiles', profile, 'cordis.patch.yml');
  try {
    if (!existsSync(path)) return {};
    let inBlock = false;
    let provider = null;
    let model = null;
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      if (/^\s*-\s*id:\s*agent-default-model\s*$/.test(line)) {
        inBlock = true;
        continue;
      }
      if (inBlock && /^\s*-\s*id:/.test(line)) break;
      if (!inBlock) continue;
      const providerMatch = /^\s*provider:\s*(.+?)\s*$/.exec(line);
      const modelMatch = /^\s*model:\s*(.+?)\s*$/.exec(line);
      const clean = (value) => value.replace(/^['"]|['"]$/g, '').trim() || null;
      if (providerMatch) provider = clean(providerMatch[1]);
      if (modelMatch) model = clean(modelMatch[1]);
    }
    return { provider, model };
  } catch {
    return {};
  }
}

// On Windows the npm global prefix itself contains node_modules. On POSIX the
// prefix is the parent of bin/ and packages live under <prefix>/lib/node_modules.
const defaultNpmGlobal = process.platform === 'win32' ? 'D:\\workbuddy-tools\\node\\global' : null;
const npmGlobal = process.env.WORKBENCH_NPM_GLOBAL || defaultNpmGlobal;
// npm prefix implied by the Node.js executable running this server. npm global
// installs land here by default; unlike WORKBENCH_NPM_GLOBAL it follows a Node
// or npm prefix change automatically, so a moved install is still found.
const nodePrefix = dirname(process.execPath);

const CLAUDE_PACKAGE_SEGMENTS = ['@anthropic-ai', 'claude-code', 'bin', 'claude.exe'];
const DSH_PACKAGE_SEGMENTS = ['@deepseek-ai', 'dsh', 'lib', 'bin.js'];

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(n);
}

function boolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'on', 'yes', 'enabled'].includes(String(raw).trim().toLowerCase());
}

// JSON-valued environment entry. The parse error deliberately omits the raw
// value: config values can embed credentials and the message reaches logs.
function jsonEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
}

const port = intEnv('MCP_PORT', 8080);
const dataDir = resolve(root, process.env.MCP_DATA_DIR || 'data');
const executorWorkspace = resolve(root, process.env.WORKBENCH_WORKSPACE_DIR || 'workspace');
// Executors inherit TEMP/TMP but must not inherit a path that points into the
// user profile (%LOCALAPPDATA%\Temp). Redirect them to a dedicated directory
// beside the workspace, never inside it: the Windows ACL sandbox rejects a temp
// root below its workspace root (such children would inherit the workspace's
// standing write capability), and that check runs before any command is
// spawned. The sibling default keeps the redirect off the user profile while
// remaining a normal writable directory.
const executorTempDir = process.env.WORKBENCH_EXECUTOR_TMP_DIR
  ? resolve(process.env.WORKBENCH_EXECUTOR_TMP_DIR)
  : resolve(root, '.tmp-sandbox');
// Local default stays loopback-only. Containers set MCP_BIND=0.0.0.0 so the
// platform's reverse proxy can reach the engine.
const bind = process.env.MCP_BIND || '127.0.0.1';
// The engine and executors share a process namespace, so the internal MCP URL
// can always use loopback even when the listener is wildcard-bound.
const internalHost = ['0.0.0.0', '::', '[::]'].includes(bind) ? '127.0.0.1' : bind;

// Phase 2.6 (Q14=B). The engine resolves one model per member and passes it to
// the CLI explicitly (Claude: --model; dsh: per-task patch overlay). The source
// is recorded on the task/Run so "which model ran" is auditable.
const claudeEnv = loadClaudeEnv();
const claudeModel = process.env.WORKBENCH_CLAUDE_MODEL || null;
const dshProfileDefaults = loadDshProfileDefaults();
// E-1 (cross-review of 2.6): provider must describe what the operator actually
// configured. A `'deepseek'` fallback would make the dsh executor write a
// provider it was never told about, silently routing a model-only override to
// the wrong backend. Absent means "unknown": no patch is written and the dsh
// profile default applies (the executor logs that explicitly).
const dshModelOverride = String(process.env.WORKBENCH_DSH_MODEL ?? '').trim() || null;
const dshProviderOverride = String(process.env.WORKBENCH_DSH_PROVIDER ?? '').trim() || null;
const dshModel = dshModelOverride || dshProfileDefaults.model || null;
const dshProvider = dshProviderOverride || dshProfileDefaults.provider || null;
const agyModelOverride = String(process.env.WORKBENCH_AGY_MODEL ?? '').trim() || null;

export const config = {
  root,
  port,
  bind,
  token: process.env.MCP_BEARER_TOKEN || '',
  // Token principals. Human and Muse are independent random secrets stored in
  // engine.env. Deriving them from the master is a rollback-only mode that
  // must be opted into explicitly; otherwise reading the master token would
  // also yield the Muse dispatch capability.
  humanToken: process.env.MCP_HUMAN_TOKEN || '',
  museToken: process.env.MCP_MUSE_TOKEN || '',
  allowDerivedPrincipalTokens: process.env.WORKBENCH_DERIVE_PRINCIPAL_TOKENS === '1',
  legacyMasterEnabled: process.env.WORKBENCH_LEGACY_MASTER !== '0',
  legacyMasterAllowMuse: process.env.WORKBENCH_LEGACY_MASTER_ALLOW_MUSE === '1',
  // Static per-agent tokens are disabled by default. They are unexpiring and
  // derivable from the master, so an installation must opt in explicitly
  // (WORKBENCH_LEGACY_AGENT_TOKENS=1) for one compatibility version.
  legacyAgentTokensEnabled: process.env.WORKBENCH_LEGACY_AGENT_TOKENS === '1',
  // The human token is read-only/collaboration by default: it may post as
  // user but cannot dispatch, start tasks or approve. Raise this to let the
  // GUI use the human token for task_start during the transition.
  humanCanOperate: boolEnv('WORKBENCH_HUMAN_OPERATE', false),
  // Muse must keep a heartbeat lease. list_chats/chat_status/muse_heartbeat
  // refresh it; a send without a fresh lease is rejected.
  museRequireHeartbeat: boolEnv('MUSE_REQUIRE_HEARTBEAT', true),
  museLeaseTtlMs: intEnv('MUSE_LEASE_TTL_MS', 5 * 60 * 1000),
  // Per-task executor tokens expire with the task (plus a safety margin).
  agentTokenTtlMs: intEnv('AGENT_TOKEN_TTL_MS', 2 * 60 * 60 * 1000),
  // Executors run here, not in the repository root. The workspace contains no
  // secrets; master may still pass an explicit cwd to task_start.
  executorWorkspace,
  executorTempDir,
  credentialDir: credentialDir(),
  taskConfigDir: resolve(credentialDir(), 'task-configs'),
  envFile: envLoad.path,
  legacyEnvFile: envLoad.legacy,
  // Always present, whether or not the legacy file was loaded. Lets startup
  // warn about a leftover repository copy after the one-time migration.
  legacyEnvPath: resolve(root, 'workbench.env'),
  dataDir,
  dbPath: resolve(root, process.env.MCP_DB_PATH || join(process.env.MCP_DATA_DIR || 'data', 'workbench.db')),
  logDir: resolve(root, process.env.MCP_LOG_DIR || 'logs'),
  // Phase P.1 (ADR-0001): peer multi-agent mode. Default ON so human operators
  // can directly address/trigger any peer member and Muse is an equal member
  // without exclusive orchestrator dispatch privilege. Set WORKBENCH_PEER_MODE=0
  // only for deliberate rollback.
  // Phase P.4: optional Cloudflare Access email allow-list for zero-token
  // `/mobile` access. Empty by default (fail-closed): only requests arriving
  // over loopback from cloudflared with both `Cf-Access-Jwt-Assertion` and a
  // matching `Cf-Access-Authenticated-User-Email` are accepted.
  cfAccessAllowedEmails: String(process.env.WORKBENCH_CF_ACCESS_ALLOWED_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  peerMode: boolEnv('WORKBENCH_PEER_MODE', true),
  maxParallel: intEnv('MAX_PARALLEL_TASKS', 4),
  dshParallel: intEnv('WORKBENCH_DSH_MAX_PARALLEL_TASKS', 2),
  agyParallel: intEnv('WORKBENCH_AGY_MAX_PARALLEL_TASKS', 1),
  // Phase 2.3 (Q12 B): bound the waiting queue (0 = unlimited) and fail a
  // task that never gets a concurrency slot within this window. Concurrency
  // saturation alone is not an error: those tasks stay PENDING with a
  // reported position/reason until a slot opens or the timeout settles them.
  maxQueueTasks: intEnv('MAX_QUEUED_TASKS', 100),
  queueTimeoutMs: intEnv('QUEUE_TIMEOUT_MS', 10 * 60 * 1000),
  taskTimeoutMs: intEnv('TASK_TIMEOUT_MS', 30 * 60 * 1000),
  staleAfterMs: intEnv('STALE_AFTER_MS', 10 * 60 * 1000),
  heartbeatMs: intEnv('HEARTBEAT_MS', 15 * 1000),
  // Phase 4.1 (Q5-C): how long per-task log archives are kept before the
  // startup sweep removes them. Only the archive is pruned; SQLite is never
  // VACUUMed while the engine is live (that stays an offline maintenance step).
  logRetentionDays: intEnv('WORKBENCH_LOG_RETENTION_DAYS', 90),
  // Phase 1.4: a Run claims a lease on launch and refreshes it on every
  // heartbeat. Recovery treats a non-terminal Run owned by another engine
  // instance as INTERRUPTED; it is never re-executed. `lease_expires_at` is
  // recorded for a future multi-engine/expiry check but is not yet used to
  // decide ownership (this engine's owner comparison is sufficient).
  runLeaseMs: intEnv('RUN_LEASE_MS', 30_000),
  // Phase 3.1 (Q4=C, full version): each task runs in its own detached-HEAD
  // git worktree under worktreeRoot, based on worktreeBase. Phase 1.6 shipped
  // this default OFF (B1, 2026-11-27) because finish() deleted the worktree
  // before any result was recovered. 3.1 lands harvest/merge first: a
  // successful task's changes are applied to the main workspace before the
  // worktree is cleaned, and a failed harvest is a visible task failure. The
  // default is now ON; set WORKBENCH_TASK_WORKTREES=0 to opt back into the
  // legacy shared workspace. A worktree is still a clean HEAD checkout, so the
  // main tree's uncommitted changes and gitignored directories (node_modules)
  // are not visible inside it.
  taskWorktrees: boolEnv('WORKBENCH_TASK_WORKTREES', true),
  // Phase 3.5 (Q16=B): each Run gets its own 127.0.0.1 MCP bridge with a
  // short-lived bearer token. On by default; RUN_BRIDGE=0 disables it (the
  // pre-3.5 tool face is unchanged either way).
  runBridgeEnabled: boolEnv('RUN_BRIDGE', true),
  worktreeBase: resolve(process.env.WORKBENCH_WORKTREE_BASE || root),
  worktreeRoot: resolve(process.env.WORKBENCH_WORKTREE_DIR || join(dataDir, 'worktrees')),
  worktreeBaseRef: process.env.WORKBENCH_WORKTREE_BASE_REF || 'HEAD',
  claudeBin: process.env.WORKBENCH_CLAUDE_BIN || 'claude',
  dshBin: process.env.WORKBENCH_DSH_BIN || 'dsh',
  agyBin: process.env.WORKBENCH_AGY_BIN || 'agy',
  nodeBin: process.execPath,
  claudeEnv,
  // Phase 2.6 per-agent model. `agentModels` is the canonical shape; the flat
  // fields are kept for compatibility and are what resolveAgentModel falls
  // back to when a caller supplies an older config object.
  claudeModel,
  agyModel: agyModelOverride,
  agentModels: {
    claude: {
      provider: claudeEnv.ANTHROPIC_BASE_URL ? 'gateway' : 'anthropic',
      model: claudeModel || claudeEnv.ANTHROPIC_MODEL || null,
      source: claudeModel ? 'engine-config'
        : (claudeEnv.ANTHROPIC_MODEL ? 'claude-settings' : 'cli-default')
    },
    dsh: {
      provider: dshProvider,
      model: dshModel,
      // E-5: decide the source from the normalized override, not the raw env
      // string, so a blank WORKBENCH_DSH_MODEL cannot claim engine-config.
      source: dshModelOverride ? 'engine-config'
        : (dshProfileDefaults.model ? 'dsh-profile' : 'cli-default')
    },
    agy: {
      provider: 'google-antigravity',
      model: agyModelOverride,
      source: agyModelOverride ? 'engine-config' : 'cli-default'
    }
  },
  mcpUrl: `http://${internalHost}:${port}/mcp`,
  claudeMcpConfigPath: resolve(dataDir, 'claude-mcp.json'),
  dshMcpConfigPath: resolve(dataDir, 'dsh-mcp.json'),
  agentMessageLimit: intEnv('AGENT_MESSAGE_LIMIT', 10),
  agentSummaryMaxTokens: intEnv('AGENT_SUMMARY_MAX_TOKENS', 500),
  agentAutoDeliver: process.env.AGENT_AUTO_DELIVER !== '0',
  // Chat-based approval gate for merge / delete / dependency operations.
  // Off by default: the workbench keeps its fully automatic behaviour.
  agentApprovalGate: boolEnv('AGENT_APPROVAL_GATE', false),
  approvalTimeoutMs: intEnv('APPROVAL_TIMEOUT_MS', 10 * 60 * 1000),
  // ---------------------------------------------------------------------
  // Group-chat upgrade
  // ---------------------------------------------------------------------
  chatFilesDir: resolve(dataDir, 'chat-files'),
  chatContextTokenBudget: intEnv('CHAT_CONTEXT_TOKEN_BUDGET', 6000),
  chatContextMessageLimit: intEnv('CHAT_CONTEXT_MESSAGE_LIMIT', 30),
  // Hard ceiling on executor messages inside one epoch. A real user message
  // starts a new epoch and resets this budget.
  chatEpochAgentBudget: intEnv('CHAT_EPOCH_AGENT_BUDGET', 20),
  // Must stay above AGENT_MESSAGE_LIMIT (10); otherwise the causal-depth gate
// would fire before the per-sub-task exchange cap it is meant to complement.
  chatMaxDepth: intEnv('CHAT_MAX_CAUSAL_DEPTH', 16),
  chatBodyMaxChars: intEnv('CHAT_BODY_MAX_CHARS', 100_000),
  chatMaxFileBytes: intEnv('CHAT_MAX_FILE_BYTES', 20 * 1024 * 1024),
  // REA Phase 2 protocol limits.
  recallWindowMs: intEnv('RECALL_WINDOW_MS', 2 * 60 * 1000),
  chatMessagesPerHour: intEnv('CHAT_MESSAGES_PER_HOUR', 100),
  chatMaxMembers: intEnv('CHAT_MAX_MEMBERS', 50),
  ownerMaxAgents: intEnv('OWNER_MAX_AGENTS', 10),
  pairingTtlMs: intEnv('PAIRING_CODE_TTL_MS', 24 * 60 * 60 * 1000),
  pairingMaxAgents: intEnv('PAIRING_CODE_MAX_AGENTS', 10),
  // The MCP JSON body limit is 8 MB. Keep one base64 chunk at 1 MB by default
  // (about 1.4 MB of JSON) so multi-chunk uploads never hit that ceiling.
  chatUploadChunkBytes: Math.min(intEnv('CHAT_UPLOAD_CHUNK_BYTES', 1024 * 1024), 1024 * 1024),
  chatReadMaxBytes: intEnv('CHAT_READ_MAX_BYTES', 200_000),
  // A terminal agent status is shown for this long and then collapses to idle.
  chatTerminalStatusTtlMs: intEnv('CHAT_TERMINAL_STATUS_TTL_MS', 60_000),
  // P1-2 delivery retry. Transient failures back off exponentially; permanent
  // failures go straight to dead-letter. The sweep is the restart/backstop
  // replay path (P1-1).
  deliverySweepMs: intEnv('DELIVERY_SWEEP_MS', 30_000),
  deliveryMaxAttempts: intEnv('DELIVERY_MAX_ATTEMPTS', 3),
  deliveryRetryBaseMs: intEnv('DELIVERY_RETRY_BASE_MS', 2_000),
  deliveryRetryMaxMs: intEnv('DELIVERY_RETRY_MAX_MS', 60_000),
  // A queued delivery older than this is assumed to have lost its
  // task-finished hook and is replay-checked by the sweep.
  deliveryStaleQueuedMs: intEnv('DELIVERY_STALE_QUEUED_MS', 120_000),
  // Phase 2.7 (Q18=B): terminal (PTY) delivery fallback. Off by default and
  // only consulted after a structured delivery dead-letters. Commands are a
  // JSON object, agent -> {"command": "...", "args": ["..."]} (a plain string
  // is also accepted as a command with no args). Without a command no session
  // is started and the fallback reports itself unavailable.
  ptyFallbackEnabled: boolEnv('PTY_FALLBACK_ENABLED', false),
  ptyFallbackCommands: jsonEnv('PTY_FALLBACK_COMMANDS', {}),
  ptyFallbackMaxScreenChars: intEnv('PTY_FALLBACK_SCREEN_CHARS', 8_000),
  // Optional regex-source arrays. Overriding these is the supported response
  // to a CLI prompt change: an unrecognised prompt is "not ready" (fail
  // closed), never a blind write.
  ptyFallbackPromptPatterns: jsonEnv('PTY_FALLBACK_PROMPT_PATTERNS', null),
  ptyFallbackBusyPatterns: jsonEnv('PTY_FALLBACK_BUSY_PATTERNS', null),
  // ---------------------------------------------------------------------
  // REA Phase 3: listener / check-in / wake
  // ---------------------------------------------------------------------
  wakeEnabled: process.env.WAKE_ENABLED !== '0',
  wakeMinIntervalMs: intEnv('WAKE_MIN_INTERVAL_MS', 10 * 60 * 1000),
  wakeDailyPerAgentChat: intEnv('WAKE_DAILY_PER_AGENT_CHAT', 30),
  wakeDailyPerChat: intEnv('WAKE_DAILY_PER_CHAT', 100),
  wakeMaxConsecutiveFailures: intEnv('WAKE_MAX_CONSECUTIVE_FAILURES', 3),
  wakeRetryCount: intEnv('WAKE_RETRY_COUNT', 1),
  wakeNoOutputMs: intEnv('WAKE_NO_OUTPUT_MS', 15 * 60 * 1000),
  wakeHardCapMs: intEnv('WAKE_HARD_CAP_MS', 60 * 60 * 1000),
  wakeEventRetentionMs: intEnv('WAKE_EVENT_RETENTION_MS', 7 * 24 * 60 * 60 * 1000),
  wakeMaxBacklog: intEnv('WAKE_MAX_BACKLOG', 1000),
  wakeSseHeartbeatMs: intEnv('WAKE_SSE_HEARTBEAT_MS', 25 * 1000),
  wakeMentionUnreadMs: intEnv('WAKE_MENTION_UNREAD_MS', 10 * 60 * 1000),
  wakeSweepMs: intEnv('WAKE_SWEEP_MS', 60 * 1000),
  checkinDefaultMinutes: intEnv('CHECKIN_DEFAULT_MINUTES', 10),
  // Phase 2.6: the dsh provider/model are engine configuration. When unset,
  // the headless profile's agent-default-model is used as the fallback so an
  // existing installation still gets an explicit, recorded per-Run value.
  dshProvider,
  dshModel,
  executorVision: {
    claude: boolEnv('WORKBENCH_CLAUDE_VISION', true),
    dsh: boolEnv('WORKBENCH_DSH_VISION', false),
    agy: boolEnv('WORKBENCH_AGY_VISION', true)
  }
};

// ---------------------------------------------------------------------------
// Executor command resolution
//
// Never snapshot the filesystem at module load: npm upgrades rename or remove
// the executables, and a cached absolute path turns every later task into
// ENOENT until the engine is restarted. Resolve on every task launch instead,
// in priority order, and return the skipped candidates so callers can log why
// a path was not used.
// ---------------------------------------------------------------------------

function lookupInPath(name) {
  const candidatesFromPath = [];
  const dirs = String(process.env.PATH || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter(Boolean);
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  if (/[\\/]/.test(name)) {
    const candidate = resolve(name);
    return existsSync(candidate) ? candidate : null;
  }

  for (const dir of dirs) {
    for (const ext of exts) {
      const suffixes = ext === ext.toLowerCase() ? [ext] : [ext.toLowerCase(), ext.toUpperCase()];
      for (const suffix of suffixes) candidatesFromPath.push(join(dir, `${name}${suffix}`));
    }
  }
  for (const candidate of candidatesFromPath) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function samePath(a, b) {
  const norm = (p) => {
    const resolved = resolve(p).replace(/[\\/]+$/, '');
    // Windows paths are case-insensitive; POSIX paths are not.
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

// Return directories that directly contain node_modules.
// Windows: <npm prefix>/node_modules. POSIX: <npm prefix>/lib/node_modules.
// WORKBENCH_NPM_GLOBAL is an npm prefix; on POSIX both <prefix>/node_modules and
// <prefix>/lib/node_modules are probed so a custom layout still resolves.
function npmNodeModulesDirs() {
  const dirs = [];
  const add = (dir, source) => {
    if (!dirs.some((entry) => samePath(entry.dir, dir))) dirs.push({ dir, source });
  };
  if (npmGlobal) {
    add(join(npmGlobal, 'node_modules'), `npm-prefix ${npmGlobal}`);
    if (process.platform !== 'win32') {
      add(join(npmGlobal, 'lib', 'node_modules'), `npm-prefix ${npmGlobal}`);
    }
  }
  if (process.platform === 'win32') {
    add(join(nodePrefix, 'node_modules'), `npm-prefix ${nodePrefix}`);
  } else {
    const prefix = resolve(nodePrefix, '..');
    add(join(prefix, 'lib', 'node_modules'), `npm-prefix ${prefix}`);
  }
  return dirs;
}

export function claudeCommandCandidates() {
  const candidates = [];
  if (process.env.WORKBENCH_CLAUDE_ENTRY) {
    candidates.push({ path: process.env.WORKBENCH_CLAUDE_ENTRY, source: 'WORKBENCH_CLAUDE_ENTRY' });
  }
  if (process.env.WORKBENCH_CLAUDE_BIN) {
    candidates.push({ path: process.env.WORKBENCH_CLAUDE_BIN, source: 'WORKBENCH_CLAUDE_BIN', lookup: true });
  }
  for (const entry of npmNodeModulesDirs()) {
    candidates.push({ path: join(entry.dir, ...CLAUDE_PACKAGE_SEGMENTS), source: entry.source });
  }
  candidates.push({ path: 'claude', source: 'PATH', lookup: true });
  return candidates;
}

export function dshCommandCandidates() {
  const candidates = [];
  if (process.env.WORKBENCH_DSH_ENTRY) {
    candidates.push({ path: process.env.WORKBENCH_DSH_ENTRY, source: 'WORKBENCH_DSH_ENTRY', viaNode: true });
  }
  if (process.env.WORKBENCH_DSH_BIN) {
    candidates.push({ path: process.env.WORKBENCH_DSH_BIN, source: 'WORKBENCH_DSH_BIN', lookup: true });
  }
  for (const entry of npmNodeModulesDirs()) {
    candidates.push({ path: join(entry.dir, ...DSH_PACKAGE_SEGMENTS), source: entry.source, viaNode: true });
  }
  candidates.push({ path: 'dsh', source: 'PATH', lookup: true });
  return candidates;
}

function resolveExecutable(label, candidates) {
  const skipped = [];
  for (const candidate of candidates) {
    const hit = candidate.lookup
      ? lookupInPath(candidate.path)
      : (existsSync(candidate.path) ? resolve(candidate.path) : null);
    if (hit) {
      return {
        label,
        found: true,
        command: candidate.viaNode ? process.execPath : hit,
        prefixArgs: candidate.viaNode ? [hit] : [],
        entry: hit,
        source: candidate.source,
        skipped
      };
    }
    skipped.push(candidate.path);
  }
  return { label, found: false, command: null, prefixArgs: [], entry: null, source: null, skipped };
}

export function agyCommandCandidates() {
  const candidates = [];
  if (process.env.WORKBENCH_AGY_ENTRY) {
    candidates.push({ path: process.env.WORKBENCH_AGY_ENTRY, source: 'WORKBENCH_AGY_ENTRY' });
  }
  if (process.env.WORKBENCH_AGY_BIN) {
    candidates.push({ path: process.env.WORKBENCH_AGY_BIN, source: 'WORKBENCH_AGY_BIN', lookup: true });
  }
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push({
        path: join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
        source: 'LOCALAPPDATA'
      });
    }
    candidates.push({
      path: join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      source: 'USERPROFILE'
    });
  }
  candidates.push({ path: 'agy', source: 'PATH', lookup: true });
  return candidates;
}

export function resolveClaudeCommand() {
  return resolveExecutable('claude', claudeCommandCandidates());
}

export function resolveDshCommand() {
  return resolveExecutable('dsh', dshCommandCandidates());
}

export function resolveAgyCommand() {
  return resolveExecutable('agy', agyCommandCandidates());
}

// One-line, token-free summary safe to append to a task log.
export function describeResolution(resolved) {
  if (!resolved.found) {
    return `${resolved.label} not found; tried: ${resolved.skipped.join(' | ')}`;
  }
  const command = resolved.prefixArgs.length
    ? `${resolved.command} ${resolved.prefixArgs.join(' ')}`
    : resolved.command;
  const skipped = resolved.skipped.length
    ? `; skipped missing: ${resolved.skipped.join(' | ')}`
    : '';
  return `${resolved.label} command=${command} source=${resolved.source}${skipped}`;
}

if (!config.token || config.token.length < 32) {
  console.error(
    'MCP_BEARER_TOKEN is required and must be at least 32 characters long. '
    + `Set it in the engine credential file (${envLoad.path || join(credentialDir(), 'engine.env')}) `
    + 'or in the process environment.'
  );
  process.exit(1);
}

// Deterministic per-executor tokens. No plaintext agent token is persisted;
// the static form is a one-version compatibility path. New tasks receive
// signed, short-lived per-task tokens instead (see auth.issueAgentToken).
config.agentTokens = deriveAgentTokens(config.token);
if (config.allowDerivedPrincipalTokens) {
  // Explicit rollback mode. The derived values are still deterministic, so
  // anyone holding the master can reproduce them; never enable this in normal
  // operation.
  config.humanToken = config.humanToken || deriveHumanToken(config.token);
  config.museToken = config.museToken || deriveMuseToken(config.token);
}
if (!config.humanToken || !config.museToken) {
  const missing = [
    !config.humanToken ? 'MCP_HUMAN_TOKEN' : null,
    !config.museToken ? 'MCP_MUSE_TOKEN' : null
  ].filter(Boolean).join(' and ');
  console.warn(
    `principal tokens are not configured: ${missing} missing. `
    + `Run scripts/install-credentials.mjs (stores independent random values in ${envLoad.path || join(credentialDir(), 'engine.env')}) `
    + 'or set WORKBENCH_DERIVE_PRINCIPAL_TOKENS=1 only for a deliberate rollback.'
  );
}
