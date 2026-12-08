import { isMaster } from './auth.js';

// Phase P.4 (ADR-0001 D6 Track 2): Lightweight iPhone / mobile Web H5 entry.
//
// Reuses the engine's existing Tailscale / Cloudflare HTTPS listener and
// Bearer token auth. Only human/master operator tokens may call `/mobile/api/*`
// so an agent token can never escalate via the mobile routes.

export const MOBILE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<title>Agent Workbench · Mobile</title>
<style>
  :root { color-scheme: dark; --bg:#090a0b; --card:#141619; --border:#262a30; --text:#eef1f4; --muted:#8f98a3; --accent:#4e8a7e; --danger:#c95a5a; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif; background:var(--bg); color:var(--text); display:flex; flex-direction:column; height:100dvh; }
  header { padding:10px 14px; border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; gap:8px; background:var(--card); }
  select, input, textarea, button { font:inherit; color:var(--text); background:#1b1e23; border:1px solid var(--border); border-radius:10px; padding:8px 10px; }
  button { cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }
  button.danger { background:var(--danger); border-color:var(--danger); color:#fff; font-weight:600; }
  .bar { padding:8px 12px; border-bottom:1px solid var(--border); display:flex; gap:6px; flex-wrap:wrap; align-items:center; font-size:13px; }
  .chip { padding:4px 10px; border-radius:999px; border:1px solid var(--border); background:#141619; font-size:12px; }
  .chip.active { border-color:var(--accent); background:rgba(78,138,126,0.22); }
  main { flex:1; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:10px; }
  .msg { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:10px 12px; }
  .msg.mine { border-color:var(--accent); }
  .meta { font-size:12px; color:var(--muted); display:flex; justify-content:space-between; margin-bottom:4px; }
  .relay { color:#d8a657; font-size:11px; margin-left:6px; }
  .plan { background:#181c22; border:1px solid #355c54; border-radius:12px; padding:10px 12px; }
  footer { padding:10px 12px calc(10px + env(safe-area-inset-bottom)); border-top:1px solid var(--border); background:var(--card); display:flex; flex-direction:column; gap:8px; }
  .row { display:flex; gap:8px; }
  .row textarea { flex:1; resize:none; min-height:42px; max-height:110px; }
  .hidden { display:none !important; }
  #loginBox { padding:24px 16px; display:flex; flex-direction:column; gap:12px; max-width:420px; margin:auto; }
</style>
</head>
<body>
<div id="loginBox">
  <h2 style="margin:0">Agent Workbench · iPhone</h2>
  <div style="color:var(--muted);font-size:13px">输入你的操作员 Token（Human / Master），即可直接平权发言、切三模式、确认计划与一键打断。</div>
  <input id="tokenInput" type="password" placeholder="Bearer Token" />
  <button class="primary" id="saveTokenBtn">连接引擎</button>
  <div id="loginErr" style="color:var(--danger);font-size:13px"></div>
</div>
<div id="app" class="hidden" style="display:flex;flex-direction:column;height:100dvh">
  <header>
    <select id="chatSelect" style="flex:1"></select>
    <button id="refreshBtn">刷新</button>
    <button id="logoutBtn">退出</button>
  </header>
  <div class="bar" id="modeBar">
    <span style="color:var(--muted)">模式:</span>
    <button class="chip active" data-mode="parallel">并行</button>
    <button class="chip" data-mode="discussion">讨论</button>
    <button class="chip" data-mode="exchange">互聊</button>
    <button class="chip" data-mode="chat">仅留言</button>
    <button class="danger hidden" id="interruptBtn" style="margin-left:auto">插话/暂停</button>
  </div>
  <main id="stream"></main>
  <footer>
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <button class="chip" data-mention="@claude">@claude</button>
      <button class="chip" data-mention="@dsh">@dsh</button>
      <button class="chip" data-mention="@agy">@agy</button>
      <button class="chip" data-mention="@muse">@muse</button>
    </div>
    <div class="row">
      <textarea id="draft" placeholder="直接以你本人身份发言，或 @ 成员..."></textarea>
      <button class="primary" id="sendBtn">发送</button>
    </div>
  </footer>
</div>
<script>
const KEY = 'aw_mobile_token';
let token = localStorage.getItem(KEY) || '';
let currentChat = '';
let mode = 'parallel';

const $ = (id) => document.getElementById(id);
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function showApp(ok) {
  $('loginBox').classList.toggle('hidden', ok);
  $('app').classList.toggle('hidden', !ok);
}
async function loadChats() {
  const data = await api('/mobile/api/chats');
  const sel = $('chatSelect');
  sel.innerHTML = '';
  for (const c of (data.chats || [])) {
    const opt = document.createElement('option');
    opt.value = c.chat_id;
    opt.textContent = c.name || c.chat_id;
    sel.appendChild(opt);
  }
  if (!currentChat && data.chats?.length) currentChat = data.chats[0].chat_id;
  sel.value = currentChat;
  if (currentChat) await loadState();
}
async function loadState() {
  if (!currentChat) return;
  const data = await api('/mobile/api/chats/' + encodeURIComponent(currentChat) + '/state');
  const running = data.conversation && data.conversation.status === 'running';
  $('interruptBtn').classList.toggle('hidden', !running);
  const el = $('stream');
  el.innerHTML = '';
  for (const p of (data.plans || [])) {
    if (p.state !== 'validated') continue;
    const card = document.createElement('div');
    card.className = 'plan';
    card.innerHTML = '<div class="meta"><strong>PlanDraft · ' + (p.name || p.plan_id) + '</strong><span>' + (p.tasks?.length || 0) + ' 任务</span></div>';
    const btn = document.createElement('button');
    btn.className = 'primary';
    btn.textContent = '确认并落地执行';
    btn.onclick = async () => { btn.disabled = true; await api('/mobile/api/plans/' + encodeURIComponent(p.plan_id) + '/confirm', { method: 'POST' }); await loadState(); };
    card.appendChild(btn);
    el.appendChild(card);
  }
  for (const m of (data.messages || [])) {
    const div = document.createElement('div');
    div.className = 'msg' + (m.from === 'user' ? ' mine' : '');
    const relay = m.relay_for === 'human' ? '<span class="relay">[经 Muse 代人类转达]</span>' : '';
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = '<span>' + (m.from || 'unknown') + relay + '</span><span>#' + (m.seq ?? '') + '</span>';
    const body = document.createElement('div');
    body.style.whiteSpace = 'pre-wrap';
    body.textContent = m.summary || m.body || '';
    div.append(meta, body);
    el.appendChild(div);
  }
  el.scrollTop = el.scrollHeight;
}
$('saveTokenBtn').onclick = async () => {
  token = $('tokenInput').value.trim();
  $('loginErr').textContent = '';
  try {
    await loadChats();
    localStorage.setItem(KEY, token);
    showApp(true);
  } catch (e) { $('loginErr').textContent = e.message; }
};
$('logoutBtn').onclick = () => { localStorage.removeItem(KEY); token = ''; showApp(false); };
$('refreshBtn').onclick = () => loadState();
$('chatSelect').onchange = (e) => { currentChat = e.target.value; loadState(); };
document.querySelectorAll('#modeBar .chip').forEach((b) => {
  b.onclick = () => {
    mode = b.dataset.mode;
    document.querySelectorAll('#modeBar .chip').forEach((x) => x.classList.toggle('active', x === b));
  };
});
document.querySelectorAll('footer .chip').forEach((b) => {
  b.onclick = () => { $('draft').value = ($('draft').value + ' ' + b.dataset.mention + ' ').trimStart(); $('draft').focus(); };
});
$('interruptBtn').onclick = async () => {
  await api('/mobile/api/chats/' + encodeURIComponent(currentChat) + '/interrupt', { method: 'POST', body: JSON.stringify({ reason: 'mobile_interrupt' }) });
  await loadState();
};
$('sendBtn').onclick = async () => {
  const text = $('draft').value.trim();
  if (!text || !currentChat) return;
  $('sendBtn').disabled = true;
  try {
    await api('/mobile/api/chats/' + encodeURIComponent(currentChat) + '/send', { method: 'POST', body: JSON.stringify({ body: text, mode }) });
    $('draft').value = '';
    await loadState();
  } finally { $('sendBtn').disabled = false; }
};
// Try Cloudflare Access session (or saved Bearer token) automatically on load.
loadChats().then(() => showApp(true)).catch(() => showApp(false));
</script>
</body>
</html>`;

export function isMobileOperator(auth) {
  return Boolean(auth) && (isMaster(auth) || auth.role === 'human');
}

function isLoopbackAddress(addr) {
  const ip = String(addr || '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Phase P.4: accept Cloudflare Access authenticated operator requests on
// `/mobile/api/*` ONLY when `WORKBENCH_CF_ACCESS_ALLOWED_EMAILS` is explicitly
// configured, the connection arrives over loopback (from cloudflared), and
// both `Cf-Access-Jwt-Assertion` and an allow-listed email header are present.
export function identifyCfAccessOperator(req, config = {}) {
  const allowed = Array.isArray(config?.cfAccessAllowedEmails) ? config.cfAccessAllowedEmails : [];
  if (allowed.length === 0) return null;
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) return null;
  const headers = req?.headers || {};
  const jwt = String(headers['cf-access-jwt-assertion'] || '').trim();
  const email = String(headers['cf-access-authenticated-user-email'] || '').trim().toLowerCase();
  if (!jwt || !email || !allowed.includes(email)) return null;
  return {
    role: 'human',
    member_tier: 'operator',
    master: false,
    participant: 'user',
    principal_id: 'user',
    token_kind: 'cf-access',
    cf_email: email,
    can_post_as: ['user'],
    can_dispatch: true,
    can_operate: true,
    deprecated: false
  };
}

export async function handleMobileRoute({
  req, res, url, auth, config = {}, readBody, sendJson, chats, messages, conversation, plans
}) {
  if (url.pathname === '/mobile' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(MOBILE_HTML);
    return true;
  }

  if (!url.pathname.startsWith('/mobile/api/')) return false;

  const effectiveAuth = auth || identifyCfAccessOperator(req, config);
  if (!isMobileOperator(effectiveAuth)) {
    sendJson(res, effectiveAuth ? 403 : 401, {
      error: effectiveAuth ? 'mobile API requires a human or master operator token' : 'unauthorized'
    });
    return true;
  }
  auth = effectiveAuth;

  try {
    if (url.pathname === '/mobile/api/chats' && req.method === 'GET') {
      sendJson(res, 200, chats.list({ status: 'active' }));
      return true;
    }

    const stateMatch = /^\/mobile\/api\/chats\/([^/]+)\/state$/.exec(url.pathname);
    if (stateMatch && req.method === 'GET') {
      const chatId = decodeURIComponent(stateMatch[1]);
      const list = chats.listMessages({ chat_id: chatId, limit: 40 });
      const chatPlans = plans ? plans.list({ chatId, limit: 10 }) : { plans: [] };
      sendJson(res, 200, {
        chat_id: chatId,
        messages: list.messages ?? [],
        conversation: conversation ? conversation.status(chatId) : null,
        plans: chatPlans.plans ?? [],
        agents: chats.agentStates(chatId)
      });
      return true;
    }

    const sendMatch = /^\/mobile\/api\/chats\/([^/]+)\/send$/.exec(url.pathname);
    if (sendMatch && req.method === 'POST') {
      const chatId = decodeURIComponent(sendMatch[1]);
      const body = (await readBody(req)) || {};
      const text = String(body.body || '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'body is required' });
        return true;
      }
      const mode = String(body.mode || 'chat').trim().toLowerCase();
      const posted = chats.send({
        auth,
        chat_id: chatId,
        from: 'user',
        to: 'muse',
        body: text,
        mentions: Array.isArray(body.mentions) ? body.mentions : undefined
      });
      let round = null;
      if (mode !== 'chat' && conversation) {
        round = conversation.startRound({
          chatId,
          mode,
          prompt: text,
          participants: Array.isArray(body.participants) ? body.participants : null,
          initiatedBy: auth.participant || 'user'
        });
      }
      sendJson(res, 200, { ok: true, message: posted, conversation: round });
      return true;
    }

    const interruptMatch = /^\/mobile\/api\/chats\/([^/]+)\/interrupt$/.exec(url.pathname);
    if (interruptMatch && req.method === 'POST') {
      const chatId = decodeURIComponent(interruptMatch[1]);
      const body = (await readBody(req)) || {};
      const result = conversation
        ? conversation.interrupt(chatId, { reason: body.reason || 'mobile_interrupt', by: auth.participant || 'user' })
        : { ok: true, interrupted: false, cancelled_tasks: [] };
      sendJson(res, 200, result);
      return true;
    }

    const confirmMatch = /^\/mobile\/api\/plans\/([^/]+)\/confirm$/.exec(url.pathname);
    if (confirmMatch && req.method === 'POST') {
      const planId = decodeURIComponent(confirmMatch[1]);
      if (!plans) {
        sendJson(res, 503, { error: 'plan service unavailable' });
        return true;
      }
      const result = plans.confirm({
        planId,
        confirmedBy: auth.principal_id ?? auth.participant ?? 'user'
      });
      sendJson(res, 200, { ok: true, plan: result });
      return true;
    }

    sendJson(res, 404, { error: 'not found' });
    return true;
  } catch (error) {
    sendJson(res, error?.status || 400, { error: error?.message || String(error) });
    return true;
  }
}
