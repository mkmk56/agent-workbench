// Test H: concurrency, ordering, dedupe, SSE push, queue + DB consistency.
import { connect, secrets, sleep } from './harness.mjs';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

const out = { test: 'H', started_at: new Date().toISOString(), cases: [], sse: { received: 0, lattices: [] } };
const human = await connect('human');
const master = await connect('master');
const db = new DatabaseSync(new URL('../../data/workbench.db', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), { readOnly: true });
const ck = (id, ok, detail) => { out.cases.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`); };

// SSE subscriber (master scope = all chats).
const envelopes = [];
const controller = new AbortController();
const sseReady = (async () => {
  const res = await fetch('http://127.0.0.1:8080/events', {
    headers: { authorization: `Bearer ${secrets.master}`, accept: 'text/event-stream' },
    signal: controller.signal
  });
  if (res.status !== 200) throw new Error('SSE status ' + res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          try {
            const env = JSON.parse(dataLine.slice(5).trim());
            envelopes.push({ ...env, received_at: Date.now() });
            out.sse.received = envelopes.length;
          } catch { /* heartbeat / retry */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return true;
})();

try {
  await sseReady;
  await sleep(500);
  const chatId = (await human.call('create_chat', { name: `Phase6 验收 TestH 并发 ${new Date().toISOString().slice(11, 19)}`, category: '测试', visibility: 'private' })).data.chat_id;
  out.chat_id = chatId;
  const startMax = db.prepare('select max(seq) m from messages where chat_id=?').get(chatId)?.m ?? 0;

  // Phase 1: 12 rapid ordered user messages.
  const sent = [];
  for (let i = 1; i <= 12; i++) {
    const r = await human.call('send_chat_message', {
      chat_id: chatId, from: 'user', to: 'muse',
      body: `[H-order] marker H-${String(i).padStart(2, '0')}`,
      client_msg_id: `h-order-${i}`
    });
    sent.push({ i, seq: r.data?.seq, at: Date.now(), err: r.isError ? r.text : null });
  }
  const seqs = sent.map((s) => s.seq);
  ck('H1-order-contiguous', seqs.every((s, i) => s === startMax + i + 1), `seqs=${seqs.join(',')}`);
  const bodies = (await master.call('list_chat_messages', { chat_id: chatId, limit: 100 })).data.messages;
  const ordered = bodies.filter((m) => /H-order/.test(m.body || '')).map((m) => (m.body.match(/H-\d\d/) || [])[0]);
  ck('H2-order-preserved', ordered.join(',') === Array.from({ length: 12 }, (_, i) => `H-${String(i + 1).padStart(2, '0')}`).join(','), ordered.join(','));

  // Phase 1b: 5 concurrent duplicate submissions with one client_msg_id.
  const dupKey = 'h-dup-' + Date.now();
  const dupResults = await Promise.all(Array.from({ length: 5 }, () => human.call('send_chat_message', {
    chat_id: chatId, from: 'user', to: 'muse', body: '[H-dedupe] concurrent duplicate', client_msg_id: dupKey
  })));
  const dupRows = db.prepare('select count(*) c from messages where chat_id=? and client_msg_id=?').get(chatId, dupKey).c;
  const okCount = dupResults.filter((r) => !r.isError).length;
  ck('H3-concurrent-dedupe', dupRows === 1 && okCount === 5, `rows=${dupRows} accepted_calls=${okCount} results=${JSON.stringify(dupResults.map((r) => r.data?.deduplicated ?? (r.isError ? 'ERR' : 'new')))}`);

  // Phase 2: one request wakes claude + dsh concurrently.
  const wakeMsg = await human.call('send_chat_message', {
    chat_id: chatId, from: 'user', to: 'muse', mentions: ['claude', 'dsh'],
    body: '[H-concurrency] @Claude @dsh 请各自只回复一条：H-CONC-OK 加上你的身份。先 list_chat_messages 标记已读再用 send_chat_message 发送。'
  });
  out.wake_seq = wakeMsg.data?.seq;
  const deadline = Date.now() + 240_000;
  let sawC = false, sawD = false;
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: chatId, after_seq: out.wake_seq, limit: 100 });
    for (const m of page.data.messages ?? []) {
      if (m.from === 'claude' && /H-CONC-OK/.test(m.body || '')) sawC = true;
      if (m.from === 'dsh' && /H-CONC-OK/.test(m.body || '')) sawD = true;
    }
    if (sawC && sawD) break;
  }
  ck('H4-both-agents-answered', sawC && sawD, `claude=${sawC} dsh=${sawD}`);

  const tasks = db.prepare('select t.agent,t.state,t.created_at,t.updated_at from tasks t join chat_tasks ct on ct.task_id=t.id where ct.chat_id=? order by t.created_at').all(chatId);
  out.tasks = tasks;
  ck('H5-queue-stable', tasks.length === 2 && tasks.every((t) => t.state === 'COMPLETED'), JSON.stringify(tasks));
  const concurrent = tasks.length === 2 && Math.abs(Date.parse(tasks[0].created_at) - Date.parse(tasks[1].created_at)) < 2000;
  ck('H6-concurrent-dispatch', concurrent, `created_at delta ms=${tasks.length === 2 ? Math.abs(Date.parse(tasks[0].created_at) - Date.parse(tasks[1].created_at)) : 'n/a'}`);

  // Phase 3: SSE delivery latency for the wake event.
  const ev = envelopes.find((e) => e.chat_id === chatId && Number(e.message_seq) === out.wake_seq);
  const msgRow = db.prepare('select created_at from messages where chat_id=? and seq=?').get(chatId, out.wake_seq);
  const latency = ev && msgRow ? ev.received_at - Date.parse(msgRow.created_at) : null;
  out.sse.latency_ms = latency;
  ck('H7-sse-realtime', ev != null && latency != null && latency < 5000, `envelope=${ev ? ev.kind + '/' + ev.agent_id : 'missing'} latency_ms=${latency}`);

  // Phase 4: DB consistency.
  const msgCount = db.prepare('select count(*) c from messages where chat_id=?').get(chatId).c;
  const seqList = db.prepare('select seq from messages where chat_id=? order by seq').all(chatId).map((r) => r.seq);
  const contiguous = seqList.every((s, i) => s === i + 1);
  const dead = db.prepare("select count(*) c from chat_deliveries cd join messages m on m.id=cd.message_id where m.chat_id=? and (cd.dead_lettered_at is not null or cd.status='failed')").get(chatId).c;
  const pending = db.prepare("select count(*) c from wake_events where chat_id=? and status='pending' and agent_id in ('agent_claude','agent_dsh')").get(chatId).c;
  ck('H8-db-consistent', contiguous && dead === 0 && pending === 0, `messages=${msgCount} seq_contiguous=${contiguous} dead_letter=${dead} pending_agent_wakes=${pending}`);
  out.message_count = msgCount;
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  controller.abort();
  writeFileSync(new URL('./evidence-test-h.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
}
console.log('DONE pass=', out.cases.filter((c) => c.ok).length, '/', out.cases.length, 'sse_received=', out.sse.received, 'error=', out.error ?? 'none');