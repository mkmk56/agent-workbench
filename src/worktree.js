// Phase 1.6: per-task git worktrees (Q4=C, first step).
//
// Each task gets its own detached-HEAD worktree under a dedicated root. The
// executor's cwd becomes that worktree, so two concurrent tasks touching the
// same relative file no longer overwrite each other. The worktree is removed
// when the task reaches a terminal state; a stop_unverified task keeps it
// because its process may still be alive.
//
// Deliberately conservative: only the configured base directory itself is
// accepted as the repository root. We never walk up into a parent repository,
// which would otherwise turn a throwaway temp directory inside a checkout into
// a task worktree of that checkout.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

function git(cwd, args, timeout = 30_000) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, timeout
  });
}

// Binary-safe variant for patches. A diff that contains binary files cannot be
// round-tripped through utf8 without corrupting it.
function gitRaw(cwd, args, timeout = 30_000) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'buffer', windowsHide: true, timeout, maxBuffer: 128 * 1024 * 1024
  });
}

function detail(result) {
  const text = String(result?.stderr || result?.stdout || '').trim();
  return text || `git exited ${result?.status}`;
}

function realpathOrNull(dir) {
  try {
    return realpathSync.native(dir);
  } catch {
    return null;
  }
}

function normalizeForCompare(dir) {
  const real = realpathOrNull(dir) || resolve(String(dir));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Return the repository root only when `dir` itself is the root of a git
 * work tree. Returns null for a non-git directory, a subdirectory, or a
 * directory inside an unrelated parent repository.
 */
export function detectRepoRoot(dir) {
  if (!dir) return null;
  try {
    const result = git(dir, ['rev-parse', '--show-toplevel']);
    if (result.status !== 0) return null;
    const top = String(result.stdout ?? '').trim();
    if (!top) return null;
    if (normalizeForCompare(top) !== normalizeForCompare(dir)) return null;
    return top;
  } catch {
    return null;
  }
}

export function createTaskWorktree({ repoRoot, worktreeRoot, taskId, baseRef = 'HEAD' }) {
  if (!repoRoot || !worktreeRoot || !taskId) {
    return { ok: false, error: 'repoRoot, worktreeRoot and taskId are required' };
  }
  const path = join(worktreeRoot, taskId);
  try {
    mkdirSync(worktreeRoot, { recursive: true });
    const result = git(repoRoot, ['worktree', 'add', '--detach', path, baseRef]);
    if (result.status !== 0) {
      const message = String(result.stderr || result.stdout || 'git worktree add failed').trim();
      return { ok: false, error: message || `git worktree add exited ${result.status}` };
    }
    // Phase 3.1: remember the exact commit the worktree started from. Harvest
    // diffs the agent's final tree against this commit, so changes made in any
    // intermediate commits the agent created are included too.
    const head = git(path, ['rev-parse', 'HEAD']);
    const baseCommit = head.status === 0 ? String(head.stdout ?? '').trim() || null : null;
    return { ok: true, path, base_ref: baseRef, base_commit: baseCommit };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Phase 3.1: harvest a task worktree's changes into the main working tree.
 *
 * The worktree is a detached checkout based on `baseCommit`. We stage every
 * change (including files the agent created) and turn the difference against
 * `baseCommit` into a binary-safe patch. The patch is first checked against the
 * main workspace and only applied if it matches cleanly — there is no automatic
 * three-way merge or conflict resolution, per Q4/D. A conflict returns
 * `{ ok: false, conflict: true }` and the caller MUST keep the worktree and mark
 * the task failed; nothing is silently overwritten.
 *
 * Returns:
 *   { ok: true, empty: true }             no changes to recover
 *   { ok: true, files: [...] }            patch applied to the main workspace
 *   { ok: false, conflict?, error, files } harvest failed; worktree must be kept
 */
export function harvestTaskWorktree({ repoRoot, worktreePath, baseCommit } = {}) {
  if (!repoRoot || !worktreePath) {
    return { ok: false, error: 'repoRoot and worktreePath are required' };
  }
  if (!baseCommit) {
    return { ok: false, error: 'worktree base commit unknown; refusing to harvest blind' };
  }
  if (!existsSync(worktreePath)) {
    return { ok: false, error: `worktree no longer exists: ${worktreePath}` };
  }

  const staged = git(worktreePath, ['add', '-A']);
  if (staged.status !== 0) {
    return { ok: false, error: `git add failed: ${detail(staged)}` };
  }

  const diff = gitRaw(worktreePath, ['diff', '--cached', '--binary', '--no-color', baseCommit]);
  if (diff.status !== 0) {
    return { ok: false, error: `git diff failed: ${detail(diff)}` };
  }
  const patch = diff.stdout;
  if (!patch || patch.length === 0) {
    return { ok: true, empty: true, files: [] };
  }

  const names = git(worktreePath, ['diff', '--cached', '--name-only', '--no-color', baseCommit]);
  const files = names.status === 0
    ? String(names.stdout ?? '').split(/\r?\n/).map((row) => row.trim()).filter(Boolean)
    : [];

  let patchDir = null;
  try {
    patchDir = mkdtempSync(join(tmpdir(), 'wb-harvest-'));
    const patchPath = join(patchDir, 'changes.patch');
    writeFileSync(patchPath, patch);

    // Check first so a conflicting patch is never partially applied.
    const check = git(repoRoot, ['apply', '--check', '--binary', '--whitespace=nowarn', patchPath]);
    if (check.status !== 0) {
      return {
        ok: false, conflict: true, files,
        error: detail(check) || 'patch does not apply to the main workspace'
      };
    }
    const applied = git(repoRoot, ['apply', '--binary', '--whitespace=nowarn', patchPath]);
    if (applied.status !== 0) {
      return {
        ok: false, conflict: true, files,
        error: detail(applied) || 'git apply failed'
      };
    }
    return { ok: true, files };
  } catch (error) {
    return { ok: false, files, error: error.message };
  } finally {
    if (patchDir) {
      try { rmSync(patchDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

export function removeTaskWorktree({ repoRoot, worktreePath }) {
  if (!worktreePath) return { ok: true, method: 'none' };
  try {
    if (repoRoot) {
      const removed = git(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
      if (removed.status === 0) return { ok: true, method: 'git-worktree-remove' };
      // A stale registration (directory already gone) makes `remove` fail;
      // prune the metadata before falling back to a plain directory delete.
      git(repoRoot, ['worktree', 'prune']);
    }
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3 });
    }
    return { ok: true, method: 'rm' };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function isUnderWorktreeRoot(cwd, worktreeRoot) {
  if (!cwd || !worktreeRoot) return false;
  const root = normalizeForCompare(worktreeRoot);
  const path = normalizeForCompare(cwd);
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}