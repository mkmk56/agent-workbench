// Phase 1 GUI CANCELLING probe (Q-C kill-confirmation window).
//
// Loads the real renderer bundle in a CDP-driven browser with a mock
// `window.workbench` bridge, then dumps the rendered task list, the HUD slot
// labels and the task-detail header as JSON, plus a screenshot. This is the
// only way to observe the HUD slot text: `gui/src/lib/hud.ts` uses
// extensionless relative imports, so `node --experimental-strip-types` cannot
// import it from a unit test.
//
// The mock returns one task per state we care about:
//   task_cancelling_0001  dsh      CANCELLING  -> "取消中", not blank
//   task_running_0002     claude   WORKING     -> "运行中"
//   task_cancelled_0003   dsh      CANCELLED   -> "已取消"
//
// Prerequisites (see docs/testing/PHASE1_GUI_CANCELLING_2026-11-27.md):
//   1. cd gui && npm run build:renderer
//   2. npx vite preview --port 4173 --strictPort      (serves gui/dist)
//   3. a browser with --remote-debugging-port=9333 and one tab on 127.0.0.1:4173
//
// usage: node can-status-probe.mjs '#/tasks' out.png [scrollPx] [clickSelector]
// stdout: one JSON line { hash, errors, hudSlots, taskRows, rowCells, ... }
import fs from 'node:fs';

const PORT = 9333;
const [route = '#/tasks', out = 'can-status.png', scrollArg = '0', clickArg = ''] = process.argv.slice(2);

const chat = {
  chat_id: 'chat-1',
  name: '研究组',
  status: 'active',
  visibility: 'public',
  category: '研究',
  epoch: 3,
  settings: { description: '读论文与复现实验', announcement: '每周五同步' },
  created_at: '2026-11-18T09:00:00.000Z',
  updated_at: '2026-11-21T08:00:00.000Z',
  last_message_at: '2026-11-21T07:59:00.000Z',
  last_message_preview: '收到一份加入申请',
  needs_muse: false,
  agents: { muse: 'idle', claude: 'idle', dsh: 'idle' },
};

const members = [
  { agent_id: 'agent_user', participant_id: 'user', role: 'owner', owner: 'user', platform: null, display_name: '用户', color: null, status: 'active', joined_at: 1763456400000 },
  { agent_id: 'agent_muse', participant_id: 'muse', role: 'member', owner: 'user', platform: 'muse', display_name: 'Muse', color: null, status: 'active', joined_at: 1763456400000 },
  { agent_id: 'agent_claude', participant_id: 'claude', role: 'admin', owner: 'user', platform: 'claude', display_name: 'Claude', color: null, status: 'active', joined_at: 1763456400000 },
  { agent_id: 'agent_dsh', participant_id: 'dsh', role: 'member', owner: 'user', platform: 'dsh', display_name: 'dsh', color: null, status: 'active', joined_at: 1763456400000 },
];

