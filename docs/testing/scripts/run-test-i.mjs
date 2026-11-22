// Test I: GUI integrity via CDP against the running installed app.
import { connect, sleep } from './harness.mjs';
import { getPageTarget, cdpConnect } from './cdp.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';

const shotDir = 'C:/Claude/agent-workbench/docs/testing/screenshots';
mkdirSync(shotDir, { recursive: true });
const out = { test: 'I', started_at: new Date().toISOString(), cases: [], screenshots: [] };
const master = await connect('master');
const target = await getPageTarget();
const c = await cdpConnect(target.webSocketDebuggerUrl);
// Optional viewport override for CI/small windows: below 1080px the sidebar is
// designed to auto-collapse, which makes I4/I5/I6/I10 measure breakpoint
// behavior instead of persistence. Set PHASE6_VIEWPORT=1440x900 to pin a wide
// viewport without resizing the actual Electron window.
const viewport = process.env.PHASE6_VIEWPORT;
if (viewport) {
  const [width, height] = viewport.split('x').map(Number);
  if (width > 0 && height > 0) {
    await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
  }
}
await c.send('Page.enable');
await c.send('DOM.enable');

const ck = (id, ok, detail) => { out.cases.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`); };
const shot = async (name) => {
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  const path = `${shotDir}/${name}.png`;
  writeFileSync(path, Buffer.from(r.result.data, 'base64'));
  out.screenshots.push(path);
};
const clickText = (re) => c.evalJs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>${re}.test((b.textContent||'').trim())||${re}.test(b.getAttribute('aria-label')||'')); if(!b) return false; b.click(); return true;})()`);
const clickAria = (re) => c.evalJs(`(()=>{const b=[...document.querySelectorAll('button[aria-label]')].find(b=>${re}.test(b.getAttribute('aria-label'))); if(!b) return false; b.click(); return true;})()`);
const setTextarea = (v) => c.evalJs(`(()=>{const ta=document.querySelector('textarea.chat-composer__input'); if(!ta) return false; const set=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set; set.call(ta, ${JSON.stringify(v)}); ta.dispatchEvent(new Event('input',{bubbles:true})); ta.focus(); return true;})()`);
const setInput = (sel, v) => c.evalJs(`(()=>{const i=document.querySelector(${JSON.stringify(sel)}); if(!i) return false; const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);

try {
  // --- I1: history load on the Test F chat (attachment + 3 agents + 5 messages)
  const fChat = '66c47d1c-f4f7-4659-a7aa-df4e515b7d73';
  await c.evalJs(`location.hash='#/chats/${fChat}'`);
  await sleep(1800);
  const hist = await c.evalJs(`(()=>{const body=document.body.innerText||''; return {marker:body.includes('AURORA-P6-819'),file:body.includes('phase6-shared-attachment.pdf'),bubbles:[...document.querySelectorAll('.chat-msg')].length,composer:!!document.querySelector('textarea.chat-composer__input'),hash:location.hash};})()`);
  ck('I1-history-load', hist.marker && hist.file && hist.composer, JSON.stringify(hist));
  await shot('phase6-test-i-01-history');

  // --- I2: quote a message
  await c.evalJs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>(b.textContent||'').trim()==='回复'); b&&b.click();})()`);
  await sleep(500);
  const quote = await c.evalJs(`(()=>{const r=document.querySelector('.chat-composer__reply'); return {visible:!!r,txt:r?(r.innerText||'').slice(0,80):null,clear:!!document.querySelector('.chat-composer__reply-clear')};})()`);
  ck('I2-quote-message', quote.visible && quote.clear && quote.txt.length > 5, JSON.stringify(quote));
  await shot('phase6-test-i-02-quote');
  await c.evalJs(`(()=>{const b=document.querySelector('.chat-composer__reply-clear'); b&&b.click();})()`);

  // --- I3: @member menu
  await setTextarea('@');
  await sleep(500);
  const mention = await c.evalJs(`(()=>{const menu=document.querySelector('ul.chat-composer__mentions'); return {open:!!menu,items:menu?[...menu.querySelectorAll('button')].map(b=>(b.textContent||'').trim()):[]};})()`);
  // The composer mention item listens on mousedown, not click.
  const picked = await c.evalJs(`(()=>{const b=[...document.querySelectorAll('button.chat-mention-item')].find(b=>/@dsh/.test(b.textContent||'')); if(!b)return false; b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); return true;})()`);
  await sleep(300);
  const mentionValue = await c.evalJs(`document.querySelector('textarea.chat-composer__input')?.value || ''`);
  ck('I3-mention-member', mention.open && mention.items.length === 3 && picked && /@dsh/i.test(mentionValue), JSON.stringify({ ...mention, picked, value: mentionValue }));
  await shot('phase6-test-i-03-mention');
  await setTextarea('');

  // --- I4: sidebar collapse + reload persistence
  await clickAria(/收起会话列表/);
  await sleep(600);
  const collapsed = await c.evalJs(`(()=>({w:document.querySelector('aside.chat-sidebar')?.getBoundingClientRect().width,ls:localStorage.getItem('agent-workbench.chatSidebar'),expand:!![...document.querySelectorAll('button[aria-label]')].find(b=>/展开会话列表/.test(b.getAttribute('aria-label')))}))()`);
  await c.send('Page.reload', { ignoreCache: false }); await sleep(2200);
  const collapsedAfter = await c.evalJs(`(()=>({w:document.querySelector('aside.chat-sidebar')?.getBoundingClientRect().width,ls:localStorage.getItem('agent-workbench.chatSidebar'),cls:document.querySelector('aside.chat-sidebar')?.className}))()`);
  ck('I4-sidebar-collapse-persist', collapsed.w < 40 && /"collapsed":true/.test(collapsed.ls) && collapsedAfter.w < 40 && /"collapsed":true/.test(collapsedAfter.ls), JSON.stringify({ collapsed, collapsedAfter }));
  await shot('phase6-test-i-04-collapsed');

  // --- I5: expand + keyboard resize + reload persistence
  await clickAria(/展开会话列表/);
  await sleep(600);
  await c.evalJs(`(()=>{const s=document.querySelector('.chat-sidebar__splitter'); s&&s.focus();})()`);
  // Home resets to the default width, so the ArrowRight nudge is observable even
  // when the previous run left the sidebar at its maximum.
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
  await sleep(300);
  const before = await c.evalJs(`document.querySelector('aside.chat-sidebar').getBoundingClientRect().width`);
  for (let i = 0; i < 8; i++) {
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
    await sleep(70);
  }
  await sleep(400);
  const after = await c.evalJs(`(()=>({w:document.querySelector('aside.chat-sidebar').getBoundingClientRect().width,ls:localStorage.getItem('agent-workbench.chatSidebar')}))()`);
  await c.send('Page.reload', { ignoreCache: false }); await sleep(2200);
  const afterReload = await c.evalJs(`(()=>({w:document.querySelector('aside.chat-sidebar').getBoundingClientRect().width,ls:localStorage.getItem('agent-workbench.chatSidebar')}))()`);
  ck('I5-width-resize-persist', after.w > before + 20 && Math.abs(afterReload.w - after.w) <= 2, JSON.stringify({ before, after, afterReload }));
  await shot('phase6-test-i-05-resized');

  // --- I6: create chat through the GUI form
  const name = `Phase6 验收 TestI UI ${new Date().toISOString().slice(11, 19)}`;
  await clickText(/^新建会话$/);
  await sleep(700);
  await setInput('input[aria-label="群聊名称"]', name);
  await clickText(/^创建$/);
  await sleep(1800);
  const created = await c.evalJs(`(()=>({hash:location.hash,body:(document.body.innerText||'').slice(0,200),hasName:(document.body.innerText||'').includes(${JSON.stringify(name)}),composer:!!document.querySelector('textarea.chat-composer__input')}))()`);
  const newChatId = (created.hash.match(/chats\/([0-9a-f-]+)/) || [])[1] || null;
  out.new_chat_id = newChatId;
  ck('I6-create-chat', !!newChatId && created.hasName && created.composer, JSON.stringify({ ...created, newChatId }));
  await shot('phase6-test-i-06-created');

  // --- I7: file upload through the composer file input
  const doc = await c.send('DOM.getDocument', { depth: -1 });
  const node = await c.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: 'input[type=file]' });
  const beforeFiles = newChatId ? (await master.call('list_chat_files', { chat_id: newChatId })).data.files?.length ?? 0 : 0;
  await c.send('DOM.setFileInputFiles', { files: ['C:\\Claude\\agent-workbench\\workspace\\acceptance\\test-f.pdf'], nodeId: node.result.nodeId });
  let afterFiles = beforeFiles; let fileList = [];
  for (let i = 0; i < 12 && afterFiles < beforeFiles + 1; i++) {
    await sleep(1000);
    fileList = newChatId ? (await master.call('list_chat_files', { chat_id: newChatId })).data.files ?? [] : [];
    afterFiles = fileList.length;
  }
  const uploadUi = await c.evalJs(`(document.body.innerText||'').includes('test-f.pdf')`);
  ck('I7-file-upload', uploadUi && afterFiles === beforeFiles + 1, JSON.stringify({ uploadUi, beforeFiles, afterFiles, names: fileList.map((f) => f.original_name) }));
  await shot('phase6-test-i-07-upload');

  // --- I8: send a message from the composer
  await setTextarea('Phase6 UI 验收：composer 发送自检消息');
  await sleep(300);
  const sentClick = await clickAria(/^发送$/);
  await sleep(2500);
  const sentSeen = await c.evalJs(`(document.body.innerText||'').includes('composer 发送自检消息')`);
  ck('I8-composer-send', sentClick && sentSeen, JSON.stringify({ sentClick, sentSeen }));
  await shot('phase6-test-i-08-sent');

  // --- I9: agent status panel
  await c.evalJs(`location.hash='#/chats/${fChat}'`); await sleep(1600);
  const panel = await c.evalJs(`(()=>{const p=document.querySelector('.chat-presence'); const items=[...document.querySelectorAll('.chat-presence__item')]; return {text:p?p.innerText:'',items:items.map(li=>({cls:li.className,title:li.getAttribute('title'),dot:li.querySelector('.chat-presence__online-dot')?.className||null}))};})()`);
  const namesOk = /Muse/.test(panel.text) && /Claude/.test(panel.text) && /dsh/.test(panel.text);
  ck('I9-agent-status', namesOk && panel.items.length >= 4, JSON.stringify(panel).slice(0, 400));
  const museItem = panel.items.find((i) => /item--muse/.test(i.cls));
  const museOnline = await c.evalJs(`(()=>{const li=document.querySelector('.chat-presence__item--muse'); return {title:li?.getAttribute('title')||null,dot:li?.querySelector('.chat-presence__online-dot')?.className||null};})()`);
  ck('I9b-muse-online-consistency', !(/状态未知|--off/.test(JSON.stringify(museOnline))), `engine says online; UI=${JSON.stringify(museOnline)}`);
  await shot('phase6-test-i-09-status');

  // --- I10: reload restores route + layout
  await c.send('Page.reload', { ignoreCache: false }); await sleep(2500);
  const restored = await c.evalJs(`(()=>({hash:location.hash,composer:!!document.querySelector('textarea.chat-composer__input'),w:document.querySelector('aside.chat-sidebar')?.getBoundingClientRect().width,ls:localStorage.getItem('agent-workbench.chatSidebar')}))()`);
  ck('I10-reload-layout-restore', restored.hash.includes(fChat) && restored.composer && Math.abs(restored.w - after.w) <= 2, JSON.stringify(restored));
  await shot('phase6-test-i-10-restored');
} catch (e) {
  out.error = e.message; console.error('ERROR', e.message);
} finally {
  writeFileSync('C:/Claude/agent-workbench/workspace/acceptance/evidence-test-i.json', JSON.stringify(out, null, 2));
  c.close(); await master.close();
}
console.log('DONE pass=', out.cases.filter((x) => x.ok).length, '/', out.cases.length, 'error=', out.error ?? 'none');