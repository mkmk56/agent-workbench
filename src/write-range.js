// Phase 3.2: write-range declarations and overlap detection.
//
// A task may declare `write_paths` (paths and/or globs, relative to its
// workspace root). The scheduler must never let two tasks with overlapping
// write ranges run concurrently unless a dependency orders them; the plan is
// rejected otherwise, and Run start re-checks as defence in depth.
//
// The matcher deliberately errs on the side of "overlap". A false positive
// rejects a plan (visible, recoverable by narrowing the range or adding a
// dependency); a false negative would silently overwrite work. It understands
// the common glob forms agents use (`*`, `?`, `**`, `[...]`), directories
// (segment-prefix containment) and glob patterns matched symbolically, so a
// file a task is about to create is still covered.
//
// Supported syntax is exactly `*`, `**`, `?` and `[]`. Brace expansion
// (`{a,b}`) is NOT supported: normalizeWritePaths() rejects it with a visible
// error rather than letting a caller believe the declaration took effect.
// Symlinks, `realpath` and Windows 8.3 aliases are not resolved; the literal
// comparisons below are best-effort and treat distinct spellings conservatively.

import { posix } from 'node:path';

const GLOB_CHARS = /[*?[]/;

export function isGlobPath(value) {
  return typeof value === 'string' && GLOB_CHARS.test(value);
}

/**
 * Normalise a declared write range into unique, forward-slash relative paths.
 * Empty/whitespace entries are dropped; the repository root itself ('.') is
 * kept as '**' because a task writing the whole tree overlaps everything.
 */
export function normalizeWritePaths(input) {
  const list = Array.isArray(input)
    ? input
    : (typeof input === 'string' && input.trim() ? [input] : []);
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    let value = raw.trim().replace(/\\/g, '/');
    if (!value) continue;
    // E-6: brace expansion is not implemented. Rejecting it here is a visible
    // plan error instead of a silent false negative at overlap time.
    if (/[{}]/.test(value)) {
      const error = new Error(
        `unsupported write_paths glob syntax (only * / ** / ? / [] are supported): ${raw}`
      );
      error.code = 'invalid_write_paths';
      error.status = 400;
      throw error;
    }
    // Absolute paths stay absolute: the scheduler scopes them against the
    // repository root when it builds the canonical range.
    if (value.startsWith('/') || /^[A-Za-z]:\//.test(value)) {
      out.push(posix.normalize(value));
      continue;
    }
    value = posix.normalize(value).replace(/^\.\//, '');
    if (value === '.' || value === '') {
      out.push('**');
      continue;
    }
    out.push(value.replace(/^\/+/, ''));
  }
  return [...new Set(out)];
}

/** The literal directory prefix of a glob, e.g. `src/**\/*.js` -> `src`. */
export function fixedPrefix(pattern) {
  const parts = String(pattern ?? '').split('/');
  const fixed = [];
  for (const part of parts) {
    if (GLOB_CHARS.test(part)) break;
    fixed.push(part);
  }
  return fixed.join('/');
}

function globToRegExp(pattern, caseInsensitive) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
      } else {
        const body = pattern.slice(i + 1, end).replace(/^!/, '^');
        out += `[${body}]`;
        i = end;
      }
    } else {
      out += ch.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, caseInsensitive ? 'i' : '');
}

function normalizeForCompare(value, caseInsensitive) {
  return caseInsensitive ? value.toLowerCase() : value;
}

function insideOrEqual(a, b) {
  // `a` is a path segment prefix of `b` (either may be a directory).
  if (a === '') return true;
  return b === a || b.startsWith(`${a}/`);
}

function literalOverlap(a, b, caseInsensitive) {
  const left = normalizeForCompare(a, caseInsensitive);
  const right = normalizeForCompare(b, caseInsensitive);
  if (left === '' || right === '') return true;
  return insideOrEqual(left, right) || insideOrEqual(right, left);
}

function literalVersusGlob(literal, glob, caseInsensitive) {
  const target = normalizeForCompare(literal, caseInsensitive);
  const pattern = normalizeForCompare(glob, caseInsensitive);
  if (globToRegExp(pattern, caseInsensitive).test(target)) return true;
  // A literal directory that contains the glob's fixed prefix can still be
  // written through: `src` vs `src/**/*.js`.
  const prefix = normalizeForCompare(fixedPrefix(pattern), caseInsensitive);
  if (prefix === '') return true;
  return literalOverlap(target, prefix, caseInsensitive);
}

/**
 * True when two canonical (already workspace-normalised) paths may refer to
 * the same file or directory.
 */
export function pathsOverlap(a, b, { caseInsensitive = process.platform === 'win32' } = {}) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const aGlob = isGlobPath(a);
  const bGlob = isGlobPath(b);
  if (!aGlob && !bGlob) return literalOverlap(a, b, caseInsensitive);
  if (!aGlob) return literalVersusGlob(a, b, caseInsensitive);
  if (!bGlob) return literalVersusGlob(b, a, caseInsensitive);
  // Both are globs. Their fixed prefixes are the only sound common ground
  // without expanding the tree; prefix containment covers `src/**` vs
  // `src/lib/*.js`, while disjoint prefixes (`src/**` vs `test/**`) do not.
  return literalOverlap(fixedPrefix(a), fixedPrefix(b), caseInsensitive);
}

/** All overlapping path pairs. Empty array means provably disjoint. */
export function findWriteOverlap(pathsA, pathsB, options = {}) {
  const overlaps = [];
  const seen = new Set();
  for (const a of pathsA ?? []) {
    for (const b of pathsB ?? []) {
      if (!pathsOverlap(a, b, options)) continue;
      const label = a === b ? a : `${a} ∩ ${b}`;
      if (seen.has(label)) continue;
      seen.add(label);
      overlaps.push(label);
    }
  }
  return overlaps;
}
