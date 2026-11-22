#!/usr/bin/env node
/**
 * Redact historical bearer credentials from runtime log files in place.
 *
 * Usage: node scripts/redact-log-tokens.mjs [file ...]
 *        (default: logs/server.log logs/server-direct.log)
 *
 * Matches:
 *   - "Bearer " followed by exactly 64 hex chars (legacy master/muse tokens)
 *   - "Bearer " followed by a wbt1.<base64url> access-token run (agent tokens)
 *     Replaces only the credential run, keeping the scheme and the rest of
 *     the line untouched.
 *
 * The script never prints credential values. It reports occurrence counts and
 * per-token identifiers as <first 8 chars of the token> + SHA-256 fingerprint.
 * Files are rewritten atomically (temp file + rename) only after the redacted
 * copy is verified to contain zero remaining credential patterns.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const DEFAULT_TARGETS = ['logs/server.log', 'logs/server-direct.log'];

const CREDENTIAL_PATTERNS = [
  /Bearer ([0-9a-fA-F]{64})/g,
  /Bearer (wbt1\.[A-Za-z0-9._-]+)/g,
];

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function redactText(text) {
  const seen = new Map();
  let replacements = 0;
  for (const pattern of CREDENTIAL_PATTERNS) {
    text = text.replace(pattern, (_match, credential) => {
      const id = `${credential.slice(0, 8)}#${fingerprint(credential)}`;
      seen.set(id, (seen.get(id) ?? 0) + 1);
      replacements += 1;
      return 'Bearer <redacted>';
    });
  }
  return { text, replacements, seen };
}

function remainingCredentials(text) {
  let count = 0;
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    count += [...text.matchAll(pattern)].length;
  }
  return count;
}

function processFile(path) {
  const absolute = resolve(path);
  let original;
  try {
    original = readFileSync(absolute);
  } catch (err) {
    console.log(`${path}: skipped (${err.code ?? err.message})`);
    return { changed: false };
  }

  // latin1 round-trips arbitrary bytes losslessly; the patterns are ASCII.
  const source = original.toString('latin1');
  const { text, replacements, seen } = redactText(source);
  if (replacements === 0) {
    console.log(`${path}: no credential patterns found (${original.length} bytes, unchanged)`);
    return { changed: false };
  }

  const leftovers = remainingCredentials(text);
  if (leftovers !== 0) {
    throw new Error(`${path}: ${leftovers} credential pattern(s) remain after redaction; aborting`);
  }

  const tempPath = join(dirname(absolute), `.${basename(absolute)}.redact-${process.pid}.tmp`);
  writeFileSync(tempPath, Buffer.from(text, 'latin1'));

  // Verify the temp copy byte-for-byte before replacing the original.
  const written = readFileSync(tempPath);
  if (written.length !== Buffer.byteLength(text, 'latin1') || remainingCredentials(written.toString('latin1')) !== 0) {
    rmSync(tempPath, { force: true });
    throw new Error(`${path}: temp verification failed; original left untouched`);
  }

  renameSync(tempPath, absolute);
  console.log(`${path}: redacted ${replacements} credential occurrence(s)`);
  for (const [id, count] of [...seen.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  token ${id}: ${count} occurrence(s)`);
  }
  return { changed: true, replacements, seen };
}

const targets = process.argv.slice(2);
const files = targets.length > 0 ? targets : DEFAULT_TARGETS;
let total = 0;
for (const file of files) {
  const result = processFile(file);
  total += result.replacements ?? 0;
}
console.log(`total redacted occurrences: ${total}`);