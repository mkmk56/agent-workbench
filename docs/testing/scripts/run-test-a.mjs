// Test A: three agents speak independently in one group.
import { connect, sleep } from './harness.mjs';
import { writeFileSync } from 'node:fs';

const stamp = new Date().toISOString();
const out = { test: 'A', started_at: stamp, steps: [], chat_id: null, messages: [], tasks: [], wake: null };
const human = await connect('human');
const master = await connect('master');

try {
  const created = await human.call('create_chat', {
    name: `Phase6 验收 TestA 三方独立发言 ${stamp.slice(0, 19)}`,
    category: '测试', visibility: 'link'
  });
  if (created.isError) throw new Error('create_chat: ' + created.text);
  out.chat_id = created.data.chat_id;
  out.steps.push({ step: 'create_chat', ok: true, chat_id: out.chat_id });
  const members = await master.call('chat_members', { chat_id: out.chat_id });
  out.steps.push({ step: 'members_before', members: members.data.members.map((m) => m.participant_id) });

  const sent = await human.call('send_chat_message', {
    chat_id: out.chat_id, from: 'user', to: 'muse',
    mentions: ['claude', 'dsh', 'muse'],
    body: '[Phase 6 验收 · Test A] 请 Claude、dsh、Muse 三位各用一句话介绍自己：说明身份与你使用的模型/执行器。'
      + ' 请各自独立回答，不要替别人回答。 @Claude @dsh @Muse'
  });
  if (sent.isError) throw new Error('send: ' + sent.text);
  out.steps.push({ step: 'user_request', ok: true, seq: sent.data.seq, epoch: sent.data.epoch });
  console.log('chat_id', out.chat_id, 'request seq', sent.data.seq, 'epoch', sent.data.epoch);

  const deadline = Date.now() + 300_000;
  let lastSeq = sent.data.seq;
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: out.chat_id, after_seq: lastSeq, limit: 100 });
    if (!page.isError) {
      for (const m of page.data.messages ?? []) {
        lastSeq = Math.max(lastSeq, m.seq);
        out.messages.push({ seq: m.seq, from: m.from, to: m.to, kind: m.kind, task_id: m.task_id ?? null, body: (m.body || m.summary || '').slice(0, 240), author: m.author });
        console.log('MSG', m.seq, m.from, '->', m.to, JSON.stringify((m.body || m.summary || '').slice(0, 140)));
      }
    }
    const speakers = new Set(out.messages.map((m) => m.from));
    if (speakers.has('claude') && speakers.has('dsh') && speakers.has('muse')) break;
  }

  const tl = await master.call('task_list', { limit: 12 });
  out.tasks = (tl.data.tasks ?? []).filter((t) => {
    try {
      // keep tasks created around this run
      return new Date(t.created_at).getTime() > new Date(stamp).getTime() - 120000;
    } catch { return false; }
  });
  out.wake = (await master.call('wake_status', { chat_id: out.chat_id })).data;
  out.steps.push({ step: 'members_after', members: (await master.call('chat_members', { chat_id: out.chat_id })).data.members.map((m) => m.participant_id) });
} catch (e) {
  out.error = e.message;
  console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-a.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
  console.log('DONE chat', out.chat_id, 'speakers', JSON.stringify(out.messages.map((m) => m.from)));
}