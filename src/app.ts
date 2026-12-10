import { readFileSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { env, getPublicBaseUrl } from "./config.js";
import { createOrReplaceForumTopic, handleTelegramUpdate, isMissingForumTopicError } from "./handlers.js";
import { closeTicket, countEvents, countTickets, getMessageById, getSettings, getTicketById, insertMessage, listEvents, listMessages, listTickets, reopenTicket, recordEvent, setSetting, updateTicketTopic } from "./repositories.js";
import { deleteMessage, getChat, getChatMember, getMe, getWebhookInfo, sendMessage, setMessageReaction, setWebhook, TelegramApiError } from "./lib/telegram.js";
import { getRuntimeConfig } from "./runtime-config.js";
import { getTelegramWebhookSecret } from "./webhook-secret.js";
import { DEFAULT_MANAGER_MESSAGE_TEMPLATE, DEFAULT_SUPPORT_REPLY_TEMPLATE, renderManagerMessageTemplate } from "./message-template.js";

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
export const DEFAULT_AUTO_CLEANUP_TOPIC_DAYS = "30";
const DEFAULT_SUPPORT_ONLINE = "true";
const DEFAULT_SUPPORT_OFFLINE_MESSAGE = "Hiện tại nhân viên đang bận. Vui lòng để lại lời nhắn, bot sẽ ghi nhận và phản hồi sớm nhất có thể.";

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

function resolvePublicBaseUrl(request: FastifyRequest): string {
  const hostHeader = String(request.headers["x-forwarded-host"] || request.headers.host || "").split(",")[0].trim();
  const protoHeader = String(request.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const requestOrigin = hostHeader ? `${protoHeader}://${hostHeader}` : undefined;
  return getPublicBaseUrl(requestOrigin);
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

export async function cleanupInactiveTickets(olderThanDays: number) {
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

function adminPageHtml() {
  return "<!doctype html><html><body><h1>Tele Support</h1><p>admin-ui/index.html not found.</p></body></html>";
}

export async function createApp() {
const app = Fastify({
  logger: { level: "warn" },
  disableRequestLogging: true,
  trustProxy: true
});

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
await app.register(rateLimit, { max: 100, timeWindow: "1 minute", cache: 1000 });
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

function loadAdminDashboardHtml(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "admin-ui/index.html"),
    path.resolve(process.cwd(), "public/index.html")
  ];
  for (const filePath of candidates) {
    try {
      return readFileSync(filePath, "utf8");
    } catch {
      // Try next candidate
    }
  }
  return null;
}

const cachedDashboardHtml = loadAdminDashboardHtml();

app.get("/health", async () => ({ ok: true, uptime: Math.round(process.uptime()) }));

app.get("/config.js", async (_request, reply) => {
  reply
    .type("application/javascript; charset=utf-8")
    .send(`window.__TELE_SUPPORT_CONFIG__ = ${JSON.stringify({ backendUrl: "" })};\n`);
});

app.get("/", async (_request, reply) => {
  reply.type("text/html; charset=utf-8").send(cachedDashboardHtml ?? adminPageHtml());
});

app.get("/admin", async (_request, reply) => {
  reply.type("text/html; charset=utf-8").send(cachedDashboardHtml ?? adminPageHtml());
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
      botTokens: storedTokens || storedToken || env.BOT_TOKEN || "",
      managerGroupId: storedManagerGroupId || (env.MANAGER_GROUP_ID != null ? String(env.MANAGER_GROUP_ID) : ""),
      managerMessageTemplate: storedMessageTemplate || DEFAULT_MANAGER_MESSAGE_TEMPLATE,
      supportReplyTemplate: storedSupportReplyTemplate || DEFAULT_SUPPORT_REPLY_TEMPLATE,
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
      publicBaseUrl: resolvePublicBaseUrl(request)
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
  await setSetting("SUPPORT_REPLY_TEMPLATE", DEFAULT_SUPPORT_REPLY_TEMPLATE);
  await recordEvent({ eventType: "message_template_reset", payload: { source: "admin_panel" } });
  return {
    ok: true,
    data: {
      managerMessageTemplate: DEFAULT_MANAGER_MESSAGE_TEMPLATE,
      supportReplyTemplate: DEFAULT_SUPPORT_REPLY_TEMPLATE
    }
  };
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
  const ticketCount = await countTickets();
  try {
    const runtime = await getRuntimeConfig();
    const bot = await getMe(runtime.botToken);
    return {
      ok: true,
      data: {
        message: `Kết nối OK. Bot @${bot.username ?? bot.first_name ?? "bot"} và admin secret hợp lệ.`,
        backend: resolvePublicBaseUrl(request),
        bot: { id: bot.id, username: bot.username ?? null },
        configured: true,
        ticketCount
      }
    };
  } catch (error) {
    return {
      ok: true,
      data: {
        message: error instanceof Error ? error.message : "Chưa cấu hình BOT_TOKEN hoặc MANAGER_GROUP_ID.",
        backend: resolvePublicBaseUrl(request),
        bot: null,
        configured: false,
        ticketCount
      }
    };
  }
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
  const webhookUrl = `${resolvePublicBaseUrl(request)}/telegram/webhook`;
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
  const webhookUrl = `${resolvePublicBaseUrl(request)}/telegram/webhook`;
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

app.post("/telegram/set-webhook", async (request, reply) => {
  if (env.SETUP_SECRET) {
    const provided = request.headers["x-setup-secret"];
    if (provided !== env.SETUP_SECRET) {
      return reply.code(401).send({ ok: false, error: "Unauthorized" });
    }
  }

  const webhookUrl = `${resolvePublicBaseUrl(request)}/telegram/webhook`;
  const runtime = await getRuntimeConfig();
  const result = await setWebhook(runtime.botToken, webhookUrl, getTelegramWebhookSecret());
  return reply.send({ ok: true, result, webhookUrl });
});

app.get("/api/cron/cleanup-topics", async (request, reply) => {
  if (env.CRON_SECRET) {
    const authHeader = request.headers.authorization;
    if (authHeader !== `Bearer ${env.CRON_SECRET}`) {
      return reply.code(401).send({ ok: false, error: "Unauthorized" });
    }
  } else if (!requireAdmin(request, reply)) {
    return;
  }

  const settings = await getSettings(["AUTO_CLEANUP_TOPIC_DAYS"]);
  const days = Number(settings.get("AUTO_CLEANUP_TOPIC_DAYS")?.value || DEFAULT_AUTO_CLEANUP_TOPIC_DAYS);
  if (!Number.isFinite(days) || days < 1) {
    return { ok: true, skipped: true, reason: "AUTO_CLEANUP_TOPIC_DAYS < 1" };
  }

  const result = await cleanupInactiveTickets(Math.floor(days));
  await recordEvent({
    eventType: "forum_topic_cleanup_cron",
    payload: result
  });
  return { ok: true, data: result };
});

return app;
}
