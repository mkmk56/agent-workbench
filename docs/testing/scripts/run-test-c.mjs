// Test C: @mention precision. C1 @Claude only; C2 @dsh only (control).
import { connect, sleep } from './harness.mjs';
import { writeFileSync } from 'node:fs';

const out = { test: 'C', started_at: new Date().toISOString(), runs: [] };
const human = await connect('human');
const master = await connect('master');

async function runCase(label, mentioned, body, waitFor) {
  const rec = { label, mentioned, chat_id: null, request_seq: null, messages: [], wake: [], agents: [] };
  const created = await human.call('create_chat', {
    name: `Phase6 验收 TestC ${label} ${new Date().toISOString().slice(11, 19)}`,
    category: '测试', visibility: 'link'
  });
  if (created.isError) throw new Error(created.text);
  rec.chat_id = created.data.chat_id;
  const sent = await human.call('send_chat_message', {
    chat_id: rec.chat_id, from: 'user', to: 'muse', mentions: mentioned, body
  });
  if (sent.isError) throw new Error(sent.text);
  rec.request_seq = sent.data.seq;
  console.log(`[${label}] chat=${rec.chat_id} seq=${sent.data.seq} mentioned=${mentioned.join(',')}`);

  const deadline = Date.now() + 240_000;
  let last = sent.data.seq;
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: rec.chat_id, after_seq: last, limit: 100 });
    if (!page.isError) {
      for (const m of page.data.messages ?? []) {
        last = Math.max(last, m.seq);
        rec.messages.push({ seq: m.seq, from: m.from, to: m.to, task_id: m.task_id ?? null, body: (m.body || m.summary || '').slice(0, 200) });
        console.log(`[${label}] MSG`, m.seq, m.from, '->', m.to, JSON.stringify((m.body || m.summary || '').slice(0, 110)));
      }
    }
    if (rec.messages.some((m) => m.from === waitFor)) break;
  }
  const ws = await master.call('wake_status', { chat_id: rec.chat_id });
  // wake_status is viewer-scoped; read raw rows via a second pass below.
  rec.wake_status = ws.data;
  const mem = await master.call('chat_members', { chat_id: rec.chat_id });
  rec.members = mem.data.members.map((m) => m.participant_id);
  return rec;
}

try {
  out.runs.push(await runCase(
    'C1-at-claude',
    ['claude'],
    '[Phase 6 验收 · Test C1] @Claude 请检查数据库设计：group_invites 表的主键、唯一约束、过期相关字段分别是什么？'
      + ' 参考仓库 C:\\Claude\\agent-workbench 下 docs/rea/DATABASE_DESIGN.md 与 docs/rea/PHASE5_DESIGN.md §3。只回答要点。',
    'claude'
  ));
  out.runs.push(await runCase(
    'C2-at-dsh',
    ['dsh'],
    '[Phase 6 验收 · Test C2] @dsh 请用一句话确认你收到了这条仅 @dsh 的消息。不要做别的。',
    'dsh'
  ));
} catch (e) {
  out.error = e.message;
  console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-c.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
  console.log('DONE', JSON.stringify(out.runs.map((r) => ({ label: r.label, chat: r.chat_id, speakers: r.messages.map((m) => m.from) }))));
}