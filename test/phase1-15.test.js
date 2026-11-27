import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import {
  RESULT_BEGIN,
  RESULT_CONTRACT,
  RESULT_END,
  dshExecutor,
  normalizeResultStatus,
  parseDshResult
} from '../src/executors/dsh.js';
import { makeConfig, tempDir } from './helpers.js';

// Phase 1.5 (Q1=B): dsh must end with an explicit structured result block.
// The old contract was "exit 0 + non-empty stdout", which let a run that only
// printed progress text report COMPLETED and post an auto-reply.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function block(payload) {
  return `${RESULT_BEGIN}\n${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n${RESULT_END}`;
}

// Emit the block as it would appear on a real stdout: markers and JSON on
// separate lines, not a JSON-escaped single line.
function printBlock(payload) {
  return [
    `console.log(${JSON.stringify(RESULT_BEGIN)});`,
    `console.log(${JSON.stringify(JSON.stringify(payload))});`,
    `console.log(${JSON.stringify(RESULT_END)});`
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------
test('1.5 parser: a valid result block yields status, summary and deduped files', () => {
  const parsed = parseDshResult(`some prose\n${block({
    status: 'success',
    summary: '  完成审计：3 项通过  ',
    files: ['docs/a.md', 'docs/a.md', '  ', 42, 'docs/b.md']
  })}\n`);
  assert.equal(parsed.reason, null);
  assert.equal(parsed.result.status, 'success');
  assert.equal(parsed.result.summary, '完成审计：3 项通过');
  assert.deepEqual(parsed.result.files, ['docs/a.md', 'docs/b.md']);
});

test('1.5 parser: a fenced JSON body inside the markers is accepted', () => {
  const parsed = parseDshResult([
    'answer',
    RESULT_BEGIN,
    '```json',
    '{"status":"ok","summary":"done","files":[]}',
    '```',
    RESULT_END
  ].join('\n'));
  assert.equal(parsed.result.status, 'success', '"ok" normalizes to success');
  assert.equal(parsed.result.summary, 'done');
});

test('1.5 parser: the last block wins when an earlier example is echoed', () => {
  const parsed = parseDshResult([
    'format example:',
    block({ status: 'success', summary: 'placeholder example', files: [] }),
    'real answer:',
    block({ status: 'failed', summary: 'the real conclusion', files: [] })
  ].join('\n'));
  assert.equal(parsed.result.status, 'failed');
  assert.equal(parsed.result.summary, 'the real conclusion');
});

test('1.5 parser: progress-only stdout has no result', () => {
  const parsed = parseDshResult('starting\nstep 1 done\nstep 2 done\n');
  assert.equal(parsed.result, null);
  assert.match(parsed.reason, /no WORKBENCH_RESULT block/);
});

test('1.5 parser: empty or whitespace stdout has no result', () => {
  for (const value of ['', '   \n\t ']) {
    const parsed = parseDshResult(value);
    assert.equal(parsed.result, null);
    assert.match(parsed.reason, /stdout is empty/);
  }
});

test('1.5 parser: an empty or missing summary is not a result', () => {
  for (const payload of [
    { status: 'success', summary: '   ', files: [] },
    { status: 'success', files: [] },
    { status: 'success', summary: 42, files: [] }
  ]) {
    const parsed = parseDshResult(block(payload));
    assert.equal(parsed.result, null);
    assert.match(parsed.reason, /empty summary/);
  }
});

test('1.5 parser: invalid JSON, unknown status and unterminated blocks are rejected', () => {
  assert.match(parseDshResult(block('{not json')).reason, /not valid JSON/);
  assert.match(parseDshResult(block({ summary: 'x', files: [] })).reason, /unknown status/);
  assert.match(parseDshResult(block({ status: 'maybe', summary: 'x' })).reason, /unknown status/);
  const unterminated = parseDshResult(`text\n${RESULT_BEGIN}\n{"status":"success","summary":"x"}`);
  assert.equal(unterminated.result, null);
  assert.match(unterminated.reason, /not terminated/);
});

test('1.5 parser: an echoed contract template is not accepted as a conclusion', () => {
  const parsed = parseDshResult(block({
    status: 'success',
    summary: '<your conclusion, non-empty>',
    files: ['<relative/path>']
  }));
  assert.equal(parsed.result, null);
  assert.match(parsed.reason, /template placeholders/);
});

test('1.5 parser: status aliases normalize and unknown values stay unknown', () => {
  assert.equal(normalizeResultStatus('SUCCESS'), 'success');
  assert.equal(normalizeResultStatus('done'), 'success');
  assert.equal(normalizeResultStatus('error'), 'failed');
  assert.equal(normalizeResultStatus('blocked'), 'blocked');
  assert.equal(normalizeResultStatus('nope'), null);
  assert.equal(normalizeResultStatus(undefined), null);
});

test('1.5 contract: the prompt fragment names the markers and required fields', () => {
  assert.ok(RESULT_CONTRACT.includes(RESULT_BEGIN));
  assert.ok(RESULT_CONTRACT.includes(RESULT_END));
  assert.match(RESULT_CONTRACT, /"status"/);
  assert.match(RESULT_CONTRACT, /"summary"/);
  assert.match(RESULT_CONTRACT, /"files"/);
});

// ---------------------------------------------------------------------------
// Executor + scheduler end-to-end with a stub dsh executable
// ---------------------------------------------------------------------------
function schedulerConfig(dir) {
  return makeConfig(dir, {
    maxParallel: 2,
    dshParallel: 2,
    heartbeatMs: 60_000,
    taskTimeoutMs: 30_000,
    staleAfterMs: 60_000,
    dshProvider: 'deepseek',
    dshModel: 'deepseek-test',
    // 1.6 (Claude, same branch) allocates a per-task worktree for the default
    // workspace. This card tests the result contract, not workspace isolation,
    // so keep the task in the caller-provided directory explicitly.
    taskWorktrees: false
  });
}

async function waitForTerminal(store, taskId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = store.getTask(taskId);
    if (task && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state)) return task;
    await wait(25);
  }
  throw new Error(`task ${taskId} did not settle; state=${store.getTask(taskId)?.state}`);
}

