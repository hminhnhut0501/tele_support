import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { env } from "./config.js";
import { createOrReplaceForumTopic, handleTelegramUpdate, isMissingForumTopicError } from "./handlers.js";
import { closeTicket, countEvents, countTickets, getMessageById, getSettings, getTicketById, insertMessage, listEvents, listMessages, listTickets, reopenTicket, recordEvent, setSetting, updateTicketTopic } from "./repositories.js";
import { deleteMessage, getChat, getChatMember, getMe, getWebhookInfo, sendMessage, setMessageReaction, setWebhook, TelegramApiError } from "./lib/telegram.js";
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
const REQUEST_FAILED_TEXT = "Request failed";
const TEST_GROUP_SENT_TEXT = "Đã gửi test message vào group.";
const SUPPORT_INBOX_DESCRIPTION = "Bot settings and webhook checks.";
const DASHBOARD_TITLE = "Tele Support";
const DASHBOARD_SUBTITLE = "Bot settings, session checks, and webhook tooling.";
const ADMIN_CONNECTION_SAMPLE = {
  ticket_no: "T20260611141702",
  full_name: "Min Nu",
  subject: "Mua gói: premium",
  username: "@minnu",
  user_id: "5080922525",
  chat_id: "5080922525",
  message: "hi",
  reply_hint: "Reply to this message to answer the user."
} as const;
const TELEGRAM_TEST_GROUP_MESSAGE = (timestamp: string) => `<b>Tele Support test</b>\nBot đã gửi được message.\nTime: ${timestamp}`;
const DEFAULT_WELCOME_MESSAGE_TEMPLATE = "⏳Đang kết nối với nhân viên hổ trợ...\n👤 Nhân viên: Minh Nhựt\n⏱️ Vui lòng chờ trong giây lát...";
const DEFAULT_WELCOME_STAFF_NAMES = ["Minh Nhựt", "Cún Support", "An Nhiên", "Hà My", "Khải Hoàn"].join("\n");
const DEFAULT_WELCOME_DURATION_SECONDS = "15";
const DEFAULT_WELCOME_INTERVAL_SECONDS = "5";
const DEFAULT_WELCOME_EFFECT_PRESET = "dots";
const DEFAULT_SUPPORT_INBOX_MODE = "group";
const DEFAULT_AUTO_CLEANUP_TOPIC_DAYS = "30";
const DEFAULT_SUPPORT_ONLINE = "true";
const DEFAULT_SUPPORT_OFFLINE_MESSAGE = "Hiện tại nhân viên đang bận. Vui lòng để lại lời nhắn, bot sẽ ghi nhận và phản hồi sớm nhất có thể.";
const CLEANUP_TOPIC_INTERVAL_MS = 24 * 60 * 60 * 1000;

function renderWelcomeFrame(template: string, frame: string) {
  return frame.replace(/\{message\}/g, template);
}

