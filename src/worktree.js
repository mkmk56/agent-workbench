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

/** Phase 3.1.x (E-2): the deterministic harvest branch for a task. */
export function harvestBranchName(taskId) {
  return taskId ? `harvest/${taskId}` : null;
}

function gitEnv(extra = {}) {
  return { ...process.env, ...extra };
}

// Harvest commits are engine-generated. Prefer the repository's configured
// identity, but a fresh/CI repository may have none, so fall back explicitly
// rather than failing the harvest after the main tree was already touched.
function commitIdentityEnv(repoRoot) {
  const env = {};
  const name = git(repoRoot, ['config', '--get', 'user.name']);
  if (name.status !== 0 || !String(name.stdout ?? '').trim()) {
    env.GIT_AUTHOR_NAME = 'workbench';
    env.GIT_COMMITTER_NAME = 'workbench';
  }
  const email = git(repoRoot, ['config', '--get', 'user.email']);
  if (email.status !== 0 || !String(email.stdout ?? '').trim()) {
    env.GIT_AUTHOR_EMAIL = 'workbench@localhost';
    env.GIT_COMMITTER_EMAIL = 'workbench@localhost';
  }
  return env;
}

function resolveRef(repoRoot, ref) {
  const result = git(repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
  if (result.status !== 0) return null;
  return String(result.stdout ?? '').trim() || null;
}

/**
 * Phase 3.1.x (E-2): commit the harvested patch onto `branch` without touching
 * the main working tree or index. The commit's parent is `baseCommit`, so the
 * branch is a clean, additive baseline for dependent tasks.
 *
 * A temporary index is used: read-tree base -> apply --cached patch ->
 * write-tree -> commit-tree -> update-ref. Re-harvesting identical content
 * reuses the existing commit instead of appending a duplicate.
 *
 * Returns { ok, branch, commit, unchanged, previous } or { ok:false, error }.
 */
function commitPatchToBranch({ repoRoot, branch, baseCommit, patchPath, taskId, fileCount }) {
  if (!branch) return { ok: false, error: 'branch name is required' };
  if (!baseCommit) return { ok: false, error: 'base commit is required' };
  let workDir = null;
  try {
    workDir = mkdtempSync(join(tmpdir(), 'wb-harvest-branch-'));
    const indexFile = join(workDir, 'index');
    const env = gitEnv({ GIT_INDEX_FILE: indexFile });

    const readTree = spawnSync('git', ['-C', repoRoot, 'read-tree', baseCommit], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, env
    });
    if (readTree.status !== 0) {
      return { ok: false, error: `git read-tree failed: ${detail(readTree)}` };
    }
    const applied = spawnSync('git',
      ['-C', repoRoot, 'apply', '--cached', '--binary', '--whitespace=nowarn', patchPath], {
        encoding: 'utf8', windowsHide: true, timeout: 30_000, env
      });
    if (applied.status !== 0) {
      return { ok: false, error: `git apply --cached failed: ${detail(applied)}` };
    }
    const written = spawnSync('git', ['-C', repoRoot, 'write-tree'], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, env
    });
    if (written.status !== 0) {
      return { ok: false, error: `git write-tree failed: ${detail(written)}` };
    }
    const tree = String(written.stdout ?? '').trim();
    if (!tree) return { ok: false, error: 'git write-tree returned no tree' };

    const ref = `refs/heads/${branch}`;
    const previous = resolveRef(repoRoot, ref);
    if (previous) {
      const previousTree = git(repoRoot, ['rev-parse', `${previous}^{tree}`]);
      if (previousTree.status === 0
        && String(previousTree.stdout ?? '').trim() === tree) {
        // Same content as the existing harvest: idempotent, no new commit.
        return { ok: true, branch, commit: previous, unchanged: true, previous };
      }
    }

    const message = `harvest: task ${taskId}${Number.isFinite(fileCount) ? ` (${fileCount} file(s))` : ''}`;
    const committed = spawnSync('git',
      ['-C', repoRoot, 'commit-tree', tree, '-p', baseCommit, '-m', message], {
        encoding: 'utf8', windowsHide: true, timeout: 30_000,
        env: gitEnv(commitIdentityEnv(repoRoot))
      });
    if (committed.status !== 0) {
      return { ok: false, error: `git commit-tree failed: ${detail(committed)}` };
    }
    const commit = String(committed.stdout ?? '').trim();
    if (!commit) return { ok: false, error: 'git commit-tree returned no commit' };

    const updated = git(repoRoot, ['update-ref', ref, commit]);
    if (updated.status !== 0) {
      return { ok: false, error: `git update-ref failed: ${detail(updated)}` };
    }
    return { ok: true, branch, commit, unchanged: false, previous };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (workDir) {
      try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

function rollbackBranch({ repoRoot, branch, previous }) {
  if (!branch) return;
  const ref = `refs/heads/${branch}`;
  if (previous) git(repoRoot, ['update-ref', ref, previous]);
  else git(repoRoot, ['update-ref', '-d', ref]);
}

/** Resolve a ref (branch/tag/SHA) to a commit, or null. */
export function resolveCommit({ repoRoot, ref } = {}) {
  if (!repoRoot || !ref) return null;
  return resolveRef(repoRoot, ref);
}

/**
 * Phase 3.2 (E-7): read a retained worktree's uncommitted state before an
 * operator prunes it. Best-effort: a missing/broken worktree is reported, not
 * thrown.
 */
export function worktreeStatus({ worktreePath, limit = 50 } = {}) {
  if (!worktreePath || !existsSync(worktreePath)) {
    return { ok: false, error: `worktree no longer exists: ${worktreePath ?? '(none)'}` };
  }
  const result = git(worktreePath, ['status', '--porcelain']);
  if (result.status !== 0) {
    return { ok: false, error: detail(result) };
  }
  const entries = String(result.stdout ?? '').split('\n').filter(Boolean);
  return {
    ok: true,
    dirty: entries.length > 0,
    count: entries.length,
    entries: entries.slice(0, limit)
  };
}

/** True/false when git can answer, null when the comparison is impossible. */
export function isAncestorCommit({ repoRoot, ancestor, descendant } = {}) {
  if (!repoRoot || !ancestor || !descendant) return null;
  const result = git(repoRoot, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return null;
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
 * Phase 3.1.x (E-2) adds an optional `harvestBranch`: the same patch is
 * committed onto that branch (parent = baseCommit) before the main tree is
 * touched. Dependent worktrees base on that branch so they see the harvested
 * work. A failed branch commit aborts the harvest before the main tree changes.
 *
 * Re-harvesting is idempotent: if the main tree already contains exactly this
 * patch (reverse apply succeeds), the apply is skipped and the existing branch
 * commit is reused.
 *
 * Returns:
 *   { ok: true, empty: true }             no changes to recover
 *   { ok: true, files: [...], branch?, commit?, already_applied? }
 *                                         patch applied (or already present)
 *   { ok: false, conflict?, error, files } harvest failed; worktree must be kept
 */
export function harvestTaskWorktree({
  repoRoot, worktreePath, baseCommit, harvestBranch = null, taskId = null
} = {}) {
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

    // Check first so a conflicting patch is never partially applied. --check is
    // not what makes the write atomic (git apply is); it exists to surface a
    // readable conflict reason before any branch/working-tree change.
    const check = git(repoRoot, ['apply', '--check', '--binary', '--whitespace=nowarn', patchPath]);
    let alreadyApplied = false;
    if (check.status !== 0) {
      // Idempotency: a recovery/duplicate harvest must not turn into a fake
      // conflict when the main tree already contains exactly this result.
      const reverse = git(repoRoot,
        ['apply', '--reverse', '--check', '--binary', '--whitespace=nowarn', patchPath]);
      if (reverse.status === 0) {
        alreadyApplied = true;
      } else {
        return {
          ok: false, conflict: true, files,
          error: detail(check) || 'patch does not apply to the main workspace'
        };
      }
    }

    let branchInfo = null;
    if (harvestBranch) {
      const committed = commitPatchToBranch({
        repoRoot, branch: harvestBranch, baseCommit, patchPath,
        taskId: taskId || harvestBranch.replace(/^harvest\//, ''),
        fileCount: files.length
      });
      if (!committed.ok) {
        // Nothing has touched the main workspace yet, so this is a clean,
        // visible harvest failure (caller keeps the worktree).
        return { ok: false, files, error: `harvest branch: ${committed.error}` };
      }
      branchInfo = committed;
    }

    if (!alreadyApplied) {
      const applied = git(repoRoot, ['apply', '--binary', '--whitespace=nowarn', patchPath]);
      if (applied.status !== 0) {
        // The pre-check passed but the apply failed (racing writer). Restore the
        // branch ref so the baseline never claims a harvest that did not land.
        if (branchInfo) rollbackBranch({ repoRoot, branch: branchInfo.branch, previous: branchInfo.previous });
        return {
          ok: false, conflict: true, files,
          error: detail(applied) || 'git apply failed'
        };
      }
    }
    return {
      ok: true,
      files,
      already_applied: alreadyApplied,
      ...(branchInfo
        ? {
          branch: branchInfo.branch,
          commit: branchInfo.commit,
          branch_unchanged: Boolean(branchInfo.unchanged)
        }
        : {})
    };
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