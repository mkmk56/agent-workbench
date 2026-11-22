// Test E: agent offline recovery using the wake switch (no process kill).
import { connect, sleep } from './harness.mjs';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

const out = { test: 'E', started_at: new Date().toISOString(), chat_id: null, steps: [] };
const human = await connect('human');
const master = await connect('master');
const db = new DatabaseSync(new URL('../../data/workbench.db', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);

function dshState(chatId) {
  const part = db.prepare('select last_read_seq from chat_participants where chat_id=? and participant_id=?').get(chatId, 'dsh');
  const last = db.prepare('select max(seq) m from messages where chat_id=?').get(chatId)?.m ?? 0;
  const unread = db.prepare('select count(*) c from messages where chat_id=? and seq>? and from_agent != ? and kind != ?')
    .get(chatId, part?.last_read_seq ?? 0, 'dsh', 'system')?.c ?? 0;
  const tasks = q('select t.id,t.state,t.created_at,t.updated_at from tasks t join chat_tasks ct on ct.task_id=t.id where ct.chat_id=? and t.agent=? order by t.created_at', chatId, 'dsh');
  const wakes = q('select id,seq,kind,status,delivery_task_id,created_at,updated_at from wake_events where chat_id=? and agent_id=? order by seq', chatId, 'agent_dsh');
  return { last_read_seq: part?.last_read_seq ?? null, last_seq: last, unread, tasks, wakes };
}

try {
  const created = await human.call('create_chat', {
    name: `Phase6 验收 TestE 离线恢复 ${new Date().toISOString().slice(11, 19)}`, category: '测试', visibility: 'private'
  });
  if (created.isError) throw new Error(created.text);
  out.chat_id = created.data.chat_id;
  const added = await master.call('chat_add_member', { chat_id: out.chat_id, agent_id: 'dsh' });
  out.steps.push({ step: 'add_member', ok: !added.isError });
  const off = await master.call('wake_disable', { chat_id: out.chat_id, agent_id: 'dsh' });
  out.steps.push({ step: 'wake_disable', ok: !off.isError, data: off.data });
  console.log('chat', out.chat_id, 'dsh wake disabled:', off.isError ? off.text : JSON.stringify(off.data));

  const m1 = await human.call('send_chat_message', {
    chat_id: out.chat_id, from: 'user', to: 'muse', mentions: ['dsh'],
    body: '[Test E · offline] @dsh 这条消息发出时你处于暂停状态。请记住标记 OFFLINE-PROBE-1，恢复后确认收到。'
  });
  if (m1.isError) throw new Error(m1.text);
  out.msg1_seq = m1.data.seq;
  console.log('msg1 seq', m1.data.seq);
  await sleep(12000);
  const during = dshState(out.chat_id);
  out.during_offline = during;
  console.log('OFFLINE state', JSON.stringify({ last_read: during.last_read_seq, last: during.last_seq, unread: during.unread, tasks: during.tasks.length, wakes: during.wakes.map((w) => w.status) }));

  const on = await master.call('wake_enable', { chat_id: out.chat_id, agent_id: 'dsh' });
  out.steps.push({ step: 'wake_enable', ok: !on.isError, data: on.data });

  const m2 = await human.call('send_chat_message', {
    chat_id: out.chat_id, from: 'user', to: 'muse', mentions: ['dsh'],
    body: '[Test E · recovered] @dsh 你已恢复。请确认你是否看到了 OFFLINE-PROBE-1，并只回复一条。'
  });
  if (m2.isError) throw new Error(m2.text);
  out.msg2_seq = m2.data.seq;
  console.log('msg2 seq', m2.data.seq);

  const deadline = Date.now() + 210_000;
  let replied = false;
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: out.chat_id, after_seq: out.msg2_seq, limit: 100 });
    for (const m of page.data.messages ?? []) {
      if (m.from === 'dsh') {
        out.reply = { seq: m.seq, task_id: m.task_id ?? null, body: (m.body || m.summary || '').slice(0, 300), created_at: m.created_at };
        console.log('DSH REPLY', m.seq, JSON.stringify((m.body || m.summary || '').slice(0, 160)));
        replied = true;
      }
    }
    if (replied) break;
  }
  await sleep(4000);
  const after = dshState(out.chat_id);
  out.after_recovery = after;
  console.log('AFTER state', JSON.stringify({ last_read: after.last_read_seq, last: after.last_seq, unread: after.unread, tasks: after.tasks.map((t) => t.state), wakes: after.wakes.map((w) => w.status) }));
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-e.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
}
console.log('DONE', JSON.stringify({ during: out.during_offline && { unread: out.during_offline.unread, tasks: out.during_offline.tasks.length }, after: out.after_recovery && { unread: out.after_recovery.unread, tasks: out.after_recovery.tasks.length }, reply: out.reply?.seq ?? null, error: out.error ?? null }));