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
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

function git(cwd, args, timeout = 30_000) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, timeout
  });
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
      const detail = String(result.stderr || result.stdout || 'git worktree add failed').trim();
      return { ok: false, error: detail || `git worktree add exited ${result.status}` };
    }
    return { ok: true, path, base_ref: baseRef };
  } catch (error) {
    return { ok: false, error: error.message };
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