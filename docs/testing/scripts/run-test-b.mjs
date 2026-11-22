// Test B: Claude researches; dsh independently verifies and records PASS/FAIL.
import { connect, sleep } from './harness.mjs';
import { writeFileSync } from 'node:fs';

const out = { test: 'B', started_at: new Date().toISOString(), chat_id: null, research: null, verify: null };
const human = await connect('human');
const master = await connect('master');

async function waitFor(from, afterSeq, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = afterSeq;
  const found = [];
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: out.chat_id, after_seq: last, limit: 100 });
    for (const m of page.data.messages ?? []) {
      last = Math.max(last, m.seq);
      if (m.from === from) {
        found.push({ seq: m.seq, task_id: m.task_id ?? null, body: m.body || m.summary || '', created_at: m.created_at });
        console.log(`[B] ${from} seq`, m.seq, JSON.stringify((m.body || m.summary || '').slice(0, 180)));
      }
    }
    if (found.length) break;
  }
  return found;
}

try {
  const created = await human.call('create_chat', {
    name: `Phase6 验收 TestB 交叉核查 ${new Date().toISOString().slice(11, 19)}`, category: '测试', visibility: 'private'
  });
  if (created.isError) throw new Error(created.text);
  out.chat_id = created.data.chat_id;

  const q = '[Phase 6 验收 · Test B · 研究端] @Claude 请研究并回答以下三点，每点必须给出仓库文件:行号证据：\n'
    + '1) 每个 chat epoch 的 agent 消息预算默认值，以及对应的环境变量键名；\n'
    + '2) wake_events 表用于增量拉取的单调递增字段；\n'
    + '3) Phase 5 的 group_invites 表在 code_hash 上的约束类型。\n'
    + '仓库根目录 C:\\Claude\\agent-workbench（当前工作目录的上一级）。只回答结论与证据。';
  const r1 = await human.call('send_chat_message', { chat_id: out.chat_id, from: 'user', to: 'muse', mentions: ['claude'], body: q });
  if (r1.isError) throw new Error(r1.text);
  const research = await waitFor('claude', r1.data.seq, 200_000);
  out.research = research[0] ?? null;

  const vq = `[Phase 6 验收 · Test B · 核查端] @dsh 请独立核查 Claude 在上面 seq ${research[0]?.seq ?? '?'} 给出的三点结论。`
    + ' 你必须自己打开仓库文件核对（不要只复述 Claude）：逐项给出 PASS/FAIL、你的文件:行号证据，并指出任何错误。'
    + ' 最后用一行写 OVERALL: PASS 或 OVERALL: FAIL。仓库根目录 C:\\Claude\\agent-workbench。';
  const r2 = await human.call('send_chat_message', { chat_id: out.chat_id, from: 'user', to: 'muse', mentions: ['dsh'], body: vq });
  if (r2.isError) throw new Error(r2.text);
  const verify = await waitFor('dsh', r2.data.seq, 260_000);
  out.verify = verify[0] ?? null;
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-b.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
}
console.log('DONE research=', out.research?.seq ?? null, 'verify=', out.verify?.seq ?? null, 'error=', out.error ?? 'none');