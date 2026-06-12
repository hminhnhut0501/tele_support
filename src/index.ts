import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { env } from "./config.js";
import { handleTelegramUpdate } from "./handlers.js";
import { closeTicket, countEvents, countTickets, getSettings, getTicketById, listEvents, listMessages, listTickets, reopenTicket, recordEvent, setSetting } from "./repositories.js";
import { getMe, getWebhookInfo, sendMessage, setWebhook } from "./lib/telegram.js";
import { renderSupportReplyTemplate } from "./telegram-format.js";
import { supabase } from "./lib/supabase.js";
import { getRuntimeConfig } from "./runtime-config.js";
import { getTelegramWebhookSecret } from "./webhook-secret.js";
import { DEFAULT_MANAGER_MESSAGE_TEMPLATE, renderManagerMessageTemplate } from "./message-template.js";

const app = Fastify({ logger: true });
const ADMIN_SECRET_PLACEHOLDER = "ADMIN_SECRET";
const BOT_TOKEN_PLACEHOLDER = "BOT_TOKEN mới nếu muốn đổi";
const MANAGER_GROUP_ID_PLACEHOLDER = "Ví dụ -1001234567890";
const BOT_TOKENS_PLACEHOLDER = "Mỗi dòng một token bot";
const BOT_TOKEN_DEFAULT_PLACEHOLDER = "BOT_TOKEN";
const BOT_TOKEN_SAVED_PLACEHOLDER = "Token đã lưu, nhập mới nếu muốn đổi";
const BOT_CONFIG_PENDING_TEXT = "Chưa tải cấu hình.";
const BOT_CONFIG_SAVED_TEXT = "Bot token đã lưu";
const BOT_CONFIG_MISSING_TEXT = "Chưa có bot token";
const DASHBOARD_TITLE = "Support Dashboard";
const DASHBOARD_SUBTITLE = "Queue, context, reply workflow, and recent operational events.";
const DETAIL_EMPTY_TEXT = "Select a ticket to view context and reply.";
const DETAIL_NO_SELECTION_TEXT = "No ticket selected";
const LOADING_TICKETS_TEXT = "Loading tickets...";
const LOADED_TICKETS_PREFIX = "Loaded ";
const LOADED_TICKETS_SUFFIX = " tickets";
const LOADING_DETAIL_TEXT = "Loading detail...";
const LOADED_DETAIL_TEXT = "Loaded detail";
const REPLY_SENT_TEXT = "Reply sent";
const COPIED_TEXT = "Copied";
const NO_MATCHING_TICKETS_TEXT = "No matching tickets.";
const UNKNOWN_USER_TEXT = "Unknown user";
const NO_SUBJECT_TEXT = "No subject";
const REQUEST_FAILED_TEXT = "Request failed";
const DEFAULT_REPLY_TEMPLATE_TEXT = "Xin chào, mình đang kiểm tra ticket của bạn. Bạn cho mình thêm một chút thông tin nhé.";
const ADMIN_CONNECTION_SAMPLE = {
  ticket_no: "T20260611141702",
  full_name: "Min Nu",
  username: "@minnu",
  user_id: "5080922525",
  chat_id: "5080922525",
  message: "hi",
  reply_hint: "Reply to this message to answer the user."
} as const;
const TELEGRAM_TEST_GROUP_MESSAGE = (timestamp: string) => `<b>Tele Support test</b>\nBot đã gửi được message vào ticket group.\nTime: ${timestamp}`;
const SUPPORT_INBOX_DESCRIPTION = "Support inbox for Telegram users, manager group replies, and operational ticket history.";
const SUPPORT_QUEUE_PLACEHOLDER = "Search ticket, user, subject";
const COMPOSER_PLACEHOLDER = "Nhập câu trả lời ngắn gọn, rõ ý...";
const COMPOSER_BUTTON_LABEL = "Gửi trả lời";
const TEMPLATE_BUTTON_LABEL = "Mẫu nhanh";
const TICKET_META_UNKNOWN = UNKNOWN_USER_TEXT;
const TICKET_MESSAGE_UNKNOWN = "";
const TEST_GROUP_SENT_TEXT = "Đã gửi test message vào group.";
const DEFAULT_WELCOME_MESSAGE_TEMPLATE = "⏳Đang kết nối với nhân viên hổ trợ...\n👤 Nhân viên: Minh Nhựt\n⏱️ Vui lòng chờ trong giây lát...";
const DEFAULT_WELCOME_STAFF_NAMES = ["Minh Nhựt", "Cún Support", "An Nhiên", "Hà My", "Khải Hoàn"].join("\n");
const DEFAULT_SUPPORT_REPLY_TEMPLATE = "👤 {staff_name}\n\nSupport reply:\n{text}";
const DEFAULT_SUPPORT_STAFF_NAME = "Support";
const DEFAULT_WELCOME_DURATION_SECONDS = "15";
const DEFAULT_WELCOME_INTERVAL_SECONDS = "5";

await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"]
    }
  }
});
await app.register(rateLimit, { max: 100, timeWindow: "1 minute" });
await app.register(cors, {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const allowedOrigins = (env.ADMIN_CORS_ORIGIN || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    callback(null, allowedOrigins.includes("*") || allowedOrigins.includes(origin));
  },
  allowedHeaders: ["content-type", "x-admin-secret"],
  methods: ["GET", "POST", "OPTIONS"]
});