function buildWelcomeFrames(template: string, preset: string, customFramesRaw: string) {
  const customFrames = customFramesRaw
    .split(/\n+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((frame) => renderWelcomeFrame(template, frame));
  if (preset === "custom" && customFrames.length) return customFrames;
  if (preset === "pulse") return [`${template} ●○○`, `${template} ○●○`, `${template} ○○●`, `${template} ○●○`];
  if (preset === "typing") return [`${template} _`, `${template} __`, `${template} ___`, `${template} __`];
  if (preset === "scanning") return [`${template}\n▰▱▱▱`, `${template}\n▰▰▱▱`, `${template}\n▰▰▰▱`, `${template}\n▰▰▰▰`];
  if (preset === "queue") return [`${template}\nĐang kiểm tra hàng đợi`, `${template}\nĐang tìm nhân viên phù hợp`, `${template}\nĐang xác nhận trạng thái`, `${template}\nSắp hoàn tất`];
  return [template, `${template} ...`, `${template} ..`, `${template} .`];
}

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

let forumCleanupTimer: NodeJS.Timeout | null = null;
async function scheduleForumCleanupJob() {
  if (forumCleanupTimer) return;
  forumCleanupTimer = setInterval(async () => {
    try {
      const settings = await getSettings(["AUTO_CLEANUP_TOPIC_DAYS"]);
      const days = Number(settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS);
      if (!Number.isFinite(days) || days < 1) return;
      await cleanupInactiveTickets(Math.floor(days));
    } catch (error) {
      await recordEvent({
        level: "error",
        eventType: "forum_topic_cleanup_job_failed",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }, CLEANUP_TOPIC_INTERVAL_MS);
  forumCleanupTimer.unref?.();
}

function requireAdmin(request: any, reply: any) {
  if (!env.ADMIN_SECRET) return true;
  const provided = request.headers["x-admin-secret"] || request.query.secret || request.body?.secret;
  if (provided !== env.ADMIN_SECRET) {
    reply.code(401).send({ ok: false, error: "Unauthorized" });
    return false;
  }
  return true;
}

async function cleanupInactiveTickets(olderThanDays: number) {
  const runtime = await getRuntimeConfig();
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
  const openTickets = await listTickets(500, "open");
  const staleTickets: any[] = [];
  for (const ticket of openTickets) {
    const lastMessage = (await listMessages(ticket.id, 1))[0];
    const lastActiveAt = lastMessage?.created_at || ticket.updated_at || ticket.created_at;
    if (lastActiveAt && new Date(lastActiveAt).toISOString() <= cutoff) {
      staleTickets.push(ticket);
    }
  }
  let archived = 0;
  let deletedTopics = 0;
  let skipped = 0;
  for (const ticket of staleTickets) {
    const threadId = ticket.manager_topic_thread_id;
    try {
      await closeTicket(ticket.id);
      archived += 1;
      if (threadId && runtime.managerGroupId != null) {
        await import("./lib/telegram.js").then((m) => m.deleteForumTopic(runtime.botToken, runtime.managerGroupId, Number(threadId)));
        deletedTopics += 1;
      }
      await recordEvent({
        eventType: "ticket_auto_archived",
        ticketId: ticket.id,
        payload: {
          manager_group_id: runtime.managerGroupId,
          message_thread_id: threadId ?? null,
          cutoff,
          last_active_at: (await listMessages(ticket.id, 1))[0]?.created_at || ticket.updated_at || ticket.created_at
        }
      });
    } catch (error) {
      skipped += 1;
      await recordEvent({
        level: "error",
        eventType: "ticket_auto_archive_failed",
        ticketId: ticket.id,
        message: error instanceof Error ? error.message : String(error),
        payload: { manager_group_id: runtime.managerGroupId, message_thread_id: threadId ?? null }
      });
    }
  }
  return { cutoff, olderThanDays, scanned: openTickets.length, archived, deletedTopics, skipped, staleTickets: staleTickets.length };
}

async function cleanupClosedForumTopics(olderThanDays: number) {
  const runtime = await getRuntimeConfig();
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
  const closedTickets = await listTickets(500, "closed");
  const staleTickets = closedTickets.filter((ticket) => {
    const closedAt = ticket.closed_at || ticket.updated_at || ticket.created_at;
    return closedAt && new Date(closedAt).toISOString() <= cutoff;
  });
  let deleted = 0;
  let skipped = 0;
  for (const ticket of staleTickets) {
    const threadId = ticket.manager_topic_thread_id;
    if (!threadId || runtime.managerGroupId == null) {
      skipped += 1;
      continue;
    }
    try {
      await import("./lib/telegram.js").then((m) => m.deleteForumTopic(runtime.botToken, runtime.managerGroupId, Number(threadId)));
      deleted += 1;
      await recordEvent({
        eventType: "forum_topic_auto_deleted",
        ticketId: ticket.id,
        payload: { manager_group_id: runtime.managerGroupId, message_thread_id: threadId, closed_at: ticket.closed_at }
      });
    } catch (error) {
      skipped += 1;
      await recordEvent({
        level: "error",
        eventType: "forum_topic_auto_delete_failed",
        ticketId: ticket.id,
        message: error instanceof Error ? error.message : String(error),
        payload: { manager_group_id: runtime.managerGroupId, message_thread_id: threadId }
      });
    }
  }
  return { cutoff, olderThanDays, scanned: staleTickets.length, deleted, skipped };
}

function isProbeSafeTopicError(error: unknown) {
  if (!(error instanceof TelegramApiError)) return false;
  const description = error.description.toLowerCase();
  return description.includes("message thread not found") || description.includes("message thread is closed") || description.includes("topic not found") || description.includes("forum topic not found");
}

async function probeOpenForumTopics() {
  const runtime = await getRuntimeConfig();
  const openTickets = await listTickets(200, "open");
  const topicTickets = openTickets.filter((ticket) => ticket.manager_topic_thread_id);
  const chat = await getChat(runtime.botToken, runtime.managerGroupId);
      if (!chat.is_forum) {
        await recordEvent({
          level: "warn",
          eventType: "forum_topic_probe_skipped",
          message: "Manager group is not a forum",
          payload: { manager_group_id: runtime.managerGroupId, reason: "not_forum" }
        });
        return { scanned: topicTickets.length, healthy: 0, recreated: 0, skipped: topicTickets.length };
      }
  const me = await getMe(runtime.botToken);
  const member = await getChatMember(runtime.botToken, runtime.managerGroupId, me.id);
  const canManageTopics = member.can_manage_topics === true;
  let scanned = 0;
  let healthy = 0;
  let recreated = 0;
  let skipped = 0;
  if (!canManageTopics) {
      await recordEvent({
        level: "warn",
        eventType: "forum_topic_probe_skipped",
        message: "Bot lacks can_manage_topics",
        payload: { manager_group_id: runtime.managerGroupId, bot_status: member.status, reason: "missing_manage_topics" }
      });
      return { scanned: topicTickets.length, healthy: 0, recreated: 0, skipped: topicTickets.length };
  }
  for (const ticket of topicTickets) {
    scanned += 1;
    const threadId = Number(ticket.manager_topic_thread_id);
    if (!Number.isFinite(threadId)) {
      skipped += 1;
      continue;
    }
    try {
      const probe = await sendMessage(runtime.botToken, runtime.managerGroupId, "·", { messageThreadId: threadId });
      await deleteMessage(runtime.botToken, runtime.managerGroupId, probe.message_id).catch((error) => {
        console.error("failed to delete probe message", error);
      });
      healthy += 1;
      await recordEvent({
        eventType: "forum_topic_probe_ok",
        ticketId: ticket.id,
        payload: { manager_group_id: runtime.managerGroupId, message_thread_id: threadId, ticket_no: ticket.ticket_no, topic_name: ticket.manager_topic_name || null }
      });
    } catch (error) {
      if (isProbeSafeTopicError(error) || isMissingForumTopicError(error)) {
        const oldThreadId = threadId;
        const oldTicketNo = ticket.ticket_no;
        await recordEvent({
          level: "warn",
          eventType: "forum_topic_probe_stale",
          ticketId: ticket.id,
          message: error instanceof Error ? error.message : String(error),
          payload: { manager_group_id: runtime.managerGroupId, old_message_thread_id: oldThreadId, ticket_no: oldTicketNo, topic_name: ticket.manager_topic_name || null }
        });
        await updateTicketTopic(ticket.id, {
          managerTopicThreadId: null,
          managerTopicName: null,
          managerTopicMessageId: null
        });
        await recordEvent({
          eventType: "forum_topic_probe_marked_stale",
          ticketId: ticket.id,
          payload: {
            manager_group_id: runtime.managerGroupId,
            old_message_thread_id: oldThreadId,
            old_ticket_no: oldTicketNo,
            topic_name: ticket.manager_topic_name || null
          }
        });
        recreated += 1;
        continue;
      }
      skipped += 1;
      await recordEvent({
        level: "error",
        eventType: "forum_topic_probe_failed",
        ticketId: ticket.id,
        message: error instanceof Error ? error.message : String(error),
        payload: { manager_group_id: runtime.managerGroupId, message_thread_id: threadId, ticket_no: ticket.ticket_no, topic_name: ticket.manager_topic_name || null }
      });
    }
  }
  return { scanned, healthy, recreated, skipped };
}

let forumTopicProbeTimer: NodeJS.Timeout | null = null;
async function scheduleForumTopicProbeJob() {
  if (forumTopicProbeTimer) return;
  forumTopicProbeTimer = setInterval(async () => {
    try {
      const settings = await getSettings(["SUPPORT_INBOX_MODE"]);
      const mode = String(settings.get("SUPPORT_INBOX_MODE")?.value || DEFAULT_SUPPORT_INBOX_MODE).toLowerCase();
      if (mode !== "forum") return;
      const result = await probeOpenForumTopics();
      await recordEvent({ eventType: "forum_topic_probe_run", payload: result });
    } catch (error) {
      await recordEvent({
        level: "error",
        eventType: "forum_topic_probe_job_failed",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }, 30 * 60 * 1000);
  forumTopicProbeTimer.unref?.();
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
.bot-config select,.bot-config textarea{background:#1f2937;border:1px solid #344054;color:#fff;border-radius:8px;padding:10px}
.bot-config button{background:#263244;color:#fff;border-radius:8px;padding:9px 10px;text-align:left}
.bot-config .good{color:#86efac}
.bot-config .bad{color:#fca5a5}
.mini-card{background:#111827;border:1px solid rgba(255,255,255,.12);border-radius:8px;display:grid;gap:6px;padding:10px}
.mini-card strong{font-size:13px}
.mini-card span{color:#cbd5e1;font-size:12px;line-height:1.35}
.nav{display:grid;gap:8px}
.nav button{background:#1f2937;color:#d0d5dd;border-radius:8px;padding:10px 12px;text-align:left}
.nav button.active,.nav button:hover{background:#263244;color:#fff}
.main{padding:24px;display:grid;gap:18px}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:16px}
.header-meta{align-items:center;display:flex;gap:10px;flex-wrap:nowrap;justify-content:space-between;width:100%}
.header-left,.header-right{align-items:center;display:flex;gap:10px;flex-wrap:nowrap;min-width:0}
.header-left{justify-content:flex-start}
.header-right{justify-content:flex-end;margin-left:auto}
.pill{align-items:center;background:#eef2f7;border:1px solid var(--line);border-radius:999px;color:var(--ink);display:inline-flex;font-size:12px;font-weight:800;gap:6px;min-height:30px;padding:4px 10px}
.pill.good{background:#ecfdf3;color:var(--good);border-color:#abefc6}
.pill.bad{background:#fef3f2;color:var(--danger);border-color:#fecdca}
.pill.support-state{font-size:14px;min-height:40px;padding:8px 14px;letter-spacing:.02em}
.pill.support-state.good{background:#0f5132;border-color:#15803d;color:#a7f3d0}
.pill.support-state.bad{background:#7f1d1d;border-color:#dc2626;color:#fecaca}
.pill.support-countdown{font-size:13px;min-height:28px;padding:4px 10px;background:#111827;border-color:#374151;color:#e5e7eb}
.pill.support-countdown.good{background:#0f172a;border-color:#334155;color:#cbd5e1}
.support-stack{display:flex;gap:8px;align-items:center;flex-wrap:nowrap}
.support-menu{position:relative}
.support-menu summary{list-style:none}
.support-menu summary::-webkit-details-marker{display:none}
.support-menu-panel{position:absolute;right:0;top:calc(100% + 8px);z-index:20;background:#111827;border:1px solid rgba(255,255,255,.12);border-radius:14px;box-shadow:0 20px 40px rgba(0,0,0,.26);padding:12px;width:280px;display:grid;gap:10px}
.support-menu-panel input{width:100%;background:#fff;border:1px solid var(--line);border-radius:10px;padding:9px 10px}
.support-menu-actions{display:flex;gap:8px;flex-wrap:nowrap;align-items:center}
.support-menu-actions .btn{min-width:64px;justify-content:center;padding-left:10px;padding-right:10px}
.tabs{display:flex;gap:8px;flex-wrap:wrap}
.tabs button{background:#e8eef3;border:1px solid transparent;border-radius:8px;color:var(--ink);font-weight:800;min-height:38px;padding:8px 12px}
.tabs button.active{background:var(--accent);border-color:var(--accent);color:#fff}
.screen.hidden{display:none}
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
      <textarea id="supportOfflineMessage" placeholder="${DEFAULT_SUPPORT_OFFLINE_MESSAGE}" style="min-height:80px;background:#1f2937;border:1px solid #344054;color:#fff;border-radius:8px;padding:10px"></textarea>
      <input id="managerGroupId" placeholder="${MANAGER_GROUP_ID_PLACEHOLDER}" />
      <select id="supportInboxMode" style="background:#1f2937;border:1px solid #344054;color:#fff;border-radius:8px;padding:10px">
        <option value="group">Group cũ - reply theo message</option>
        <option value="forum">Forum topic - mỗi ticket một topic</option>
      </select>
      <button onclick="saveSettings()">Save bot settings</button>
      <button onclick="toggleSupportOnline()">Bật/tắt online</button>
      <button onclick="setSupportOnlineFor(1)">Bật 1h</button>
      <button onclick="setSupportOnlineFor(4)">Bật 4h</button>
      <button onclick="testBot()">Test bot token</button>
      <button onclick="testGroup()">Test group message</button>
      <button onclick="testForumTopic()">Test forum topic</button>
      <small id="botConfigStatus">${BOT_CONFIG_PENDING_TEXT}</small>
    </div>
    <small id="status">Ready</small>
  </aside>
  <main class="main">
    <div class="topbar">
      <div class="title">
        <h1>${DASHBOARD_TITLE}</h1>
        <p>${DASHBOARD_SUBTITLE}</p>
      </div>
      <div class="header-meta">
        <div class="header-left">
          <span class="pill" id="inboxModeBadge">GROUP</span>
          <span class="status-pill"><span class="dot warn" id="settingsBackendDot"></span><span>Kiểm tra bot và webhook tại đây</span></span>
        </div>
        <div class="header-right">
          <div class="support-stack">
            <span class="pill support-state" id="supportOnlineHeaderBadge">SUPPORT ON</span>
            <span class="pill support-countdown" id="supportOnlineCountdownBadge">Còn 0m</span>
          </div>
          <label class="status-switch">
            <span class="label">Support</span>
            <div class="switch">
              <input id="supportOnline" type="checkbox" onchange="toggleSupportOnline()" />
              <span class="slider"></span>
            </div>
          </label>
          <div class="time-control">
            <input id="supportOnlineDurationMinutes" type="number" min="1" step="5" placeholder="60 phút" style="background:#fff;border:1px solid var(--line);border-radius:10px;padding:9px 10px;width:86px;min-width:86px" />
            <div class="support-menu-actions">
              <button class="btn secondary" onclick="saveSettings()">Lưu</button>
              <button class="btn secondary" onclick="setSupportOnlineFor(1)">+1h</button>
              <button class="btn secondary" onclick="setSupportOnlineFor(4)">+4h</button>
            </div>
          </div>
          <button class="btn secondary" onclick="loadDashboard()">Làm mới</button>
        </div>
      </div>
    </div>
    <div id="ticketsScreen" class="screen">
    <div class="metrics">
      <div class="metric"><span>Total tickets</span><strong id="mTotal">-</strong></div>
      <div class="metric"><span>Open</span><strong id="mOpen">-</strong></div>
      <div class="metric"><span>Closed</span><strong id="mClosed">-</strong></div>
      <div class="metric"><span>Recent errors</span><strong id="mErrors">-</strong></div>
    </div>
    <div class="workspace">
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
          <input id="search" class="search" placeholder="Search ticket, user, subject" oninput="renderTickets()" />
        </div>
        <div id="tickets" class="ticket-list"></div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2>Ticket Detail</h2>
          <span class="muted" id="detailStatus">No ticket selected</span>
        </div>
        <div id="detail" class="panel-body"><div class="empty"><strong>Chọn một ticket để bắt đầu.</strong>Bạn sẽ thấy thông tin user, khung trả lời nhanh, lịch sử hội thoại và nhật ký xử lý tại đây.</div></div>
      </div>
    </div>
    </div>
    <div id="settingsScreen" class="screen hidden">
      <div class="panel">
        <div class="panel-head">
          <h2>Bot status</h2>
          <span class="muted">Settings and topic readiness</span>
        </div>
        <div class="panel-body" style="display:grid;gap:14px">
          <div class="mini-card">
            <strong>Forum topic test</strong>
            <span id="forumTopicCardText">Chưa kiểm tra. Bấm nút test ở sidebar để xác minh group hỗ trợ.</span>
            <span id="forumTopicCardState" class="pill">PENDING</span>
          </div>
          <div class="mini-card">
            <strong>Bot session</strong>
            <span>Bot token, group id và chế độ inbox đang được lưu ở sidebar.</span>
          </div>
        </div>
      </div>
    </div>
  </main>
</div>
<script>
let selectedTicket = null;
let allTickets = [];
let currentFilter = 'open';
let currentScreen = 'tickets';
const el = (id) => document.getElementById(id);
const secret = () => el('secret').value.trim();
function formatRemainingTime(untilValue){
  if (!untilValue) return 'Không giới hạn';
  const untilMs = new Date(untilValue).getTime();
  if (!Number.isFinite(untilMs)) return 'Không giới hạn';
  const diffMs = untilMs - Date.now();
  if (diffMs <= 0) return 'Đã hết hạn';
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(days + 'd');
  if (hours) parts.push(hours + 'h');
  if (minutes || !parts.length) parts.push(minutes + 'm');
  return 'Còn ' + parts.join(' ');
}
function remainingMinutes(untilValue){
  if (!untilValue) return '';
  const untilMs = new Date(untilValue).getTime();
  if (!Number.isFinite(untilMs)) return '';
  const diff = Math.ceil((untilMs - Date.now()) / 60000);
  return diff > 0 ? String(diff) : '';
}
function h(value){
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#039;");
}
async function api(path, options={}) {
  const res = await fetch(path, { ...options, headers: { 'content-type': 'application/json', 'x-admin-secret': secret(), ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || REQUEST_FAILED_TEXT);
  return data;
}
function setStatus(text){ const node = el('status'); if (node) node.textContent = text; }
function setScreen(screen){
  currentScreen = screen;
  el('ticketsScreen')?.classList.toggle('hidden', screen !== 'tickets');
  el('settingsScreen')?.classList.toggle('hidden', screen !== 'settings');
  el('tabTickets')?.classList.toggle('active', screen === 'tickets');
  el('tabSettings')?.classList.toggle('active', screen === 'settings');
}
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
    '<div class="ticket-meta">'+h(t.full_name || t.username || t.telegram_user_id || 'Unknown user')+'</div>',
    '<div class="ticket-meta">'+h(t.subject || 'No subject')+'</div>',
    '<div class="ticket-meta">'+h(new Date(t.updated_at || t.created_at).toLocaleString())+'</div>'
  ].join('');
  div.onclick = () => loadDetail(t.id);
  return div;
}
function renderTickets(){
  const q = el('search').value.trim().toLowerCase();
  const box = el('tickets');
  box.innerHTML = '';
  const visible = allTickets.filter(t => !q || [t.ticket_no, t.full_name, t.username, t.telegram_user_id, t.status, t.subject].join(' ').toLowerCase().includes(q));
  visible.forEach(t => box.appendChild(ticketItem(t)));
  if (!visible.length) box.innerHTML = '<div class="empty">Không có ticket phù hợp.</div>';
  const queueCount = el('queueCount'); if (queueCount) queueCount.textContent = String(visible.length);
}
async function loadTickets(filter='open') {
  try {
    setStatus('Loading tickets...');
    const data = await api('/admin-api/tickets?status='+encodeURIComponent(filter));
    allTickets = data.data || [];
    renderTickets();
    setStatus('Loaded '+allTickets.length+' tickets');
  } catch (error) {
    setStatus(error.message);
    el('tickets').innerHTML = '<div class="empty">'+h(error.message)+'</div>';
  }
}
async function loadDetail(id) {
  try {
    setStatus('Loading detail...');
    const data = await api('/admin-api/tickets/'+encodeURIComponent(id));
    selectedTicket = data.data.ticket;
    renderTickets();
    const d = data.data;
    const ticketNo = String(d.ticket.ticket_no || '');
    const ticketId = String(d.ticket.id || '');
    const userId = String(d.ticket.telegram_user_id || '');
    const detailStatus = el('detailStatus'); if (detailStatus) detailStatus.textContent = d.ticket.status || 'Selected';
    el('detail').innerHTML = [
      '<div class="detail-grid">',
      '<div class="profile">',
      '<h2>'+h(ticketNo || 'Ticket')+'</h2>',
      '<div class="profile-row"><span>'+h(d.ticket.status || '-')+'</span><span>'+h(d.ticket.full_name || d.ticket.username || d.ticket.telegram_user_id || 'Unknown user')+'</span><span>'+h(userId)+'</span></div>',
      '<p class="muted">'+h(d.ticket.subject || 'No subject')+'</p>',
      '<div class="actions"><button class="btn" onclick="act(&quot;'+ticketId+'&quot;,&quot;close&quot;)">Close</button><button class="btn secondary" onclick="act(&quot;'+ticketId+'&quot;,&quot;reopen&quot;)">Reopen</button><button class="btn secondary" onclick="copyText(&quot;'+userId+'&quot;)">Copy ID</button><a class="btn secondary" href="tg://user?id='+esc(userId)+'">Jump to user</a></div>',
      '</div>',
      '<div class="composer"><textarea id="replyText" placeholder="Nhập câu trả lời ngắn gọn, rõ ý..."></textarea><div class="actions"><button class="btn" onclick="reply(&quot;'+ticketId+'&quot;)">Gửi trả lời</button><button class="btn secondary" onclick="templateReply()">Mẫu nhanh</button></div></div>',
      '<h3>Conversation</h3>',
      '<div class="timeline">',
      ...(d.messages || []).map((m) => '<div class="message '+(m.direction === "admin_to_user" ? "admin" : "user")+'"><div class="item-head"><strong>'+h(m.direction === "admin_to_user" ? "Admin" : "User")+'</strong><span>'+h(new Date(m.created_at).toLocaleString())+'</span></div><div class="item-body">'+h(String(m.text || 'Media/message'))+'</div></div>'),
      '</div>',
      '<h3>Recent Activity</h3>',
      '<div class="timeline">',
      ...(d.events || []).map((e) => '<div class="event"><div class="item-head"><strong>'+h(e.event_type)+'</strong><span>'+h(new Date(e.created_at).toLocaleString())+'</span></div><div class="item-body">'+h(e.message || summarize(e.payload))+'</div></div>'),
      '</div>',
      '</div>'
    ].join('');
    setStatus('Loaded detail');
  } catch (error) {
    setStatus(error.message);
    el('detail').innerHTML = '<div class="empty">'+h(error.message)+'</div>';
  }
}
function summarize(payload){ if(!payload) return ''; if(payload.sent_message_id) return 'Sent message #'+payload.sent_message_id; if(payload.source) return 'Source: '+payload.source; return 'Recorded'; }
function templateReply(){ const box = el('replyText'); if (box) box.value = 'Xin chào, mình đang kiểm tra ticket của bạn. Bạn cho mình thêm một chút thông tin nhé.'; }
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
    setStatus('Reply sent');
  } catch (error) { setStatus(error.message); }
}
async function copyText(text){ await navigator.clipboard.writeText(String(text)); setStatus('Copied'); }
async function loadSettings(){
  try {
  const data = await api('/admin-api/settings');
  const s = data.data || {};
  el('managerGroupId').value = s.managerGroupId || '';
  if (el('supportOnline')) {
    el('supportOnline').checked = s.supportOnline !== false;
    el('supportOnline').value = s.supportOnline === false ? 'false' : 'true';
  }
  if (el('supportOnlineDurationMinutes')) {
    const until = String(s.supportOnlineUntil || '').trim();
    el('supportOnlineDurationMinutes').value = until ? remainingMinutes(until) : '';
  }
  if (el('supportOfflineMessage')) el('supportOfflineMessage').value = s.supportOfflineMessage || '${DEFAULT_SUPPORT_OFFLINE_MESSAGE}';
  if (el('supportInboxMode')) el('supportInboxMode').value = s.supportInboxMode || DEFAULT_SUPPORT_INBOX_MODE;
    const mode = String(s.supportInboxMode || DEFAULT_SUPPORT_INBOX_MODE).toUpperCase();
    const badge = el('inboxModeBadge');
    if (badge) {
      badge.textContent = mode;
      badge.className = 'pill ' + (mode === 'FORUM' ? 'good' : '');
    }
    el('botToken').placeholder = s.hasBotToken ? BOT_TOKEN_SAVED_PLACEHOLDER : BOT_TOKEN_DEFAULT_PLACEHOLDER;
    el('botConfigStatus').innerHTML = '<span class="'+(s.hasBotToken ? 'good' : 'bad')+'">'+(s.hasBotToken ? BOT_CONFIG_SAVED_TEXT : BOT_CONFIG_MISSING_TEXT)+'</span>';
    const supportOnlineValue = el('supportOnline') ? Boolean(el('supportOnline').checked) : true;
  const supportOnlineUntilValue = el('supportOnlineDurationMinutes') ? String(el('supportOnlineDurationMinutes').value || '').trim() : '';
  el('botConfigStatus').innerHTML += '<br/><span class="'+(supportOnlineValue ? 'good' : 'bad')+'">Support '+(supportOnlineValue ? 'ON' : 'OFF')+'</span> <span class="good">'+formatRemainingTime(supportOnlineUntilValue)+'</span>';
    const headerBadge = el('supportOnlineHeaderBadge');
    if (headerBadge) {
      headerBadge.textContent = supportOnlineValue ? 'SUPPORT ON' : 'SUPPORT OFF';
      headerBadge.className = 'pill support-state ' + (supportOnlineValue ? 'good' : 'bad');
    }
    const countdownBadge = el('supportOnlineCountdownBadge');
    if (countdownBadge) {
      countdownBadge.textContent = formatRemainingTime(supportOnlineUntilValue);
      countdownBadge.className = 'pill support-countdown ' + (supportOnlineUntilValue ? 'good' : '');
    }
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
        managerGroupId: el('managerGroupId').value.trim(),
        supportOnline: el('supportOnline')?.checked ?? true,
        supportOnlineUntil: el('supportOnlineDurationMinutes')?.value ? new Date(Date.now() + Number(el('supportOnlineDurationMinutes').value) * 60000).toISOString() : '',
        supportOfflineMessage: el('supportOfflineMessage')?.value.trim() || '',
        supportInboxMode: el('supportInboxMode')?.value || DEFAULT_SUPPORT_INBOX_MODE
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
async function testForumTopic(){
  try {
    const data = await api('/admin-api/settings/test-forum-topic', { method:'POST', body:'{}' });
    el('botConfigStatus').innerHTML = '<span class="good">Forum topic OK: #'+h(String(data.data?.messageThreadId || ''))+'</span>';
    const cardText = el('forumTopicCardText');
    const cardState = el('forumTopicCardState');
    if (cardText) cardText.textContent = 'Group forum hoạt động. Topic test #' + String(data.data?.messageThreadId || '');
    if (cardState) { cardState.textContent = 'PASS'; cardState.className = 'pill good'; }
  } catch (error) {
    el('botConfigStatus').innerHTML = '<span class="bad">'+h(error.message)+'</span>';
    const cardText = el('forumTopicCardText');
    const cardState = el('forumTopicCardState');
    if (cardText) cardText.textContent = 'Chưa sẵn sàng: ' + String(error.message || '');
    if (cardState) { cardState.textContent = 'FAIL'; cardState.className = 'pill bad'; }
  }
}
async function toggleSupportOnline(){
  const node = el('supportOnline');
  if (!node) return;
  const next = node.checked;
  node.value = next ? 'true' : 'false';
  if (!next) {
    const untilNode = el('supportOnlineDurationMinutes');
    if (untilNode) untilNode.value = '';
  }
  await saveSettings();
}
async function setSupportOnlineFor(hours){
  const node = el('supportOnline');
  if (node) { node.checked = true; node.value = 'true'; }
  const untilNode = el('supportOnlineDurationMinutes');
  if (untilNode) {
    untilNode.value = String(Number(hours) * 60);
  }
  await saveSettings();
}
async function loadSummary(){
  try {
    const data = await api('/admin-api/summary');
    const total = el('mTotal'); if (total) total.textContent = data.data.total;
    const open = el('mOpen'); if (open) open.textContent = data.data.open;
    const closed = el('mClosed'); if (closed) closed.textContent = data.data.closed;
    const errors = el('mErrors'); if (errors) errors.textContent = data.data.errors;
  } catch (error) { setStatus(error.message); }
}
async function loadDashboard(){
  setScreen('tickets');
  await loadSettings();
  await loadSummary();
  await loadTickets(currentFilter);
  setScreen(currentScreen);
  setStatus("Ready");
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

app.get("/admin-api/settings", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const settings = await getSettings(["BOT_TOKEN", "BOT_TOKENS", "MANAGER_GROUP_ID", "MANAGER_MESSAGE_TEMPLATE", "SUPPORT_REPLY_TEMPLATE", "WELCOME_MESSAGE_TEMPLATE", "WELCOME_FINAL_TEMPLATE", "WELCOME_ENABLED", "WELCOME_STAFF_NAMES", "WELCOME_DURATION_SECONDS", "WELCOME_INTERVAL_SECONDS", "WELCOME_EFFECT_PRESET", "WELCOME_CUSTOM_FRAMES", "SUPPORT_INBOX_MODE", "AUTO_CLEANUP_TOPIC_DAYS", "SUPPORT_ONLINE", "SUPPORT_ONLINE_UNTIL", "SUPPORT_OFFLINE_MESSAGE"]);
  const storedToken = settings.get("BOT_TOKEN")?.value || "";
  const storedTokens = settings.get("BOT_TOKENS")?.value || "";
  const storedManagerGroupId = settings.get("MANAGER_GROUP_ID")?.value || "";
  const storedMessageTemplate = settings.get("MANAGER_MESSAGE_TEMPLATE")?.value || "";
  const storedSupportReplyTemplate = settings.get("SUPPORT_REPLY_TEMPLATE")?.value || "";
  const storedWelcomeTemplate = settings.get("WELCOME_MESSAGE_TEMPLATE")?.value || "";
  const storedWelcomeEnabled = settings.get("WELCOME_ENABLED")?.value || "";
  const storedWelcomeStaffNames = settings.get("WELCOME_STAFF_NAMES")?.value || "";
  const storedWelcomeDurationSeconds = settings.get("WELCOME_DURATION_SECONDS")?.value || "";
  const storedWelcomeIntervalSeconds = settings.get("WELCOME_INTERVAL_SECONDS")?.value || "";
  const storedWelcomeEffectPreset = settings.get("WELCOME_EFFECT_PRESET")?.value || "";
  const storedWelcomeCustomFrames = settings.get("WELCOME_CUSTOM_FRAMES")?.value || "";
  const storedWelcomeFinalTemplate = settings.get("WELCOME_FINAL_TEMPLATE")?.value || "";
  const storedSupportInboxMode = settings.get("SUPPORT_INBOX_MODE")?.value || "";
  const storedAutoCleanupTopicDays = settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || "";
  const storedSupportOnline = settings.get("SUPPORT_ONLINE")?.value || "";
  const storedSupportOnlineUntil = settings.get("SUPPORT_ONLINE_UNTIL")?.value || "";
  const storedSupportOfflineMessage = settings.get("SUPPORT_OFFLINE_MESSAGE")?.value || "";
  const supportOnlineUntilMs = storedSupportOnlineUntil ? new Date(storedSupportOnlineUntil).getTime() : NaN;
  const supportOnlineEffective = (storedSupportOnline ? storedSupportOnline === "true" : DEFAULT_SUPPORT_ONLINE === "true") && (!Number.isFinite(supportOnlineUntilMs) || supportOnlineUntilMs > Date.now());
  const welcomeStaffNames = storedWelcomeStaffNames || DEFAULT_WELCOME_STAFF_NAMES;
  return {
    ok: true,
    data: {
      hasBotToken: Boolean(storedToken || storedTokens || env.BOT_TOKEN),
      botTokens: storedTokens || storedToken || env.BOT_TOKEN,
      managerGroupId: storedManagerGroupId || String(env.MANAGER_GROUP_ID),
      managerMessageTemplate: storedMessageTemplate || DEFAULT_MANAGER_MESSAGE_TEMPLATE,
      supportReplyTemplate: storedSupportReplyTemplate || "👤 {staff_name}\n\nSupport reply:\n{text}",
      welcomeMessageTemplate: storedWelcomeTemplate || DEFAULT_WELCOME_MESSAGE_TEMPLATE,
      welcomeFinalTemplate: storedWelcomeFinalTemplate || "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.",
      welcomeEnabled: storedWelcomeEnabled ? storedWelcomeEnabled === "true" : true,
      welcomeStaffNames,
      welcomeDurationSeconds: storedWelcomeDurationSeconds || DEFAULT_WELCOME_DURATION_SECONDS,
      welcomeIntervalSeconds: storedWelcomeIntervalSeconds || DEFAULT_WELCOME_INTERVAL_SECONDS,
      welcomeEffectPreset: storedWelcomeEffectPreset || DEFAULT_WELCOME_EFFECT_PRESET,
      welcomeCustomFrames: storedWelcomeCustomFrames,
      supportInboxMode: storedSupportInboxMode || DEFAULT_SUPPORT_INBOX_MODE,
      autoCleanupTopicDays: storedAutoCleanupTopicDays || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS,
      supportOnline: supportOnlineEffective,
      supportOnlineUntil: Number.isFinite(supportOnlineUntilMs) ? new Date(supportOnlineUntilMs).toISOString() : "",
      supportOfflineMessage: storedSupportOfflineMessage || DEFAULT_SUPPORT_OFFLINE_MESSAGE,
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
  const supportReplyTemplate = typeof body?.supportReplyTemplate === "string" ? String(body.supportReplyTemplate).trim() : "";
  const welcomeMessageTemplate = typeof body?.welcomeMessageTemplate === "string" ? String(body.welcomeMessageTemplate).trim() : "";
  const welcomeFinalTemplate = typeof body?.welcomeFinalTemplate === "string" ? String(body.welcomeFinalTemplate).trim() : "";
  const welcomeEnabled = typeof body?.welcomeEnabled === "boolean" ? body.welcomeEnabled : undefined;
  const welcomeStaffNames = typeof body?.welcomeStaffNames === "string" ? String(body.welcomeStaffNames).trim() : "";
  const welcomeDurationSeconds = typeof body?.welcomeDurationSeconds === "string" ? String(body.welcomeDurationSeconds).trim() : "";
  const welcomeIntervalSeconds = typeof body?.welcomeIntervalSeconds === "string" ? String(body.welcomeIntervalSeconds).trim() : "";
  const welcomeEffectPreset = typeof body?.welcomeEffectPreset === "string" ? String(body.welcomeEffectPreset).trim().toLowerCase() : "";
  const hasWelcomeCustomFrames = Object.prototype.hasOwnProperty.call(body || {}, "welcomeCustomFrames");
  const welcomeCustomFrames = hasWelcomeCustomFrames && typeof body?.welcomeCustomFrames === "string" ? String(body.welcomeCustomFrames).trim() : "";
  const supportInboxMode = typeof body?.supportInboxMode === "string" ? String(body.supportInboxMode).trim().toLowerCase() : "";
  const autoCleanupTopicDays = typeof body?.autoCleanupTopicDays === "string" ? String(body.autoCleanupTopicDays).trim() : "";
  const supportOnline = typeof body?.supportOnline === "boolean" ? body.supportOnline : undefined;
  const supportOnlineUntil = typeof body?.supportOnlineUntil === "string" ? String(body.supportOnlineUntil).trim() : "";
  const supportOfflineMessage = typeof body?.supportOfflineMessage === "string" ? String(body.supportOfflineMessage).trim() : "";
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
  if (supportReplyTemplate) {
    await setSetting("SUPPORT_REPLY_TEMPLATE", supportReplyTemplate);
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
  if (welcomeEffectPreset) {
    if (!["dots", "pulse", "typing", "scanning", "queue", "custom"].includes(welcomeEffectPreset)) return reply.code(400).send({ ok: false, error: "WELCOME_EFFECT_PRESET is invalid" });
    await setSetting("WELCOME_EFFECT_PRESET", welcomeEffectPreset);
  }
  if (hasWelcomeCustomFrames) {
    await setSetting("WELCOME_CUSTOM_FRAMES", welcomeCustomFrames);
  }
  if (supportInboxMode) {
    if (!["group", "forum"].includes(supportInboxMode)) return reply.code(400).send({ ok: false, error: "SUPPORT_INBOX_MODE must be group or forum" });
    await setSetting("SUPPORT_INBOX_MODE", supportInboxMode);
  }
  if (typeof supportOnline === "boolean") {
    await setSetting("SUPPORT_ONLINE", String(supportOnline));
  }
  if (supportOnlineUntil) {
    const untilMs = new Date(supportOnlineUntil).getTime();
    if (!Number.isFinite(untilMs)) return reply.code(400).send({ ok: false, error: "SUPPORT_ONLINE_UNTIL must be a valid ISO datetime" });
    await setSetting("SUPPORT_ONLINE_UNTIL", new Date(untilMs).toISOString());
  } else {
    await setSetting("SUPPORT_ONLINE_UNTIL", "");
  }
  if (supportOfflineMessage) {
    await setSetting("SUPPORT_OFFLINE_MESSAGE", supportOfflineMessage);
  }
  if (autoCleanupTopicDays) {
    const parsed = Number(autoCleanupTopicDays);
    if (!Number.isFinite(parsed) || parsed < 1) return reply.code(400).send({ ok: false, error: "AUTO_CLEANUP_TOPIC_DAYS must be a positive number" });
    await setSetting("AUTO_CLEANUP_TOPIC_DAYS", String(Math.floor(parsed)));
  }
  await recordEvent({ eventType: "settings_updated", payload: { changed: { botToken: Boolean(botToken), botTokens: Boolean(botTokens), managerGroupId: Boolean(managerGroupId), managerMessageTemplate: Boolean(managerMessageTemplate), supportReplyTemplate: Boolean(supportReplyTemplate), welcomeMessageTemplate: Boolean(welcomeMessageTemplate), welcomeFinalTemplate: Boolean(welcomeFinalTemplate), welcomeEnabled: typeof welcomeEnabled === "boolean", welcomeStaffNames: Boolean(welcomeStaffNames), welcomeDurationSeconds: Boolean(welcomeDurationSeconds), welcomeIntervalSeconds: Boolean(welcomeIntervalSeconds), welcomeEffectPreset: Boolean(welcomeEffectPreset), welcomeCustomFrames: Boolean(welcomeCustomFrames), supportInboxMode: Boolean(supportInboxMode), autoCleanupTopicDays: Boolean(autoCleanupTopicDays), supportOnline: typeof supportOnline === "boolean", supportOnlineUntil: Boolean(supportOnlineUntil), supportOfflineMessage: Boolean(supportOfflineMessage) } } });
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
  await setSetting("WELCOME_EFFECT_PRESET", DEFAULT_WELCOME_EFFECT_PRESET);
  await setSetting("WELCOME_CUSTOM_FRAMES", "");
  await recordEvent({ eventType: "welcome_timing_reset", payload: { source: "admin_panel" } });
  return { ok: true, data: { welcomeDurationSeconds: DEFAULT_WELCOME_DURATION_SECONDS, welcomeIntervalSeconds: DEFAULT_WELCOME_INTERVAL_SECONDS, welcomeEffectPreset: DEFAULT_WELCOME_EFFECT_PRESET, welcomeCustomFrames: "" } };
});

app.post("/admin-api/settings/welcome-template/preview", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = request.body as any;
  const welcomeEnabled = typeof body?.welcomeEnabled === "boolean" ? body.welcomeEnabled : true;
  const welcomeMessageTemplate = String(body?.welcomeMessageTemplate || DEFAULT_WELCOME_MESSAGE_TEMPLATE).trim();
  const welcomeFinalTemplate = String(body?.welcomeFinalTemplate || "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.").trim();
  const welcomeDurationSeconds = String(body?.welcomeDurationSeconds || DEFAULT_WELCOME_DURATION_SECONDS).trim();
  const welcomeIntervalSeconds = String(body?.welcomeIntervalSeconds || DEFAULT_WELCOME_INTERVAL_SECONDS).trim();
  const welcomeEffectPreset = String(body?.welcomeEffectPreset || DEFAULT_WELCOME_EFFECT_PRESET).trim().toLowerCase();
  const welcomeCustomFrames = String(body?.welcomeCustomFrames || "").trim();
  const welcomeStaffNames = String(body?.welcomeStaffNames || DEFAULT_WELCOME_STAFF_NAMES)
    .split(/\n+/)
    .map((item: string) => item.trim())
    .filter(Boolean);
  const staffName = welcomeStaffNames[Math.floor(Math.random() * welcomeStaffNames.length)] || "Nhân viên";
  const frames = [
    ...buildWelcomeFrames(welcomeMessageTemplate, welcomeEffectPreset, welcomeCustomFrames),
    welcomeFinalTemplate.replace(/\{staff_name\}/g, staffName)
  ];
  return {
    ok: true,
    data: {
      enabled: welcomeEnabled,
      durationSeconds: Number(welcomeDurationSeconds) || Number(DEFAULT_WELCOME_DURATION_SECONDS),
      intervalSeconds: Number(welcomeIntervalSeconds) || Number(DEFAULT_WELCOME_INTERVAL_SECONDS),
      effectPreset: welcomeEffectPreset,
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
  return {
    ok: true,
    data: {
      message: `Kết nối OK. Bot @${bot.username ?? bot.first_name ?? "bot"} và admin secret hợp lệ.`,
      backend: env.PUBLIC_BASE_URL,
      bot: { id: bot.id, username: bot.username ?? null },
      ticketCount: await countTickets()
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

app.post("/admin-api/settings/test-forum-topic", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  try {
    const chat = await getChat(runtime.botToken, runtime.managerGroupId);
    const isForum = Boolean(chat.is_forum);
    if (!isForum) {
      await recordEvent({
        level: "error",
        eventType: "forum_topic_test_failed",
        message: "Selected group is not a forum supergroup",
        payload: { manager_group_id: runtime.managerGroupId, chat_type: chat.type, is_forum: isForum }
      });
      return reply.code(400).send({
        ok: false,
        error: "Nhóm đích chưa bật Topics. Hãy bật Topics cho group này trước khi test forum topic.",
        data: { chatType: chat.type, isForum, title: chat.title || null }
      });
    }
    const me = await getMe(runtime.botToken);
    const member = await getChatMember(runtime.botToken, runtime.managerGroupId, me.id);
    const canManageTopics = member.can_manage_topics === true;
    if (!canManageTopics) {
      await recordEvent({
        level: "error",
        eventType: "forum_topic_test_failed",
        message: "Bot lacks can_manage_topics",
        payload: {
          manager_group_id: runtime.managerGroupId,
          chat_type: chat.type,
          is_forum: isForum,
          bot_status: member.status,
          can_manage_topics: canManageTopics
        }
      });
      return reply.code(403).send({
        ok: false,
        error: "Bot chưa có quyền create/manage topics. Hãy promote bot lên admin và bật quyền Manage Topics.",
        data: {
          chatType: chat.type,
          isForum,
          title: chat.title || null,
          botStatus: member.status,
          canManageTopics
        }
      });
    }
    const topic = await import("./lib/telegram.js").then((m) => m.createForumTopic(runtime.botToken, runtime.managerGroupId, `Tele Support test ${new Date().toISOString()}`, { iconColor: 0x6FB9F0 }));
    await recordEvent({
      eventType: "forum_topic_test_sent",
      payload: { manager_group_id: runtime.managerGroupId, message_thread_id: topic.message_thread_id, topic_name: topic.name }
    });
    return { ok: true, data: { messageThreadId: topic.message_thread_id, name: topic.name } };
  } catch (error) {
    const isTelegramError = error instanceof Error && "description" in error && "method" in error;
    const telegramError = isTelegramError
      ? {
          method: (error as { method?: string }).method || "createForumTopic",
          description: (error as { description?: string }).description || error.message,
          status: (error as { status?: number }).status
        }
      : null;
    await recordEvent({
      level: "error",
      eventType: "forum_topic_test_failed",
      message: error instanceof Error ? error.message : String(error),
      payload: {
        manager_group_id: runtime.managerGroupId,
        ...(telegramError ? { telegram_error: telegramError } : {})
      }
    });
    return reply.code(502).send({
      ok: false,
      error: telegramError
        ? `${telegramError.method}: ${telegramError.description}`
        : (error instanceof Error ? error.message : String(error)),
      data: telegramError
    });
  }
});

app.post("/admin-api/settings/cleanup-forum-topics", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const runtime = await getRuntimeConfig();
  const settings = await getSettings(["AUTO_CLEANUP_TOPIC_DAYS"]);
  const body = request.body as any;
  const daysValue = String(body?.days || settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS).trim();
  const parsedDays = Number(daysValue);
  if (!Number.isFinite(parsedDays) || parsedDays < 1) {
    return reply.code(400).send({ ok: false, error: "days must be a positive number" });
  }
  const result = await cleanupInactiveTickets(Math.floor(parsedDays));
  await recordEvent({
    eventType: "forum_topic_cleanup_run",
    payload: { manager_group_id: runtime.managerGroupId, ...result }
  });
  return { ok: true, data: result };
});

app.get("/admin-api/summary", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const [total, open, closed, errors] = await Promise.all([
    countTickets(),
    countTickets("open"),
    countTickets("closed"),
    countEvents("error")
  ]);
  return { ok: true, data: { total, open, closed, errors } };
});

app.get("/admin-api/events", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const query = request.query as any;
  const limit = Math.min(200, Math.max(1, Number(query.limit || 80)));
  return { ok: true, data: await listEvents(undefined, limit) };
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

function pickReactionEmoji(reaction: string) {
  const normalized = String(reaction || "").trim();
  if (["👍", "❤️", "👀"].includes(normalized)) return normalized;
  if (normalized === "like") return "👍";
  if (normalized === "love") return "❤️";
  if (normalized === "eyes") return "👀";
  return "";
}

async function resolveTicketMessageChat(ticketId: string, messageRow: any, runtime: Awaited<ReturnType<typeof getRuntimeConfig>>) {
  const ticket = await getTicketById(ticketId);
  if (String(messageRow?.direction || "") === "admin_to_user") {
    return { chatId: Number(ticket.chat_id), messageId: Number(messageRow.telegram_message_id || 0), scope: "bot_message" as const };
  }
  return { chatId: Number(runtime.managerGroupId), messageId: Number(messageRow.manager_group_message_id || messageRow.telegram_message_id || 0), scope: "admin_group_message" as const };
}

app.post("/admin-api/tickets/:id/messages/:messageId/delete", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const params = request.params as any;
  const ticketId = String(params.id);
  const messageId = String(params.messageId);
  const messageRow = await getMessageById(messageId);
  if (!messageRow || String(messageRow.ticket_id) !== ticketId) return reply.code(404).send({ ok: false, error: "Message not found" });
  const runtime = await getRuntimeConfig();
  const { chatId, messageId: telegramMessageId, scope } = await resolveTicketMessageChat(ticketId, messageRow, runtime);
  if (!telegramMessageId) return reply.code(400).send({ ok: false, error: "Missing telegram message id" });
  await deleteMessage(runtime.botToken, chatId, telegramMessageId);
  await recordEvent({
    eventType: scope === "bot_message" ? "bot_message_deleted" : "admin_message_deleted",
    ticketId,
    payload: {
      deleted_by: "admin_panel",
      message_row_id: messageRow.id,
      telegram_message_id: telegramMessageId,
      chat_id: chatId,
      direction: messageRow.direction || null
    }
  });
  return { ok: true };
});

app.post("/admin-api/tickets/:id/messages/:messageId/react", async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const params = request.params as any;
  const ticketId = String(params.id);
  const messageId = String(params.messageId);
  const body = request.body as any;
  const reaction = pickReactionEmoji(String(body?.reaction || ""));
  if (!reaction) return reply.code(400).send({ ok: false, error: "reaction must be one of 👍, ❤️, 👀" });
  const messageRow = await getMessageById(messageId);
  if (!messageRow || String(messageRow.ticket_id) !== ticketId) return reply.code(404).send({ ok: false, error: "Message not found" });
  const runtime = await getRuntimeConfig();
  const { chatId, messageId: telegramMessageId } = await resolveTicketMessageChat(ticketId, messageRow, runtime);
  if (!telegramMessageId) return reply.code(400).send({ ok: false, error: "Missing telegram message id" });
  await setMessageReaction(runtime.botToken, chatId, telegramMessageId, [{ type: "emoji", emoji: reaction }], { isBig: true });
  await recordEvent({
    eventType: "message_reacted",
    ticketId,
    payload: {
      reaction,
      message_row_id: messageRow.id,
      telegram_message_id: telegramMessageId,
      chat_id: chatId,
      direction: messageRow.direction || null,
      reacted_by: "admin_panel"
    }
  });
  return { ok: true };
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
  if (text) {
    const runtime = await getRuntimeConfig();
    const sent = await sendMessage(runtime.botToken, Number(ticket.chat_id || ticket.telegram_user_id), String(text));
    await insertMessage({
      ticket_id: ticketId,
      direction: "admin_to_user",
      telegram_message_id: sent.message_id,
      text: String(text),
      payload: { source: "admin_panel" }
    });
    await recordEvent({ eventType: "admin_reply_delivered", ticketId, payload: { source: "admin_panel" } });
    return { ok: true };
  }
  return { ok: false, error: "text is required" };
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
void scheduleForumCleanupJob();
void scheduleForumTopicProbeJob();