function writeFakeDsh(dir, body, { argvOut = null, exitCode = 0 } = {}) {
  const script = join(dir, `fake-dsh-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs';",
    argvOut ? `writeFileSync(${JSON.stringify(argvOut)}, process.argv.slice(2).join('\\n'));` : '',
    body,
    // `process.exit()` can discard buffered pipe writes on Windows, which
    // truncated the result block and made the run look like `no_result` in
    // roughly one full-suite run out of four. Set the exit code and let the
    // process end on its own so stdout is flushed.
    `process.exitCode = ${exitCode};`
  ].join('\n'), 'utf8');
  return script;
}

// A failing assertion has to explain *why* the task settled where it did;
// without the task log an intermittent failure is indistinguishable from a
// product defect.
function context(task, logs) {
  return [
    `state=${task.state} blocker=${task.blocker} exit=${task.exit_code} summary=${JSON.stringify(task.summary)}`,
    '--- task log ---',
    logs
  ].join('\n');
}

async function runDshTask(dir, body, { argvOut = null, exitCode = 0 } = {}) {
  const script = writeFakeDsh(dir, body, { argvOut, exitCode });
  const previousEntry = process.env.WORKBENCH_DSH_ENTRY;
  process.env.WORKBENCH_DSH_ENTRY = script;
  const store = new Store(join(dir, 'workbench.db'), dir);
  let scheduler = null;
  try {
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { dsh: dshExecutor } });
    const { task_id: taskId } = scheduler.createTask({ agent: 'dsh', prompt: 'do the work', cwd: dir });
    const task = await waitForTerminal(store, taskId);
    return {
      taskId,
      task,
      logs: store.getLogs(taskId).map((row) => row.line).join('\n'),
      status: scheduler.statusPayload(task)
    };
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    if (previousEntry === undefined) delete process.env.WORKBENCH_DSH_ENTRY;
    else process.env.WORKBENCH_DSH_ENTRY = previousEntry;
  }
}

test('1.5 e2e: a structured success block completes the task and persists files', async () => {
  const dir = tempDir('p15-ok-');
  try {
    const argvOut = join(dir, 'argv.txt');
    const { task, logs, status } = await runDshTask(dir, [
      'console.log("progress: reading repo");',
      printBlock({
        status: 'success',
        summary: '审计完成：结论 3/3 PASS',
        files: ['docs/testing/report.md']
      })
    ].join('\n'), { argvOut });

    assert.equal(task.state, 'COMPLETED', context(task, logs));
    assert.equal(task.blocker, null, context(task, logs));
    assert.equal(task.summary, '审计完成：结论 3/3 PASS', context(task, logs));
    assert.deepEqual(JSON.parse(task.files_modified_json), ['docs/testing/report.md']);
    assert.deepEqual(status.files_modified, ['docs/testing/report.md']);
    assert.match(logs, /dsh result block accepted: status=success files=1/);
    assert.match(logs, /result=dsh-result-marker\/success/);

    // The contract really was part of the prompt handed to dsh.
    const argv = readFileSync(argvOut, 'utf8');
    assert.match(argv, /--profile/);
    assert.match(argv, /headless/);
    assert.ok(argv.includes(RESULT_BEGIN), 'the prompt carries the result contract');
  } finally {
    cleanup(dir);
  }
});

test('1.5 e2e: progress text without a result block is FAILED/no_result', async () => {
  const dir = tempDir('p15-noblock-');
  try {
    const { task, logs } = await runDshTask(dir, [
      'console.log("step 1 done");',
      'console.log("step 2 done");',
      'console.log("still thinking...");'
    ].join('\n'));
    assert.equal(task.state, 'FAILED', context(task, logs));
    assert.equal(task.process_state, 'exited_failure', context(task, logs));
    assert.equal(task.blocker, 'no_result', context(task, logs));
    assert.equal(task.summary, null, context(task, logs));
    assert.match(logs, /without a usable result block: no WORKBENCH_RESULT block/);
    assert.match(logs, /completed without result/);
  } finally {
    cleanup(dir);
  }
});

test('1.5 e2e: empty stdout is FAILED/no_result', async () => {
  const dir = tempDir('p15-empty-');
  try {
    const { task, logs } = await runDshTask(dir, '');
    assert.equal(task.state, 'FAILED', context(task, logs));
    assert.equal(task.blocker, 'no_result', context(task, logs));
    assert.equal(task.summary, null, context(task, logs));
  } finally {
    cleanup(dir);
  }
});

test('1.5 e2e: a failed status block fails the task even on exit 0', async () => {
  const dir = tempDir('p15-failed-');
  try {
    const { task, logs } = await runDshTask(dir, printBlock({
      status: 'failed',
      summary: 'tests failed: 2 errors in scheduler',
      files: []
    }));
    assert.equal(task.state, 'FAILED', context(task, logs));
    assert.equal(task.summary, 'tests failed: 2 errors in scheduler', context(task, logs));
    assert.match(logs, /result=dsh-result-marker\/failed/);
  } finally {
    cleanup(dir);
  }
});

test('1.5 e2e: a non-zero exit is not upgraded by a success block', async () => {
  const dir = tempDir('p15-exit-');
  try {
    const { task, logs } = await runDshTask(dir, printBlock({
      status: 'success',
      summary: 'looks good to me',
      files: []
    }), { exitCode: 3 });
    assert.equal(task.state, 'FAILED', `a non-zero exit stays a failure\n${context(task, logs)}`);
    assert.equal(task.exit_code, 3, context(task, logs));
  } finally {
    cleanup(dir);
  }
});