function requireAdmin(request: any, reply: any) {
  if (!env.ADMIN_SECRET) return true;
  const provided = request.headers["x-admin-secret"] || request.query.secret || request.body?.secret;
  if (provided !== env.ADMIN_SECRET) {
    reply.code(401).send({ ok: false, error: "Unauthorized" });
    return false;
  }
  return true;
}

function adminPageHtml() {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tele Support Admin</title>
<style>
:root{--bg:#f4f6f8;--panel:#fff;--ink:#172033;--muted:#667085;--line:#d9e0e8;--accent:#0d6b5d;--accent-2:#2563eb;--warn:#b54708;--danger:#b42318;--good:#067647}
*{box-sizing:border-box}
body{font-family:Arial,Helvetica,sans-serif;background:var(--bg);color:var(--ink);margin:0}
button,input,select,textarea{font:inherit}
button{border:0;cursor:pointer}
.shell{display:grid;grid-template-columns:260px minmax(0,1fr);min-height:100vh}
.side{background:#111827;color:#f9fafb;padding:22px 16px;display:flex;flex-direction:column;gap:18px}
.brand{font-size:20px;font-weight:800;line-height:1.2}
.side small{color:#cbd5e1;line-height:1.5}
.secret,.bot-config{display:grid;gap:8px}
.secret input,.bot-config input{background:#1f2937;border:1px solid #344054;color:#fff;border-radius:8px;padding:10px}
.bot-config{border-top:1px solid #263244;padding-top:14px}
.bot-config button{background:#263244;color:#fff;border-radius:8px;padding:9px 10px;text-align:left}
.bot-config .good{color:#86efac}
.bot-config .bad{color:#fca5a5}
.nav{display:grid;gap:8px}
.nav button{background:#1f2937;color:#d0d5dd;border-radius:8px;padding:10px 12px;text-align:left}
.nav button.active,.nav button:hover{background:#263244;color:#fff}
.main{padding:24px;display:grid;gap:18px}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:16px}
h1,h2,h3,p{margin:0}
.title h1{font-size:26px;line-height:1.2}
.title p,.muted{color:var(--muted);font-size:14px}
.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.btn{align-items:center;background:var(--accent);border-radius:8px;color:#fff;display:inline-flex;gap:8px;min-height:38px;padding:9px 12px}
.btn.secondary{background:#e8eef3;color:var(--ink)}
.btn.danger{background:#fef3f2;color:var(--danger);border:1px solid #fecdca}
.btn:disabled{cursor:not-allowed;opacity:.65}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.metric{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px}
.metric span{color:var(--muted);font-size:13px}
.metric strong{display:block;font-size:28px;margin-top:6px}
.workspace{display:grid;grid-template-columns:390px minmax(0,1fr);gap:16px;align-items:start}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden}
.panel-head{align-items:center;background:#fbfcfd;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;gap:12px;padding:14px 16px}
.panel-head h2{font-size:16px}
.panel-body{padding:14px 16px}
.filters{display:grid;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line)}
.segmented{display:flex;gap:6px;flex-wrap:wrap}
.segmented button{background:#eef3f7;border:1px solid transparent;border-radius:999px;color:#344054;padding:7px 11px}
.segmented button.active{background:#dff3ee;border-color:#9bd3c6;color:#084f45}
.search{width:100%;border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.ticket-list{display:grid;gap:8px;max-height:650px;overflow:auto;padding:12px}
.ticket{background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px;display:grid;gap:6px;text-align:left}
.ticket:hover,.ticket.active{border-color:#60a5fa;background:#f8fbff}
.ticket-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.ticket-title{font-weight:800}
.badge{border-radius:999px;font-size:12px;font-weight:700;padding:3px 8px;text-transform:uppercase}
.badge.open{background:#ecfdf3;color:var(--good)}
.badge.closed{background:#f2f4f7;color:#475467}
.ticket-meta{color:var(--muted);font-size:13px;line-height:1.35}
.empty{color:var(--muted);padding:24px;text-align:center}
.detail-grid{display:grid;gap:14px}
.profile{display:grid;gap:8px}
.profile-row{display:flex;gap:8px;flex-wrap:wrap;color:var(--muted);font-size:13px}
.composer{display:grid;gap:10px}
textarea{border:1px solid var(--line);border-radius:8px;min-height:96px;padding:10px 12px;resize:vertical;width:100%}
.timeline{display:grid;gap:10px}
.message,.event{border:1px solid var(--line);border-radius:8px;padding:11px 12px;background:#fff}
.message.user{border-left:4px solid var(--accent-2)}
.message.admin{border-left:4px solid var(--good)}
.item-head{display:flex;justify-content:space-between;gap:12px;margin-bottom:6px;color:var(--muted);font-size:12px}
.item-body{white-space:pre-wrap;line-height:1.45}
.notice{border-radius:8px;padding:10px 12px;background:#fff7ed;color:#9a3412;border:1px solid #fed7aa}
a{color:var(--accent-2);text-decoration:none}
@media (max-width:900px){.shell{grid-template-columns:1fr}.side{position:static}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.workspace{grid-template-columns:1fr}.main{padding:16px}}
</style>
</head>
<body>
<div class="shell">
  <aside class="side">
    <div class="brand">Tele Support</div>
    <small>${SUPPORT_INBOX_DESCRIPTION}</small>
    <div class="secret">
      <small>Admin secret</small>
      <input id="secret" type="password" placeholder="${ADMIN_SECRET_PLACEHOLDER}" />
    </div>
    <div class="bot-config">
      <small>Bot session</small>
      <input id="botToken" type="password" placeholder="${BOT_TOKEN_PLACEHOLDER}" autocomplete="off" />
      <input id="managerGroupId" placeholder="${MANAGER_GROUP_ID_PLACEHOLDER}" />
      <button onclick="saveSettings()">Save bot settings</button>
      <button onclick="testBot()">Test bot token</button>
      <button onclick="testGroup()">Test group message</button>
      <small id="botConfigStatus">${BOT_CONFIG_PENDING_TEXT}</small>
    </div>
    <div class="nav">
      <button class="active" onclick="loadDashboard()">Dashboard</button>
      <button onclick="setFilter('open')">Open tickets</button>
      <button onclick="setFilter('closed')">Closed tickets</button>
      <button onclick="setFilter('all')">All tickets</button>
    </div>
    <small id="status">Ready</small>
  </aside>
  <main class="main">
    <div class="topbar">
      <div class="title">
        <h1>${DASHBOARD_TITLE}</h1>
        <p>${DASHBOARD_SUBTITLE}</p>
      </div>
      <div class="actions">
        <button class="btn secondary" onclick="loadDashboard()">Làm mới</button>
      </div>
    </div>
    <section class="metrics">
      <div class="metric"><span>Total tickets</span><strong id="mTotal">-</strong></div>
      <div class="metric"><span>Open</span><strong id="mOpen">-</strong></div>
      <div class="metric"><span>Closed</span><strong id="mClosed">-</strong></div>
      <div class="metric"><span>Recent errors</span><strong id="mErrors">-</strong></div>
    </section>
    <section class="workspace">
      <div class="panel">
        <div class="panel-head">
          <h2>Ticket Queue</h2>
          <span class="muted" id="queueCount">0</span>
        </div>
        <div class="filters">
          <div class="segmented">
            <button id="filter-open" class="active" onclick="setFilter('open')">Open</button>
            <button id="filter-closed" onclick="setFilter('closed')">Closed</button>
            <button id="filter-all" onclick="setFilter('all')">All</button>
          </div>
      <input id="search" class="search" placeholder="${SUPPORT_QUEUE_PLACEHOLDER}" oninput="renderTickets()" />
        </div>
        <div id="tickets" class="ticket-list"></div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2>Ticket Detail</h2>
          <span class="muted" id="detailStatus">${DETAIL_NO_SELECTION_TEXT}</span>
        </div>
        <div id="detail" class="panel-body"><div class="empty">${DETAIL_EMPTY_TEXT}</div></div>
      </div>
    </section>
  </main>
</div>
<script>
let selectedTicket = null;
let allTickets = [];
let currentFilter = 'open';
const el = (id) => document.getElementById(id);
const secret = () => el('secret').value.trim();
function h(value){
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#039;");
}
async function api(path, options={}) {
  const res = await fetch(path, { ...options, headers: { 'content-type': 'application/json', 'x-admin-secret': secret(), ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || REQUEST_FAILED_TEXT);
  return data;
}
function setStatus(text){ el('status').textContent = text; }
function setFilter(filter){
  currentFilter = filter;
  ['open','closed','all'].forEach(f => el('filter-'+f)?.classList.toggle('active', f === filter));
  loadTickets(filter);
}
function ticketItem(t){
  const div = document.createElement('div');
  div.className = 'ticket' + (selectedTicket?.id === t.id ? ' active' : '');
  div.innerHTML = [
    '<div class="ticket-top"><span class="ticket-title">'+h(t.ticket_no || 'Ticket')+'</span><span class="badge '+h(String(t.status || '').toLowerCase())+'">'+h(t.status || '-')+'</span></div>',
    '<div class="ticket-meta">'+h(t.full_name || t.username || t.telegram_user_id || TICKET_META_UNKNOWN)+'</div>',
    '<div class="ticket-meta">'+h(t.subject || NO_SUBJECT_TEXT)+'</div>',
    '<div class="ticket-meta">'+h(new Date(t.updated_at || t.created_at).toLocaleString())+'</div>'
  ].join('');
  div.onclick = () => loadDetail(t.id);
  return div;
}
function renderTickets(){
  const q = el('search').value.trim().toLowerCase();
  const box = el('tickets');
  box.innerHTML = '';
  const visible = allTickets
    .filter(t => !q || [t.ticket_no, t.full_name, t.username, t.telegram_user_id, t.status, t.subject].join(' ').toLowerCase().includes(q))
  visible.forEach(t => box.appendChild(ticketItem(t)));
  if (!visible.length) box.innerHTML = '<div class="empty">'+NO_MATCHING_TICKETS_TEXT+'</div>';
  el('queueCount').textContent = String(visible.length);
}
async function loadTickets(filter='open') {
  try {
  setStatus(LOADING_TICKETS_TEXT);
    const data = await api('/admin-api/tickets?status='+encodeURIComponent(filter));
    allTickets = data.data || [];
    renderTickets();
    setStatus(LOADED_TICKETS_PREFIX+allTickets.length+LOADED_TICKETS_SUFFIX);
  } catch (error) {
    setStatus(error.message);
    el('tickets').innerHTML = '<div class="empty">'+h(error.message)+'</div>';
  }
}
async function loadDetail(id) {
    setStatus(LOADING_DETAIL_TEXT);
  let data;
  try {
    data = await api('/admin-api/tickets/'+encodeURIComponent(id));
  } catch (error) {
    setStatus(error.message);
    el('detail').innerHTML = '<div class="empty">'+h(error.message)+'</div>';
    return;
  }
  selectedTicket = data.data.ticket;
  renderTickets();
  const d = data.data;
  const ticketNo = String(d.ticket.ticket_no || "");
  const ticketId = String(d.ticket.id || "");
  const userId = String(d.ticket.telegram_user_id || "");
  const detailHtml = [
    '<div class="detail-grid">',
    '<div class="profile">',
    '<h2>'+h(ticketNo || 'Ticket')+'</h2>',
    '<div class="profile-row"><span>'+h(d.ticket.status || '-')+'</span><span>'+h(d.ticket.full_name || d.ticket.username || d.ticket.telegram_user_id || TICKET_META_UNKNOWN)+'</span><span>'+h(userId)+'</span></div>',
    '<p class="muted">' + h(d.ticket.subject || NO_SUBJECT_TEXT) + '</p>',
    '<div class="actions"><button class="btn" onclick="act(&quot;' + ticketId + '&quot;,&quot;close&quot;)">Close</button><button class="btn secondary" onclick="act(&quot;' + ticketId + '&quot;,&quot;reopen&quot;)">Reopen</button><button class="btn secondary" onclick="copyText(&quot;' + userId + '&quot;)">Copy ID</button><a href="tg://user?id=' + userId + '">Jump to user</a></div>',
    '</div>',
    '<div class="composer"><textarea id="replyText" placeholder="'+COMPOSER_PLACEHOLDER+'"></textarea><div class="actions"><button class="btn" onclick="reply(&quot;' + ticketId + '&quot;)">'+COMPOSER_BUTTON_LABEL+'</button><button class="btn secondary" onclick="templateReply()">'+TEMPLATE_BUTTON_LABEL+'</button></div></div>',
    '<h3>Conversation</h3>',
    '<div class="timeline">',
    ...(d.messages || []).map((m) =>
      '<div class="message ' + (m.direction === "admin_to_user" ? "admin" : "user") + '"><div class="item-head"><strong>' +
      h(m.direction === "admin_to_user" ? "Admin" : "User") + '</strong><span>' + h(new Date(m.created_at).toLocaleString()) + '</span></div><div class="item-body">' +
      h(String(m.text || (m.raw_data && m.raw_data.message_type) || TICKET_MESSAGE_UNKNOWN)) +
      '</div></div>'
    ),
    '</div>',
    '<h3>Recent Activity</h3>',
    '<div class="timeline">',
    ...(d.events || []).map((e) =>
      '<div class="event"><div class="item-head"><strong>' + h(e.event_type) + '</strong><span>' + h(new Date(e.created_at).toLocaleString()) + '</span></div><div class="item-body">' + h(e.message || concisePayload(e.payload)) + '</div></div>'
    ),
    '</div>',
    '</div>'
  ];
  el('detail').innerHTML = detailHtml.join('');
  el('detailStatus').textContent = d.ticket.status || 'Selected';
  setStatus(LOADED_DETAIL_TEXT);
}
function concisePayload(payload){
  if (!payload) return '';
  if (payload.sent_message_id) return 'Sent message #' + payload.sent_message_id;
  if (payload.manager_message_id) return 'Manager message #' + payload.manager_message_id;
  if (payload.source) return 'Source: ' + payload.source;
  return 'Recorded';
}
function templateReply(){
  const box = el('replyText');
  if (box) box.value = DEFAULT_REPLY_TEMPLATE_TEXT;
}
async function act(id, action){
  try {
    await api('/admin-api/tickets/'+encodeURIComponent(id)+'/action', { method:'POST', body: JSON.stringify({ action }) });
    await loadDetail(id);
    await loadTickets(currentFilter);
  } catch (error) { setStatus(error.message); }
}
async function reply(id){
  const text = el('replyText').value.trim();
  if (!text) return;
  try {
    await api('/admin-api/tickets/'+encodeURIComponent(id)+'/reply', { method:'POST', body: JSON.stringify({ text }) });
    await loadDetail(id);
    setStatus(REPLY_SENT_TEXT);
  } catch (error) { setStatus(error.message); }
}
async function copyText(text){
  await navigator.clipboard.writeText(String(text));
    setStatus(COPIED_TEXT);
}
async function loadSettings(){
  try {
    const data = await api('/admin-api/settings');
    const s = data.data || {};
    el('managerGroupId').value = s.managerGroupId || '';
    el('botToken').placeholder = s.hasBotToken ? BOT_TOKEN_SAVED_PLACEHOLDER : BOT_TOKEN_DEFAULT_PLACEHOLDER;
    el('botConfigStatus').innerHTML = '<span class="'+(s.hasBotToken ? 'good' : 'bad')+'">'+(s.hasBotToken ? BOT_CONFIG_SAVED_TEXT : BOT_CONFIG_MISSING_TEXT)+'</span>';
  } catch (error) {
    el('botConfigStatus').innerHTML = '<span class="bad">'+h(error.message)+'</span>';
  }
}
async function saveSettings(){
  try {
    await api('/admin-api/settings', {
      method: 'POST',
      body: JSON.stringify({
        botToken: el('botToken').value.trim(),
        managerGroupId: el('managerGroupId').value.trim()
      })
    });
    el('botToken').value = '';
    await loadSettings();
    setStatus('Bot settings saved');
  } catch (error) { setStatus(error.message); }
}
async function testBot(){
  try {
    const data = await api('/admin-api/settings/test-bot', { method:'POST', body:'{}' });
    el('botConfigStatus').innerHTML = '<span class="good">Bot OK: @'+h(data.data.username || data.data.first_name || 'bot')+'</span>';
  } catch (error) {
    el('botConfigStatus').innerHTML = '<span class="bad">'+h(error.message)+'</span>';
  }
}
async function testGroup(){
  try {
    await api('/admin-api/settings/test-group', { method:'POST', body:'{}' });
    el('botConfigStatus').innerHTML = '<span class="good">'+TEST_GROUP_SENT_TEXT+'</span>';
  } catch (error) {
    el('botConfigStatus').innerHTML = '<span class="bad">'+h(error.message)+'</span>';
  }
}
async function loadSummary(){
  try {
    const data = await api('/admin-api/summary');
    el('mTotal').textContent = data.data.total;
    el('mOpen').textContent = data.data.open;
    el('mClosed').textContent = data.data.closed;
    el('mErrors').textContent = data.data.errors;
  } catch (error) {
    setStatus(error.message);
  }
}
async function loadDashboard(){
  await loadSettings();
  await loadSummary();
  await loadTickets(currentFilter);
}
loadDashboard();
</script>
</body>
</html>`;
}

app.get("/health", async () => ({ ok: true }));

app.get("/admin", async (_request, reply) => {
  reply.type("text/html").send(adminPageHtml());
});

app.get("/admin-api/summary", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const [total, open, closed, errors] = await Promise.all([
    countTickets(),
    countTickets("open"),
    countTickets("closed"),
    countEvents("error")
  ]);
  return {
    ok: true,
    data: {
      total,
      open,
      closed,
      errors
    }
  };
});

app.get("/admin-api/settings", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const settings = await getSettings(["BOT_TOKEN", "BOT_TOKENS", "MANAGER_GROUP_ID", "MANAGER_MESSAGE_TEMPLATE", "WELCOME_MESSAGE_TEMPLATE", "WELCOME_FINAL_TEMPLATE", "WELCOME_ENABLED", "WELCOME_STAFF_NAMES", "WELCOME_DURATION_SECONDS", "WELCOME_INTERVAL_SECONDS", "SUPPORT_REPLY_TEMPLATE", "SUPPORT_STAFF_NAME"]);
  const storedToken = settings.get("BOT_TOKEN")?.value || "";
  const storedTokens = settings.get("BOT_TOKENS")?.value || "";
  const storedManagerGroupId = settings.get("MANAGER_GROUP_ID")?.value || "";
  const storedMessageTemplate = settings.get("MANAGER_MESSAGE_TEMPLATE")?.value || "";
  const storedWelcomeTemplate = settings.get("WELCOME_MESSAGE_TEMPLATE")?.value || "";
  const storedWelcomeEnabled = settings.get("WELCOME_ENABLED")?.value || "";
  const storedWelcomeStaffNames = settings.get("WELCOME_STAFF_NAMES")?.value || "";
  const storedWelcomeDurationSeconds = settings.get("WELCOME_DURATION_SECONDS")?.value || "";
  const storedWelcomeIntervalSeconds = settings.get("WELCOME_INTERVAL_SECONDS")?.value || "";
  const storedWelcomeFinalTemplate = settings.get("WELCOME_FINAL_TEMPLATE")?.value || "";
  const storedSupportReplyTemplate = settings.get("SUPPORT_REPLY_TEMPLATE")?.value || "";
  const storedSupportStaffName = settings.get("SUPPORT_STAFF_NAME")?.value || "";
  const welcomeStaffNames = storedWelcomeStaffNames || DEFAULT_WELCOME_STAFF_NAMES;
  const supportStaffName = storedSupportStaffName || "";
  return {
    ok: true,
    data: {
      hasBotToken: Boolean(storedToken || storedTokens || env.BOT_TOKEN),
      botTokens: storedTokens || storedToken || env.BOT_TOKEN,
      managerGroupId: storedManagerGroupId || String(env.MANAGER_GROUP_ID),
      managerMessageTemplate: storedMessageTemplate || DEFAULT_MANAGER_MESSAGE_TEMPLATE,
      welcomeMessageTemplate: storedWelcomeTemplate || DEFAULT_WELCOME_MESSAGE_TEMPLATE,
      welcomeFinalTemplate: storedWelcomeFinalTemplate || "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.",
      welcomeEnabled: storedWelcomeEnabled ? storedWelcomeEnabled === "true" : true,
      welcomeStaffNames,
      welcomeDurationSeconds: storedWelcomeDurationSeconds || DEFAULT_WELCOME_DURATION_SECONDS,
      welcomeIntervalSeconds: storedWelcomeIntervalSeconds || DEFAULT_WELCOME_INTERVAL_SECONDS,
      supportReplyTemplate: storedSupportReplyTemplate || DEFAULT_SUPPORT_REPLY_TEMPLATE,
      supportStaffName,
      publicBaseUrl: env.PUBLIC_BASE_URL
    }
  };
});

app.post("/admin-api/settings", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = request.body as any;
  const botToken = String(body?.botToken || "").trim();
  const botTokens = String(body?.botTokens || "").trim();
  const managerGroupId = String(body?.managerGroupId || "").trim();
  const managerMessageTemplate = typeof body?.managerMessageTemplate === "string" ? String(body.managerMessageTemplate).trim() : "";
  const welcomeMessageTemplate = typeof body?.welcomeMessageTemplate === "string" ? String(body.welcomeMessageTemplate).trim() : "";
  const welcomeFinalTemplate = typeof body?.welcomeFinalTemplate === "string" ? String(body.welcomeFinalTemplate).trim() : "";
  const welcomeEnabled = typeof body?.welcomeEnabled === "boolean" ? body.welcomeEnabled : undefined;
  const welcomeStaffNames = typeof body?.welcomeStaffNames === "string" ? String(body.welcomeStaffNames).trim() : "";
  const welcomeDurationSeconds = typeof body?.welcomeDurationSeconds === "string" ? String(body.welcomeDurationSeconds).trim() : "";
  const welcomeIntervalSeconds = typeof body?.welcomeIntervalSeconds === "string" ? String(body.welcomeIntervalSeconds).trim() : "";
  const supportReplyTemplate = typeof body?.supportReplyTemplate === "string" ? String(body.supportReplyTemplate).trim() : "";
  const supportStaffName = typeof body?.supportStaffName === "string" ? String(body.supportStaffName).trim() : "";

  if (botToken) {
    await setSetting("BOT_TOKEN", botToken);
  }
  if (botTokens) {
    await setSetting("BOT_TOKENS", botTokens);
  }
  if (managerGroupId) {
    const parsedGroupId = Number(managerGroupId);
    if (!Number.isFinite(parsedGroupId)) return reply.code(400).send({ ok: false, error: "MANAGER_GROUP_ID must be a number" });
    await setSetting("MANAGER_GROUP_ID", String(parsedGroupId));
  }
  if (managerMessageTemplate) {
    await setSetting("MANAGER_MESSAGE_TEMPLATE", managerMessageTemplate);
  }
  if (welcomeMessageTemplate) {
    await setSetting("WELCOME_MESSAGE_TEMPLATE", welcomeMessageTemplate);
  }
  if (welcomeFinalTemplate) {
    await setSetting("WELCOME_FINAL_TEMPLATE", welcomeFinalTemplate);
  }
  if (typeof welcomeEnabled === "boolean") {
    await setSetting("WELCOME_ENABLED", String(welcomeEnabled));
  }
  if (welcomeStaffNames) {
    await setSetting("WELCOME_STAFF_NAMES", welcomeStaffNames);
  }
  if (welcomeDurationSeconds) {
    const parsed = Number(welcomeDurationSeconds);
    if (!Number.isFinite(parsed) || parsed < 1) return reply.code(400).send({ ok: false, error: "WELCOME_DURATION_SECONDS must be a positive number" });
    await setSetting("WELCOME_DURATION_SECONDS", String(Math.floor(parsed)));
  }
  if (welcomeIntervalSeconds) {
    const parsed = Number(welcomeIntervalSeconds);
    if (!Number.isFinite(parsed) || parsed < 1) return reply.code(400).send({ ok: false, error: "WELCOME_INTERVAL_SECONDS must be a positive number" });
    await setSetting("WELCOME_INTERVAL_SECONDS", String(Math.floor(parsed)));
  }
  if (supportReplyTemplate) {
    await setSetting("SUPPORT_REPLY_TEMPLATE", supportReplyTemplate);
  }
  if (supportStaffName) {
    await setSetting("SUPPORT_STAFF_NAME", supportStaffName);
  }

  await recordEvent({ eventType: "settings_updated", payload: { changed: { botToken: Boolean(botToken), botTokens: Boolean(botTokens), managerGroupId: Boolean(managerGroupId), managerMessageTemplate: Boolean(managerMessageTemplate), welcomeMessageTemplate: Boolean(welcomeMessageTemplate), welcomeFinalTemplate: Boolean(welcomeFinalTemplate), welcomeEnabled: typeof welcomeEnabled === "boolean", welcomeStaffNames: Boolean(welcomeStaffNames), welcomeDurationSeconds: Boolean(welcomeDurationSeconds), welcomeIntervalSeconds: Boolean(welcomeIntervalSeconds), supportReplyTemplate: Boolean(supportReplyTemplate), supportStaffName: Boolean(supportStaffName) } } });
  return { ok: true };
});

app.post("/admin-api/settings/message-template/reset", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  await setSetting("MANAGER_MESSAGE_TEMPLATE", DEFAULT_MANAGER_MESSAGE_TEMPLATE);
  await recordEvent({ eventType: "message_template_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { managerMessageTemplate: DEFAULT_MANAGER_MESSAGE_TEMPLATE } };
});

app.post("/admin-api/settings/welcome-template/reset", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  await setSetting("WELCOME_MESSAGE_TEMPLATE", DEFAULT_WELCOME_MESSAGE_TEMPLATE);
  await recordEvent({ eventType: "welcome_message_template_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { welcomeMessageTemplate: DEFAULT_WELCOME_MESSAGE_TEMPLATE } };
});

app.post("/admin-api/settings/welcome-final/reset", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const defaultFinal = "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.";
  await setSetting("WELCOME_FINAL_TEMPLATE", defaultFinal);
  await recordEvent({ eventType: "welcome_final_template_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { welcomeFinalTemplate: defaultFinal } };
});

app.post("/admin-api/settings/welcome-staff/reset", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  await setSetting("WELCOME_STAFF_NAMES", DEFAULT_WELCOME_STAFF_NAMES);
  await recordEvent({ eventType: "welcome_staff_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { welcomeStaffNames: DEFAULT_WELCOME_STAFF_NAMES } };
});

app.post("/admin-api/settings/welcome-timing/reset", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  await setSetting("WELCOME_DURATION_SECONDS", DEFAULT_WELCOME_DURATION_SECONDS);
  await setSetting("WELCOME_INTERVAL_SECONDS", DEFAULT_WELCOME_INTERVAL_SECONDS);
  await recordEvent({ eventType: "welcome_timing_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { welcomeDurationSeconds: DEFAULT_WELCOME_DURATION_SECONDS, welcomeIntervalSeconds: DEFAULT_WELCOME_INTERVAL_SECONDS } };
});

app.post("/admin-api/settings/welcome-template/preview", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = request.body as any;
  const welcomeEnabled = typeof body?.welcomeEnabled === "boolean" ? body.welcomeEnabled : true;
  const welcomeMessageTemplate = String(body?.welcomeMessageTemplate || DEFAULT_WELCOME_MESSAGE_TEMPLATE).trim();
  const welcomeFinalTemplate = String(body?.welcomeFinalTemplate || "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.").trim();
  const supportStaffName = String(body?.supportStaffName || "").trim();
  const welcomeDurationSeconds = String(body?.welcomeDurationSeconds || DEFAULT_WELCOME_DURATION_SECONDS).trim();
  const welcomeIntervalSeconds = String(body?.welcomeIntervalSeconds || DEFAULT_WELCOME_INTERVAL_SECONDS).trim();
  const welcomeStaffNames = String(body?.welcomeStaffNames || DEFAULT_WELCOME_STAFF_NAMES)
    .split(/\n+/)
    .map((item: string) => item.trim())
    .filter(Boolean);
  if (supportStaffName && !welcomeStaffNames.includes(supportStaffName)) {
    welcomeStaffNames.unshift(supportStaffName);
  }
  const staffName = welcomeStaffNames[Math.floor(Math.random() * welcomeStaffNames.length)] || "Nhân viên";
  const frames = [
    welcomeMessageTemplate,
    `${welcomeMessageTemplate} ·`,
    `${welcomeMessageTemplate} ··`,
    welcomeFinalTemplate.replace(/\{staff_name\}/g, staffName)
  ];
  return {
    ok: true,
    data: {
      enabled: welcomeEnabled,
      durationSeconds: Number(welcomeDurationSeconds) || Number(DEFAULT_WELCOME_DURATION_SECONDS),
      intervalSeconds: Number(welcomeIntervalSeconds) || Number(DEFAULT_WELCOME_INTERVAL_SECONDS),
      finalPreview: welcomeFinalTemplate.replace(/\{staff_name\}/g, staffName),
      frames
    }
  };
});

app.post("/admin-api/settings/message-template/preview", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = request.body as any;
  const template = String(body?.managerMessageTemplate || DEFAULT_MANAGER_MESSAGE_TEMPLATE);
  const preview = renderManagerMessageTemplate(template, ADMIN_CONNECTION_SAMPLE);
  return { ok: true, data: { preview } };
});

app.get("/admin-api/connection-check", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const bot = await getMe(runtime.botToken);
  const summary = await listTickets(1);
  return {
    ok: true,
    data: {
      message: `Kết nối OK. Bot @${bot.username ?? bot.first_name ?? "bot"} và admin secret hợp lệ.`,
      backend: env.PUBLIC_BASE_URL,
      bot: { id: bot.id, username: bot.username ?? null },
      ticketCount: summary.length
    }
  };
});

app.post("/admin-api/settings/test-bot", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const bot = await getMe(runtime.botToken);
  await recordEvent({ eventType: "bot_token_tested", payload: { bot_id: bot.id, username: bot.username ?? null } });
  return { ok: true, data: bot };
});

app.post("/admin-api/settings/test-group", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const sent = await sendMessage(
    runtime.botToken,
    runtime.managerGroupId,
    TELEGRAM_TEST_GROUP_MESSAGE(new Date().toISOString())
  );
  await recordEvent({ eventType: "ticket_group_test_sent", payload: { manager_group_id: runtime.managerGroupId, message_id: sent.message_id } });
  return { ok: true, data: { messageId: sent.message_id } };
});

app.get("/admin-api/telegram/webhook-info", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const webhookUrl = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/telegram/webhook`;
  const info = await getWebhookInfo(runtime.botToken);
  const normalizedExpectedUrl = webhookUrl.replace(/\/$/, "");
  const normalizedActualUrl = String(info.url || "").replace(/\/$/, "");
  return {
    ok: true,
    data: {
      expectedUrl: webhookUrl,
      actualUrl: info.url,
      matchesExpectedUrl: normalizedActualUrl === normalizedExpectedUrl,
      pendingUpdateCount: info.pending_update_count,
      lastErrorDate: info.last_error_date ?? null,
      lastErrorMessage: info.last_error_message ?? null,
      allowedUpdates: info.allowed_updates ?? []
    }
  };
});

app.post("/admin-api/telegram/set-webhook", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const webhookUrl = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/telegram/webhook`;
  const result = await setWebhook(runtime.botToken, webhookUrl, getTelegramWebhookSecret());
  await recordEvent({ eventType: "telegram_webhook_set", payload: { webhook_url: webhookUrl, source: "admin_panel" } });
  return { ok: true, data: { result, webhookUrl } };
});

app.get("/admin-api/tickets", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const query = request.query as any;
  const status = String(query.status || "open");
  return { ok: true, data: await listTickets(50, status === "all" ? undefined : status) };
});

app.get("/admin-api/tickets/:id", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const params = request.params as any;
  const ticketId = String(params.id);
  return { ok: true, data: { ticket: await getTicketById(ticketId), messages: await listMessages(ticketId, 20), events: await listEvents(ticketId, 20) } };
});

app.post("/admin-api/tickets/:id/action", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const { action } = request.body as any;
  const params = request.params as any;
  const ticketId = String(params.id);
  if (action === "close") await closeTicket(ticketId);
  else if (action === "reopen") await reopenTicket(ticketId);
  await recordEvent({ eventType: action === "close" ? "ticket_closed" : "ticket_reopened", ticketId, payload: { source: "admin_panel" } });
  return { ok: true };
});

app.post("/admin-api/tickets/:id/reply", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const { text } = request.body as any;
  const params = request.params as any;
  const ticketId = String(params.id);
  const ticket = await getTicketById(ticketId);
  const { data: userRow, error } = await supabase.from("users").select("chat_id").eq("id", ticket.user_id).single();
  if (error) throw error;
  if (text) {
    const runtime = await getRuntimeConfig();
    const supportReplyTemplate = (await getSettings(["SUPPORT_REPLY_TEMPLATE", "SUPPORT_STAFF_NAME"]));
    const replyTemplate = supportReplyTemplate.get("SUPPORT_REPLY_TEMPLATE")?.value || DEFAULT_SUPPORT_REPLY_TEMPLATE;
    const supportStaffName = supportReplyTemplate.get("SUPPORT_STAFF_NAME")?.value || DEFAULT_SUPPORT_STAFF_NAME;
    const events = await listEvents(ticketId, 20);
    const welcomeEvent = events.find((event) => {
      const payload = event.payload as any;
      return event.event_type === "welcome_started" && payload && typeof payload.staff_name === "string";
    });
    const staffName = String((welcomeEvent?.payload as any)?.staff_name || supportStaffName);
    await sendMessage(runtime.botToken, Number(userRow.chat_id), renderSupportReplyTemplate(replyTemplate, { staff_name: staffName, text: String(text) }));
    await supabase.from("messages").insert({
      ticket_id: ticketId,
      direction: "admin_to_user",
      text: String(text),
      payload: { source: "admin_panel" }
    });
    await recordEvent({ eventType: "admin_reply_delivered", ticketId, payload: { source: "admin_panel" } });
    return { ok: true };
  }
  return { ok: false, error: "text is required" };
});

app.post("/telegram/webhook", async (request, reply) => {
  const secret = request.headers["x-telegram-bot-api-secret-token"];
  if (secret !== getTelegramWebhookSecret()) {
    return reply.code(401).send({ ok: false, error: "Unauthorized" });
  }

  const result = await handleTelegramUpdate(request.body);
  return reply.send(result);
});

app.post("/telegram/set-webhook", async (_request, reply) => {
  if (env.SETUP_SECRET) {
    const provided = _request.headers["x-setup-secret"];
    if (provided !== env.SETUP_SECRET) {
      return reply.code(401).send({ ok: false, error: "Unauthorized" });
    }
  }

  const webhookUrl = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/telegram/webhook`;
  const runtime = await getRuntimeConfig();
  const result = await setWebhook(runtime.botToken, webhookUrl, getTelegramWebhookSecret());
  return reply.send({ ok: true, result, webhookUrl });
});

await app.listen({ port: env.PORT, host: "0.0.0.0" });