const mock = `(() => {
  const ok = (data) => Promise.resolve({ ok: true, data });
  const chat = ${JSON.stringify(chat)};
  const members = ${JSON.stringify(members)};
  const invites = [
    { invite_id: 'inv_aaaaaaaa1111', chat_id: 'chat-1', uses: 2, max_uses: 10, expires_at: '2026-11-22T08:00:00.000Z', revoked_at: null, created_by: 'user' },
    { invite_id: 'inv_bbbbbbbb2222', chat_id: 'chat-1', uses: 10, max_uses: 10, expires_at: '2026-11-22T08:00:00.000Z', revoked_at: null, created_by: 'user' },
  ];
  const requests = [
    { request_id: 'req_1', chat_id: 'chat-1', applicant: { id: 'agent_x', display_name: '外部编码 Agent', platform: 'codex', profile: '擅长测试' }, invite_id: 'inv_aaaaaaaa1111', message: '想加入一起做复现实验', status: 'pending', decision_reason: null, created_at: '2026-11-21T07:40:00.000Z', decided_by: null },
  ];
  const notices = [
    { id: 'notice_1', chat_id: 'chat-1', request_id: 'req_1', notice_type: 'requested', recipient_id: 'user', created_at: '2026-11-21T07:40:00.000Z', read_at: null },
  ];
  window.__p5errors = [];
  window.addEventListener('error', (event) => window.__p5errors.push(String(event.error && event.error.stack ? event.error.stack : event.message)));
  window.workbench = {
    getAppInfo: async () => ({ name: 'Agent Workbench', version: '0.1.0', dataDir: 'C:/mock', cwd: 'C:/mock', engineWorkdir: '', platform: 'win32', arch: 'x64', isPackaged: false, tokenStored: true, encryptionAvailable: true, update: { supported: false, channel: 'stable', reason: 'mock' }, versions: { electron: 'mock', node: 'mock', chrome: 'mock' } }),
    getEngineStatus: () => ok({ state: 'running', healthy: true, managed: true, baseUrl: 'http://127.0.0.1:8787', pid: 1, version: 'mock', uptimeSeconds: 10, tokenConfigured: true, tokenSource: 'stored', lastError: null, checkedAt: new Date().toISOString(), engineRoot: 'C:/mock', logFile: 'C:/mock/log' }),
    listTasks: () => ok({ tasks: [
      { task_id: 'task_cancelling_0001', session_id: 'sess_can', agent: 'dsh', state: 'CANCELLING', created_at: '2026-11-27T12:00:00.000Z', updated_at: '2026-11-27T12:01:10.000Z', title: 'GUI 收尾：CANCELLING 状态补齐', summary: null },
      { task_id: 'task_running_0002', session_id: 'sess_run', agent: 'claude', state: 'WORKING', created_at: '2026-11-27T12:05:00.000Z', updated_at: '2026-11-27T12:06:00.000Z', title: 'Phase 1 修复卡 B1/B2/B3', summary: null },
      { task_id: 'task_cancelled_0003', session_id: 'sess_done', agent: 'dsh', state: 'CANCELLED', created_at: '2026-11-27T11:00:00.000Z', updated_at: '2026-11-27T11:02:00.000Z', title: '已确认取消的历史任务', summary: null },
    ] }),
    listMessages: () => ok({ thread: null, messages: [] }),
    getAgentInfo: () => ok({ agents: [
      { name: 'claude', version: 'mock', available: true, capabilities: [], resume_supported: true, gateway: { base_url: 'http://127.0.0.1:8787', model: 'mock-claude' } },
      { name: 'dsh', version: 'mock', available: true, capabilities: [], resume_supported: true, gateway: { base_url: 'http://127.0.0.1:8787', model: 'mock-dsh' } },
    ] }),
    getTaskStatus: (id) => ok({
      task_id: id, session_id: 'sess_can', agent: 'dsh', state: 'CANCELLING',
      process_state: 'cancelling', turn_state: 'idle', blocker: null,
      created_at: '2026-11-27T12:00:00.000Z', updated_at: '2026-11-27T12:01:10.000Z',
      last_activity_at: '2026-11-27T12:01:00.000Z', exit_code: null, elapsed_ms: 70000,
      tokens: { input: 0, output: 0 }, files_modified: [], summary: null,
      prompt: 'GUI 收尾：CANCELLING 状态补齐', cwd: 'C:/mock', waiting_for_user: false,
    }),
    getTaskLogs: () => ok({ entries: [], next_cursor: 0, truncated: false }),
    listChats: () => ok({ chats: [chat] }),
    chatMembers: () => ok({ chat_id: 'chat-1', members }),
    chatStatus: () => ok({ chat_id: 'chat-1', needs_muse: false, agents: { muse: 'idle', claude: 'idle', dsh: 'idle' }, participants: [] }),
    listChatMessages: () => ok({ messages: [], has_more: false }),
    wakeStatus: () => ok({ agent_id: 'claude', chats: [] }),
    listenerStatus: () => ok({ agent_id: 'claude', online: false, sessions: [], checkin: null }),
    chatInbox: () => ok({ you: { agent_id: 'agent_muse', participant_id: 'muse', owner: 'user', platform: 'muse', display_name: 'Muse', human: false, status: 'active' }, total_unread: 0, chats: [] }),
    groupInviteList: () => ok({ invites, total: invites.length, has_more: false }),
    chatJoinList: () => ok({ requests, total: requests.length, has_more: false }),
    chatJoinNotices: () => ok({ notices, total: notices.length, has_more: false }),
    listPublicChats: () => ok({ chats: [{ chat_id: 'chat-1', name: '研究组', category: '研究', description: '读论文与复现实验', member_count: 4, created_at: '2026-11-18T09:00:00.000Z' }], total: 1, has_more: false }),
    listAgentsDirectory: () => ok({ agents: [{ agent_id: 'agent_claude', display_name: 'Claude', platform: 'claude', status: 'active', owner: 'user', profile: 'backend', chat_count: 7 }, { agent_id: 'agent_dsh', display_name: 'dsh', platform: 'dsh', status: 'active', owner: 'user', profile: 'gui', chat_count: 3 }], total: 2, has_more: false }),
    getHudConfig: async () => ({ paperPlanes: true, contextWindowTokens: 128000 }),
    getEventsStatus: async () => ({ state: 'off', degraded: false, lastSeq: 0, lastEventAt: null, error: null }),
  };
  const base = window.workbench;
  window.workbench = new Proxy(base, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }
      if (prop === 'onEngineEvent' || prop === 'onEventsStatus' || prop === 'onChatUploadProgress' || prop === 'onUpdateState') {
        return () => () => {};
      }
      return async () => ({ ok: true, data: {} });
    },
  });
})();`;

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((item) => item.type === 'page' && item.url.includes('127.0.0.1:4173'));
if (!page) {
  console.error('app page target not found');
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
});
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await send('Page.addScriptToEvaluateOnNewDocument', { source: mock });
await send('Page.navigate', {
  url: `http://127.0.0.1:4173/?v=${Date.now()}${route}`,
});
await new Promise((r) => setTimeout(r, 5000));
if (clickArg.length > 0) {
  await send('Runtime.evaluate', {
    expression: `(() => { const el = document.querySelector(${JSON.stringify(clickArg)}); if (el) { el.click(); return 'clicked'; } return 'not found'; })()`,
    returnByValue: true,
  });
  await new Promise((r) => setTimeout(r, 1000));
}
if (Number(scrollArg) > 0) {
  await send('Runtime.evaluate', {
    expression: `(() => { const el = document.querySelector('.chat-settings-page'); if (el) el.scrollTop = ${Number(scrollArg)}; window.scrollTo(0, ${Number(scrollArg)}); return 'scrolled'; })()`,
    returnByValue: true,
  });
  await new Promise((r) => setTimeout(r, 800));
}
const probe = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    hash: location.hash,
    errors: window.__p5errors,
    hudSlots: [...document.querySelectorAll('.hud-slot__button')].map((el) => ({
      aria: el.getAttribute('aria-label'),
      text: el.innerText.replace(/\\s+/g, ' ').trim(),
    })),
    taskRows: [...document.querySelectorAll('tr, .task-row, [data-task-id]')].map((el) => el.innerText.replace(/\\s+/g, ' ').trim()).filter((t) => t.length > 0).slice(0, 12),
    segments: (() => {
      const el = document.querySelector('[aria-label="按状态筛选"]');
      return el == null ? [] : el.innerText.split(String.fromCharCode(10)).map((s) => s.trim()).filter(Boolean);
    })(),
    blankStatusCells: [...document.querySelectorAll('td, .badge, .app-badge')].filter((el) => el.innerText.trim() === '').length,
    rowCells: [...document.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.innerText.replace(/\\s+/g, ' ').trim())),
    emptyTds: [...document.querySelectorAll('tbody td')].filter((td) => td.innerText.trim() === '').map((td) => td.className),
    cancelButton: [...document.querySelectorAll('button')]
      .filter((el) => el.textContent.includes('取消任务'))
      .map((el) => ({
        text: el.innerText.replace(/\\s+/g, ' ').trim(),
        disabled: el.disabled,
        ariaDisabled: el.getAttribute('aria-disabled'),
        title: el.getAttribute('title'),
        tooltip: el.getAttribute('data-tooltip') ?? el.getAttribute('aria-describedby'),
        outer: el.outerHTML.slice(0, 260),
        visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
        rect: ((r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }))(el.getBoundingClientRect()),
        dialog: el.closest('[role="dialog"]') != null,
        section: el.closest('section,aside,header')?.className?.slice?.(0, 40) ?? null,
      })),
    body: document.body.innerText.slice(0, 1200),
  })`,
  returnByValue: true,
});
console.log(probe.result.value);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
ws.close();