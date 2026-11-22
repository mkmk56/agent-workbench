import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REDACTED, collectLogSecrets, createLogSanitizer, installConsoleRedaction, redactLogValue
} from '../src/logging.js';
import { formatAuditLine, registerAuditSecrets } from '../src/audit.js';

const MASTER = 'a'.repeat(64);
const MUSE = 'b'.repeat(64);

test('exact configured secrets are scrubbed from free text', () => {
  const redact = createLogSanitizer([MASTER, MUSE]);
  const out = redact(`MCP_BEARER_TOKEN=${MASTER} MCP_MUSE_TOKEN=${MUSE}`);
  assert.equal(out.includes(MASTER), false);
  assert.equal(out.includes(MUSE), false);
  assert.match(out, /<redacted>/);
});

test('bearer, pachat and 64-hex shapes are scrubbed without the secret value', () => {
  const redact = createLogSanitizer([]);
  const bearer = 'd'.repeat(40);
  const pachat = 'pachat_abcDEF123';
  const hex = 'e'.repeat(64);
  const out = redact(`authorization: Bearer ${bearer} token=${pachat} hash=${hex}`);
  assert.equal(out.includes(bearer), false);
  assert.equal(out.includes(pachat), false);
  assert.equal(out.includes(hex), false);
  assert.equal((out.match(/<redacted>/g) ?? []).length, 3);
});

test('structured values redact credential keys and keep ordinary fields', () => {
  const redact = createLogSanitizer([MASTER]);
  const out = redactLogValue({
    requestInfo: {
      requestId: 3,
      headers: { authorization: `Bearer ${MASTER}`, accept: 'application/json', cookie: 'session=1' }
    }
  }, redact);
  assert.equal(out.requestInfo.headers.authorization, REDACTED);
  assert.equal(out.requestInfo.headers.cookie, REDACTED);
  assert.equal(out.requestInfo.headers.accept, 'application/json');
  assert.equal(out.requestInfo.requestId, 3);
});

test('error messages and stacks are scrubbed while keeping the error shape', () => {
  const redact = createLogSanitizer([MASTER]);
  const out = redactLogValue(new Error(`failed for ${MASTER}`), redact);
  assert.ok(out instanceof Error);
  assert.equal(out.message.includes(MASTER), false);
  assert.match(out.message, /<redacted>/);
});

test('installConsoleRedaction redacts every console argument and is idempotent', () => {
  const captured = [];
  const fake = {
    log: (...args) => captured.push(args),
    info() {}, warn() {}, error() {}, debug() {}
  };
  const otherSecret = 'muse-secret-value-1234567890';
  assert.equal(installConsoleRedaction([MASTER], fake), true);

  fake.log('auth', { headers: { authorization: `Bearer ${MASTER}` } });
  const joined = JSON.stringify(captured);
  assert.equal(joined.includes(MASTER), false);
  assert.match(joined, /<redacted>/);

  // A second install must not stack another wrapper (and must not learn new
  // secrets for an already-installed console).
  assert.equal(installConsoleRedaction([otherSecret], fake), false);
  captured.length = 0;
  fake.log(`raw ${otherSecret}`);
  assert.equal(JSON.stringify(captured).includes(otherSecret), true);
});

test('collectLogSecrets includes principal and agent tokens', () => {
  const secrets = collectLogSecrets({
    token: MASTER,
    humanToken: 'h'.repeat(64),
    museToken: MUSE,
    agentTokens: { claude: 'c'.repeat(64), dsh: 'd'.repeat(64) }
  });
  assert.equal(new Set(secrets).size, 5);
});

test('the audit trail scrubs registered secrets of any shape', () => {
  const secret = 'custom-shaped-secret-value-0123456789';
  registerAuditSecrets([secret]);
  const line = formatAuditLine('test', { detail: `leaked ${secret}` });
  assert.equal(line.includes(secret), false);
  assert.match(line, /<redacted>/);
});