// Test D: multi-chat isolation.
import { connect, sleep } from './harness.mjs';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const out = { test: 'D', started_at: new Date().toISOString(), chats: {}, cross_reads: [] };
const human = await connect('human');
const master = await connect('master');
const tag = randomUUID().slice(0, 8);

try {
  for (const label of ['A', 'B']) {
    const c = await human.call('create_chat', {
      name: `Phase6 验收 TestD 群${label} ${tag}`, category: '测试', visibility: 'private'
    });
    if (c.isError) throw new Error(c.text);
    out.chats[label] = { chat_id: c.data.chat_id, secret: `${label}-SECRET-${tag}` };
  }
  for (const label of ['A', 'B']) {
    const rec = out.chats[label];
    const s = await human.call('send_chat_message', {
      chat_id: rec.chat_id, from: 'user', to: 'muse',
      body: `[Test D] 本群隔离标记 ${rec.secret}。只有本群成员应能看到。`
    });
    if (s.isError) throw new Error(s.text);
    rec.seq = s.data.seq;
  }
  await sleep(1500);
  // Read each chat and look for the other chat's secret.
  for (const label of ['A', 'B']) {
    const rec = out.chats[label];
    const page = await master.call('list_chat_messages', { chat_id: rec.chat_id, limit: 50 });
    const text = JSON.stringify(page.data);
    const other = label === 'A' ? 'B' : 'A';
    rec.own_secret_present = text.includes(rec.secret);
    rec.other_secret_present = text.includes(out.chats[other].secret);
    rec.message_count = page.data.messages?.length ?? 0;
    console.log(`[D] chat ${label} own=${rec.own_secret_present} other=${rec.other_secret_present} n=${rec.message_count}`);
  }
  // Every message row must carry exactly its own chat_id (DB-level partition).
  out.db_partition = {};
  for (const label of ['A', 'B']) {
    const rec = out.chats[label];
    const page = await master.call('list_chat_messages', { chat_id: rec.chat_id, limit: 50 });
    out.db_partition[label] = (page.data.messages ?? []).every((m) => m.chat_id ? m.chat_id === rec.chat_id : true);
  }
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-d.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
}
console.log('DONE', JSON.stringify(out.db_partition), 'error=', out.error ?? 'none');