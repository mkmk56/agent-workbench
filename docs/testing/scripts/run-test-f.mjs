// Test F: one shared PDF, three agents read it independently.
import { connect, sleep } from './harness.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const out = { test: 'F', started_at: new Date().toISOString(), chat_id: null, marker: 'AURORA-P6-819', file: null, replies: [] };
const human = await connect('human');
const master = await connect('master');

try {
  const created = await human.call('create_chat', {
    name: `Phase6 验收 TestF 共享附件 ${new Date().toISOString().slice(11, 19)}`, category: '测试', visibility: 'private'
  });
  if (created.isError) throw new Error(created.text);
  out.chat_id = created.data.chat_id;
  const buf = readFileSync(new URL('./test-f.pdf', import.meta.url));
  const init = await master.call('upload_chat_file_init', {
    chat_id: out.chat_id, name: 'phase6-shared-attachment.pdf', size: buf.length, mime: 'application/pdf'
  });
  if (init.isError) throw new Error(init.text);
  const uploadId = init.data.upload_id;
  const chunk = await master.call('upload_chat_file_chunk', {
    upload_id: uploadId, index: 0, data: buf.toString('base64')
  });
  if (chunk.isError) throw new Error(chunk.text);
  const done = await master.call('upload_chat_file_complete', { upload_id: uploadId });
  if (done.isError) throw new Error(done.text);
  out.file = done.data;
  console.log('[F] uploaded file_id', done.data.file_id, 'parse', JSON.stringify(done.data.parse));

  const body = '[Phase 6 验收 · Test F] 群共享附件 phase6-shared-attachment.pdf 已上传（file_id 在上方消息的 files 里）。'
    + ' @Claude @dsh @Muse 请三位各自独立读取这个 PDF，然后各发一条消息回答：MARKER、项目代号、批准预算、交付截止日期。'
    + ' 读取步骤：先 list_chat_messages 标记已读，再 read_chat_file(file_id)，再用 send_chat_message 回复。不要替别人回答。';
  const sent = await human.call('send_chat_message', {
    chat_id: out.chat_id, from: 'user', to: 'muse', mentions: ['claude', 'dsh', 'muse'], files: [done.data.file_id], body
  });
  if (sent.isError) throw new Error(sent.text);
  console.log('[F] request seq', sent.data.seq);

  const deadline = Date.now() + 330_000;
  let last = sent.data.seq;
  while (Date.now() < deadline) {
    await sleep(5000);
    const page = await master.call('list_chat_messages', { chat_id: out.chat_id, after_seq: last, limit: 100 });
    for (const m of page.data.messages ?? []) {
      last = Math.max(last, m.seq);
      const text = m.body || m.summary || '';
      const rec = { seq: m.seq, from: m.from, task_id: m.task_id ?? null, has_marker: text.includes(out.marker), has_budget: /4\.8\s*million/i.test(text), text: text.slice(0, 400) };
      out.replies.push(rec);
      console.log('[F] MSG', m.seq, m.from, 'marker=', rec.has_marker, 'budget=', rec.has_budget, JSON.stringify(text.slice(0, 120)));
    }
    const speakers = new Set(out.replies.map((r) => r.from));
    if (speakers.has('claude') && speakers.has('dsh') && speakers.has('muse')) break;
  }
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  writeFileSync(new URL('./evidence-test-f.json', import.meta.url), JSON.stringify(out, null, 2));
  await human.close(); await master.close();
}
console.log('DONE replies=', JSON.stringify(out.replies.map((r) => ({ from: r.from, marker: r.has_marker }))), 'error=', out.error ?? 'none');