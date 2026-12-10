import {
  closeTicket,
  createTicket,
  findMessageByManagerReplyMessageId,
  findMessageByTelegramOrManagerMessageId,
  findTicketByManagerTopicThreadId,
  getOpenTicketByUserId,
  getSetting,
  getTicketById,
  getUserById,
  insertMessage,
  listMessages,
  listTickets,
  recordEvent,
  listEvents,
  recordProcessedUpdate,
  reopenTicket,
  updateTicketTopic,
  updateTicketNo,
  updateTicketSubject,
  upsertUser
} from "./repositories.js";
import { formatTicketCard, renderSupportReplyTemplate } from "./telegram-format.js";
import { answerCallbackQuery, closeForumTopic, copyMessage, createForumTopic, deleteForumTopic, editForumTopic, editMessageText, reopenForumTopic, sendChatAction, sendMessage, setMessageReaction, TelegramApiError, deleteMessage } from "./lib/telegram.js";
import { getRuntimeConfig, type RuntimeConfig } from "./runtime-config.js";
import { DEFAULT_MANAGER_MESSAGE_TEMPLATE, DEFAULT_SUPPORT_REPLY_TEMPLATE, renderManagerMessageTemplate } from "./message-template.js";

type InlineButton = { text: string; callback_data?: string; url?: string };
const WELCOME_MESSAGE_KEY = "WELCOME_MESSAGE_TEMPLATE";
const WELCOME_ENABLED_KEY = "WELCOME_ENABLED";
const WELCOME_STAFF_NAMES_KEY = "WELCOME_STAFF_NAMES";
const WELCOME_DURATION_KEY = "WELCOME_DURATION_SECONDS";
const WELCOME_INTERVAL_KEY = "WELCOME_INTERVAL_SECONDS";
const WELCOME_FINAL_TEMPLATE_KEY = "WELCOME_FINAL_TEMPLATE";
const WELCOME_EFFECT_PRESET_KEY = "WELCOME_EFFECT_PRESET";
const WELCOME_CUSTOM_FRAMES_KEY = "WELCOME_CUSTOM_FRAMES";
const DEFAULT_WELCOME_MESSAGE_TEMPLATE = "⏳Đang kết nối với nhân viên hổ trợ...";
const DEFAULT_WELCOME_STAFF_NAMES = ["Minh Nhựt", "Cún Support", "An Nhiên", "Hà My", "Khải Hoàn"];
const DEFAULT_WELCOME_DURATION_SECONDS = 15;
const DEFAULT_WELCOME_INTERVAL_SECONDS = 5;
const DEFAULT_WELCOME_FINAL_TEMPLATE = "✅Đã kết nối với nhân viên hỗ trợ.\n👤 Nhân viên: {staff_name}\n💬 Nhân viên sẽ phản hồi ngay khi sẵn sàng.";
const SUPPORT_ONLINE_KEY = "SUPPORT_ONLINE";
const SUPPORT_ONLINE_UNTIL_KEY = "SUPPORT_ONLINE_UNTIL";
const SUPPORT_OFFLINE_MESSAGE_KEY = "SUPPORT_OFFLINE_MESSAGE";
const DEFAULT_SUPPORT_OFFLINE_MESSAGE = "Hiện tại nhân viên đang bận. Vui lòng để lại lời nhắn, bot sẽ ghi nhận và phản hồi sớm nhất có thể.";
const activeWelcomeTimers = new Map<string, { cancelled: boolean; messageId?: number; chatId: number }>();

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
const DEFAULT_FORUM_TOPIC_COLOR = 0x6FB9F0;
const SUPPORT_INBOX_MODE_KEY = "SUPPORT_INBOX_MODE";
const SUPPORT_INBOX_MODE_GROUP = "group";
const SUPPORT_INBOX_MODE_FORUM = "forum";

export function renderWelcomeFrame(template: string, frame: string) {
  return frame.replace(/\{message\}/g, template);
}

export function buildWelcomeFrames(template: string, preset: string, customFramesRaw: string) {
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

function parseStartPayload(text: string) {
  const parts = String(text || "").trim().split(/\s+/);
  if (parts[0] !== "/start") return "";
  return parts.slice(1).join(" ").trim();
}

function ticketKeyboard(ticketId: string, status: string, userId: string): { inline_keyboard: InlineButton[][] } {
  const rows: InlineButton[][] = [];
  const firstRow: InlineButton[] = [];
  if (String(status).toUpperCase() === "CLOSED") {
    firstRow.push({ text: "Reopen", callback_data: `ticket:reopen:${ticketId}` });
  } else {
    firstRow.push({ text: "Close", callback_data: `ticket:close:${ticketId}` });
    firstRow.push({ text: "Reopen", callback_data: `ticket:reopen:${ticketId}` });
  }
  rows.push(firstRow);
  rows.push([
    { text: "Reply to user", callback_data: `ticket:reply:${ticketId}` },
    { text: "Copy user ID", callback_data: `ticket:copyuid:${ticketId}` },
    { text: "Jump to user", url: `tg://user?id=${userId}` }
  ]);
  return { inline_keyboard: rows };
}

function pickReactionEmoji(reaction: string) {
  const normalized = String(reaction || "").trim();
  if (["👍", "❤️", "👀"].includes(normalized)) return normalized;
  if (normalized === "like") return "👍";
  if (normalized === "love") return "❤️";
  if (normalized === "eyes") return "👀";
  return "";
}

function extractReactionEmoji(update: any) {
  const list = Array.isArray(update?.new_reaction) ? update.new_reaction : Array.isArray(update?.reaction) ? update.reaction : [];
  for (const item of list) {
    if (item?.type === "emoji" && typeof item?.emoji === "string" && item.emoji.trim()) return item.emoji.trim();
  }
  return "";
}

async function handleMessageReactionUpdate(update: any, runtime: RuntimeConfig) {
  const chatId = Number(update?.chat?.id || 0);
  const messageId = Number(update?.message_id || 0);
  if (!chatId || !messageId) return { ok: true, ignored: true };

  const reaction = extractReactionEmoji(update);
  const reactionPayload: Array<{ type: "emoji"; emoji: string }> = reaction ? [{ type: "emoji", emoji: String(reaction) }] : [];
  const isFromManagerGroup = chatId === Number(runtime.managerGroupId);

  const row = await findMessageByTelegramOrManagerMessageId(messageId);
  if (!row) return { ok: true, ignored: true };

  if (isFromManagerGroup) {
    const targetUserMessageId = Number(row.telegram_message_id || 0);
    if (!targetUserMessageId) return { ok: true, ignored: true };

    try {
      const ticket = await getTicketById(row.ticket_id);
      const userRow = await getUserById(ticket.user_id);

      await setMessageReaction(runtime.botToken, Number(userRow.chat_id), targetUserMessageId, reactionPayload, { isBig: Boolean(reaction) });
      await recordEvent({
        eventType: "reaction_sync_success",
        ticketId: row.ticket_id,
        payload: {
          reacted_by: "group_reaction_sync",
          chat_id: Number(userRow.chat_id),
          source_group_message_id: messageId,
          target_user_message_id: targetUserMessageId,
          reaction: reaction || null
        }
      });
      return { ok: true };
    } catch (error) {
      await recordEvent({
        level: "error",
        eventType: "reaction_sync_failed",
        ticketId: row.ticket_id,
        message: error instanceof Error ? error.message : String(error),
        payload: {
          reacted_by: "group_reaction_sync",
          source_group_message_id: messageId,
          target_user_message_id: targetUserMessageId,
          reaction: reaction || null
        }
      });
      throw error;
    }
  }

  // User Private Chat -> Manager Group/Topic
  const targetManagerMessageId = Number(row.manager_group_message_id || row.manager_topic_message_id || 0);
  if (!targetManagerMessageId) return { ok: true, ignored: true };

  try {
    await setMessageReaction(runtime.botToken, Number(runtime.managerGroupId), targetManagerMessageId, reactionPayload, { isBig: Boolean(reaction) });
    await recordEvent({
      eventType: "reaction_sync_success",
      ticketId: row.ticket_id,
      payload: {
        reacted_by: "user_reaction_sync",
        chat_id: Number(runtime.managerGroupId),
        source_user_message_id: messageId,
        target_manager_message_id: targetManagerMessageId,
        reaction: reaction || null
      }
    });
    return { ok: true };
  } catch (error) {
    await recordEvent({
      level: "error",
      eventType: "reaction_sync_failed",
      ticketId: row.ticket_id,
      message: error instanceof Error ? error.message : String(error),
      payload: {
        reacted_by: "user_reaction_sync",
        source_user_message_id: messageId,
        target_manager_message_id: targetManagerMessageId,
        reaction: reaction || null
      }
    });
    throw error;
  }
}

export async function handleTelegramUpdate(update: any) {
  try {
    const runtime = await getRuntimeConfig();

    if (typeof update.update_id === "number") {
      const shouldProcess = await recordProcessedUpdate(update.update_id);
      if (!shouldProcess) return { ok: true, duplicate: true };
    }

    if (update.message?.chat?.type === "private") {
      return handlePrivateMessage(update.message, runtime);
    }

    if (update.message?.chat?.id === runtime.managerGroupId) {
      return handleManagerGroupMessage(update.message, runtime);
    }

    if (update.callback_query) {
      return handleCallbackQuery(update.callback_query, runtime);
    }

    if (update.message_reaction) {
      return handleMessageReactionUpdate(update.message_reaction, runtime);
    }

    return { ok: true, ignored: true };
  } catch (error) {
    await recordEvent({
      level: "error",
      eventType: "telegram_update_failed",
      message: error instanceof Error ? error.message : String(error),
      payload: { update }
    });
    throw error;
  }
}

async function handlePrivateMessage(message: any, runtime: RuntimeConfig) {
  const isStartCommand = String(message.text || "").trim().startsWith("/start");
  const startPayload = isStartCommand ? parseStartPayload(String(message.text || "")) : "";
  const user = await upsertUser({
    telegramUserId: message.from.id,
    chatId: message.chat.id,
    username: message.from.username,
    firstName: message.from.first_name,
    lastName: message.from.last_name
  });

  const existingOpenTicket = await getOpenTicketByUserId(user.id);
  const supportOnline = await isSupportOnline();
  const offlineFinalTemplate = (await getSetting(SUPPORT_OFFLINE_MESSAGE_KEY)) || DEFAULT_SUPPORT_OFFLINE_MESSAGE;
  if (isStartCommand) {
    const subject = startPayload ? `Mua gói: ${startPayload}` : "Start conversation";
    const ticket =
      existingOpenTicket ??
      (await createTicket(user.id, subject, {
        telegramUserId: message.from.id,
        chatId: message.chat.id,
        username: message.from.username ?? null,
        fullName: [message.from.first_name, message.from.last_name].filter(Boolean).join(" ") || null
      }));
    if (existingOpenTicket && startPayload) {
      await updateTicketSubject(existingOpenTicket.id, subject);
    }
    if (startPayload) {
      await recordEvent({
        eventType: "vip_start_payload_received",
        ticketId: ticket.id,
        payload: { start_payload: startPayload }
      });
    }
    if (supportOnline) {
      void startWelcomeLoop(message.chat.id, runtime, ticket.id);
    } else {
      void startWelcomeLoop(message.chat.id, runtime, ticket.id, {
        finalTemplateOverride: offlineFinalTemplate,
        finalState: "offline_final",
        finalEventType: "support_offline_final_sent"
      });
    }
    const startRelayMessage = {
      ...message,
      text: startPayload ? `/start ${startPayload}` : "/start"
    };
    const managerMessage = await relayUserMessageToManagerGroup(startRelayMessage, ticket, runtime);
    await insertMessage({
      ticket_id: ticket.id,
      direction: "user_to_admin",
      telegram_message_id: message.message_id,
      manager_group_message_id: managerMessage.message_id,
      text: message.text ?? message.caption ?? null,
      media_type: message.photo ? "photo" : message.video ? "video" : message.document ? "document" : message.audio ? "audio" : null,
      media_group_id: message.media_group_id ? String(message.media_group_id) : null,
      raw_payload: message
    });
    return { ok: true, start_command: true, ticket_id: ticket.id };
  }

  const ticket =
    existingOpenTicket ??
    (await createTicket(user.id, message.text ?? message.caption ?? "", {
      telegramUserId: message.from.id,
      chatId: message.chat.id,
      username: message.from.username ?? null,
      fullName: [message.from.first_name, message.from.last_name].filter(Boolean).join(" ") || null
    }));
  const isNewTicket = !existingOpenTicket;
  const managerMessage = await relayUserMessageToManagerGroup(message, ticket, runtime);
  if (isNewTicket) {
    if (supportOnline) {
      void startWelcomeLoop(message.chat.id, runtime, ticket.id);
    } else {
      const offlineMsg = (await getSetting(SUPPORT_OFFLINE_MESSAGE_KEY)) || DEFAULT_SUPPORT_OFFLINE_MESSAGE;
      const sent = await sendMessage(runtime.botToken, message.chat.id, offlineMsg).catch(() => null);
      if (sent?.message_id) {
        await insertMessage({
          ticket_id: ticket.id,
          direction: "admin_to_user",
          telegram_message_id: sent.message_id,
          text: offlineMsg,
          payload: { source: "support_offline_notice" }
        });
      }
    }
  }

  await insertMessage({
    ticket_id: ticket.id,
    direction: "user_to_admin",
    telegram_message_id: message.message_id,
    manager_group_message_id: managerMessage.message_id,
    text: message.text ?? message.caption ?? null,
    payload: message
  });
  await recordEvent({ eventType: "user_message_relayed", ticketId: ticket.id, payload: { manager_message_id: managerMessage.message_id } });

  return { ok: true };
}

async function isSupportOnline() {
  const online = String(await getSetting(SUPPORT_ONLINE_KEY) || "true").toLowerCase() !== "false";
  if (!online) return false;
  const until = String(await getSetting(SUPPORT_ONLINE_UNTIL_KEY) || "").trim();
  if (!until) return true;
  const untilTs = new Date(until).getTime();
  if (!Number.isFinite(untilTs)) return true;
  return untilTs > Date.now();
}

async function handleManagerGroupMessage(message: any, runtime: RuntimeConfig) {
  const isAnonymousAdmin = message.from?.id === 1087968824 || message.sender_chat?.id === message.chat?.id;
  if (message.from?.is_bot && !isAnonymousAdmin) {
    return { ok: true, ignored: true, reason: "bot_message" };
  }
  if (
    message.forum_topic_created ||
    message.forum_topic_edited ||
    message.forum_topic_closed ||
    message.forum_topic_reopened ||
    message.pinned_message ||
    message.new_chat_members ||
    message.left_chat_member ||
    message.new_chat_title ||
    message.new_chat_photo ||
    message.delete_chat_photo
  ) {
    return { ok: true, ignored: true, reason: "service_message" };
  }

  if (message.text?.startsWith("/close")) return handleCloseCommand(message);
  if (message.text?.startsWith("/reopen")) return handleReopenCommand(message);
  if (message.text?.startsWith("/delete")) return handleDeleteCommand(message, runtime);
  if (message.text?.startsWith("/ticket")) return handleTicketCommand(message, runtime);

  const threadId = typeof message.message_thread_id === "number" ? message.message_thread_id : null;
  if (threadId) {
    const topicTicket = await findTicketByManagerTopicThreadId(threadId);
    if (topicTicket) {
      return handleTopicReply(message, runtime, topicTicket);
    }
  }

  if (!message.reply_to_message?.message_id) {
    return { ok: true, ignored: true };
  }

  const original = await findMessageByManagerReplyMessageId(message.reply_to_message.message_id);
  if (!original) {
    return { ok: false, error: "Cannot find matched user message for this reply." };
  }

  const ticketRow = await getTicketById(original.ticket_id);
  const userRow = await getUserById(ticketRow.user_id);

  await stopWelcomeLoop(original.ticket_id, runtime, Number(userRow.chat_id));

  let sent: any;
  try {
    sent = await relayManagerReplyToUser(message, Number(userRow.chat_id), runtime, original.ticket_id);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendMessage(runtime.botToken, message.chat.id, `⚠️ Không gửi được tới user: ${errMsg}`, {
      replyToMessageId: message.message_id
    }).catch(() => {});
    await recordEvent({ level: "error", eventType: "admin_reply_failed", ticketId: original.ticket_id, message: errMsg });
    return { ok: false, error: errMsg };
  }
  const replyText = message.text ?? message.caption ?? "";

  await insertMessage({
    ticket_id: original.ticket_id,
    direction: "admin_to_user",
    telegram_message_id: sent.message_id,
    manager_group_message_id: message.message_id,
    reply_to_manager_message_id: message.reply_to_message.message_id,
    text: replyText,
    payload: message
  });
  await recordEvent({ eventType: "admin_reply_delivered", ticketId: original.ticket_id, payload: { sent_message_id: sent.message_id } });

  return { ok: true, sent_message_id: sent.message_id };
}

async function handleTopicReply(message: any, runtime: RuntimeConfig, ticketRow: any) {
  const replyText = String(message.text ?? message.caption ?? "");
  const trimmed = replyText.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("!")) {
    await recordEvent({
      eventType: "internal_note",
      ticketId: ticketRow.id,
      payload: { text: replyText.slice(0, 200) }
    });
    return { ok: true, internal_note: true };
  }

  if (String(ticketRow.status || "").toLowerCase() === "closed") {
    await sendMessage(
      runtime.botToken,
      message.chat.id,
      "⚠️ Ticket đã đóng. Dùng /reopen để mở lại trước khi trả lời.",
      { messageThreadId: message.message_thread_id, replyToMessageId: message.message_id }
    ).catch(() => {});
    return { ok: true, ignored: true, reason: "ticket_closed" };
  }

  const userRow = await getUserById(ticketRow.user_id);

  await stopWelcomeLoop(ticketRow.id, runtime, Number(userRow.chat_id));

  let sent: any;
  try {
    sent = await relayManagerReplyToUser(message, Number(userRow.chat_id), runtime, ticketRow.id);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendMessage(runtime.botToken, message.chat.id, `⚠️ Không gửi được tới user: ${errMsg}`, {
      messageThreadId: message.message_thread_id,
      replyToMessageId: message.message_id
    }).catch(() => {});
    await recordEvent({ level: "error", eventType: "admin_reply_failed", ticketId: ticketRow.id, message: errMsg });
    return { ok: false, error: errMsg };
  }

  await insertMessage({
    ticket_id: ticketRow.id,
    direction: "admin_to_user",
    telegram_message_id: sent.message_id,
    manager_topic_message_id: message.message_id,
    text: replyText,
    payload: message
  });
  await recordEvent({ eventType: "admin_reply_delivered", ticketId: ticketRow.id, payload: { sent_message_id: sent.message_id, source: "forum_topic" } });
  return { ok: true, sent_message_id: sent.message_id, ticket_id: ticketRow.id };
}

async function handleCloseCommand(message: any) {
  const replyId = message.reply_to_message?.message_id;
  const threadId = typeof message.message_thread_id === "number" ? message.message_thread_id : null;
  if (!replyId && !threadId) return { ok: false, error: "Use /close as a reply or inside a ticket topic." };
  if (threadId) {
    const ticket = await findTicketByManagerTopicThreadId(threadId);
    if (!ticket) return { ok: false, error: "No ticket found for this topic." };
    const runtime = await getRuntimeConfig();
    await closeTicket(ticket.id);
    await closeForumTopic(runtime.botToken, runtime.managerGroupId, threadId);
    await recordEvent({ eventType: "ticket_closed", ticketId: ticket.id, payload: { source: "telegram_command", mode: "forum_topic" } });
    return { ok: true, closed_ticket_id: ticket.id };
  }
  const original = await findMessageByManagerReplyMessageId(replyId);
  if (!original) return { ok: false, error: "No ticket found for this reply." };
  await closeTicket(original.ticket_id);
  await recordEvent({ eventType: "ticket_closed", ticketId: original.ticket_id, payload: { source: "telegram_command" } });
  return { ok: true, closed_ticket_id: original.ticket_id };
}

async function handleReopenCommand(message: any) {
  const replyId = message.reply_to_message?.message_id;
  const threadId = typeof message.message_thread_id === "number" ? message.message_thread_id : null;
  if (!replyId && !threadId) return { ok: false, error: "Use /reopen as a reply or inside a ticket topic." };
  if (threadId) {
    const ticket = await findTicketByManagerTopicThreadId(threadId);
    if (!ticket) return { ok: false, error: "No ticket found for this topic." };
    const runtime = await getRuntimeConfig();
    await reopenTicket(ticket.id);
    await reopenForumTopic(runtime.botToken, runtime.managerGroupId, threadId);
    await recordEvent({ eventType: "ticket_reopened", ticketId: ticket.id, payload: { source: "telegram_command", mode: "forum_topic" } });
    return { ok: true, reopened_ticket_id: ticket.id };
  }
  const original = await findMessageByManagerReplyMessageId(replyId);
  if (!original) return { ok: false, error: "No ticket found for this reply." };
  await reopenTicket(original.ticket_id);
  await recordEvent({ eventType: "ticket_reopened", ticketId: original.ticket_id, payload: { source: "telegram_command" } });
  return { ok: true, reopened_ticket_id: original.ticket_id };
}

async function handleDeleteCommand(message: any, runtime: RuntimeConfig) {
  const threadId = typeof message.message_thread_id === "number" ? message.message_thread_id : null;
  const replyId = message.reply_to_message?.message_id;
  if (replyId) {
    const original = await findMessageByTelegramOrManagerMessageId(replyId);
    if (!original) return { ok: false, error: "No ticket found for this reply." };
    const ticket = await getTicketById(original.ticket_id);
    const groupMessageId = Number(original.manager_group_message_id || original.manager_topic_message_id || replyId);
    if (groupMessageId) {
      await deleteMessage(runtime.botToken, runtime.managerGroupId, groupMessageId).catch(() => {});
    }
    await deleteMessage(runtime.botToken, runtime.managerGroupId, replyId).catch(() => {});
    if (String(original.direction) === "user_to_admin") {
      await recordEvent({
        eventType: "bot_message_deleted",
        ticketId: original.ticket_id,
        payload: {
          source: "telegram_command",
          deleted_group_message_id: replyId,
          deleted_relay_message_id: original.manager_group_message_id ?? null,
          subject: ticket.subject || null
        }
      });
      return { ok: true, deleted_ticket_id: original.ticket_id };
    }
    if (String(original.direction) === "admin_to_user") {
      const userRow = await getUserById(ticket.user_id);
      if (original.telegram_message_id) {
        await deleteMessage(runtime.botToken, Number(userRow.chat_id), Number(original.telegram_message_id)).catch(() => {});
      }
      await recordEvent({
        eventType: "bot_message_deleted",
        ticketId: original.ticket_id,
        payload: {
          source: "telegram_command",
          deleted_group_message_id: replyId,
          deleted_user_message_id: original.telegram_message_id ?? null,
          subject: ticket.subject || null
        }
      });
      return { ok: true, deleted_ticket_id: original.ticket_id };
    }
    return { ok: true };
  }
  if (!threadId) return { ok: false, error: "Reply to a message and use /delete, or use it inside a ticket topic." };
  const ticket = await findTicketByManagerTopicThreadId(threadId);
  if (!ticket) return { ok: false, error: "No ticket found for this topic." };
  await deleteForumTopic(runtime.botToken, runtime.managerGroupId, threadId);
  await closeTicket(ticket.id);
  await recordEvent({ eventType: "ticket_deleted", ticketId: ticket.id, payload: { source: "telegram_command", mode: "forum_topic" } });
  return { ok: true, deleted_ticket_id: ticket.id };
}

async function handleTicketCommand(message: any, runtime: RuntimeConfig) {
  const parts = String(message.text || "").trim().split(/\s+/);
  const filter = String(parts[1] || "open").toLowerCase();

  let tickets;
  if (filter === "closed") tickets = await listTickets(20, "closed");
  else if (filter === "all") tickets = await listTickets(20);
  else if (filter === "me") tickets = await listTickets(20, "open");
  else tickets = await listTickets(20, "open");

  const ticket = tickets[0];
  if (!ticket) {
    await sendMessage(runtime.botToken, runtime.managerGroupId, "No matching tickets.");
    return { ok: true, empty: true };
  }
  const messages = await listMessages(ticket.id, 8);
  await sendMessage(runtime.botToken, runtime.managerGroupId, formatTicketCard(ticket, messages), {
    replyMarkup: ticketKeyboard(ticket.id, ticket.status, String(ticket.telegram_user_id)),
    messageThreadId: ticket.manager_topic_thread_id ? Number(ticket.manager_topic_thread_id) : undefined
  });
  return { ok: true, ticket_id: ticket.id };
}

async function handleCallbackQuery(callbackQuery: any, runtime: RuntimeConfig) {
  const data = String(callbackQuery.data || "");
  const chatId = callbackQuery.message?.chat?.id;
  if (chatId !== runtime.managerGroupId) return { ok: true, ignored: true };

  const parts = data.split(":");
  if (parts[0] === "rm") {
    const action = parts[1];
    const ticketId = parts[2];
    const relayMessageId = Number(parts[3] || 0);
    if (!ticketId || !relayMessageId) return { ok: false, error: "Invalid callback data" };
    const ticket = await getTicketById(ticketId);
    const controlMessageId = callbackQuery.message?.message_id;
    const targetChatId = Number(runtime.managerGroupId);
    if (action === "delete") {
      await deleteMessage(runtime.botToken, targetChatId, relayMessageId);
      if (controlMessageId) {
        await deleteMessage(runtime.botToken, targetChatId, controlMessageId).catch(() => {});
      }
      await recordEvent({
        eventType: "bot_message_deleted",
        ticketId,
        payload: {
          deleted_by: "group_relay_control",
          chat_id: targetChatId,
          telegram_message_id: relayMessageId,
          source_group_message_id: controlMessageId ?? null
        }
      });
      if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, "Deleted");
      return { ok: true };
    }
    if (action === "react") {
      const reaction = pickReactionEmoji(parts[4] || "");
      if (!reaction) return { ok: false, error: "Invalid reaction" };
      await setMessageReaction(runtime.botToken, targetChatId, relayMessageId, [{ type: "emoji", emoji: reaction }], { isBig: true });
      await recordEvent({
        eventType: "message_reacted",
        ticketId,
        payload: {
          reacted_by: "group_relay_control",
          chat_id: targetChatId,
          telegram_message_id: relayMessageId,
          source_group_message_id: controlMessageId ?? null,
          reaction
        }
      });
      if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, `Reacted ${reaction}`);
      return { ok: true };
    }
    return { ok: false, error: "Invalid callback data" };
  }
  if (parts[0] === "gm") {
    const action = parts[1];
    const ticketId = parts[2];
    if (!ticketId) return { ok: false, error: "Invalid callback data" };
    const ticket = await getTicketById(ticketId);
    const messages = await listMessages(ticketId, 50);
    const lastBotMessage = [...messages].reverse().find((item) => item.direction === "admin_to_user" && Number(item.telegram_message_id || 0) > 0);
    if (!lastBotMessage) return { ok: false, error: "No bot message available" };
    const targetMessageId = Number(lastBotMessage.telegram_message_id || 0);
    const targetChatId = Number(ticket.chat_id || 0);
    if (!targetMessageId || !targetChatId) return { ok: false, error: "Missing bot message target" };
    if (action === "delete") {
      await deleteMessage(runtime.botToken, targetChatId, targetMessageId);
      await recordEvent({
        eventType: "bot_message_deleted",
        ticketId,
        payload: {
          deleted_by: "group_inline_button",
          chat_id: targetChatId,
          telegram_message_id: targetMessageId,
          source_group_message_id: callbackQuery.message?.message_id ?? null
        }
      });
      if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, "Deleted");
      return { ok: true };
    }
    if (action === "react") {
      const reaction = pickReactionEmoji(parts[3] || "");
      if (!reaction) return { ok: false, error: "Invalid reaction" };
      await setMessageReaction(runtime.botToken, targetChatId, targetMessageId, [{ type: "emoji", emoji: reaction }], { isBig: true });
      await recordEvent({
        eventType: "message_reacted",
        ticketId,
        payload: {
          reacted_by: "group_inline_button",
          chat_id: targetChatId,
          telegram_message_id: targetMessageId,
          source_group_message_id: callbackQuery.message?.message_id ?? null,
          reaction
        }
      });
      if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, `Reacted ${reaction}`);
      return { ok: true };
    }
    return { ok: false, error: "Invalid callback data" };
  }
  if (parts.length < 3 || parts[0] !== "ticket") return { ok: false, error: "Invalid callback data" };
  const action = parts[1];
  const ticketId = parts.slice(2).join(":");

  const ticket = await getTicketById(ticketId);
  const messages = await listMessages(ticketId, 8);
  const threadId = ticket.manager_topic_thread_id ? Number(ticket.manager_topic_thread_id) : undefined;

  if (action === "close") {
    await closeTicket(ticketId);
    if (threadId) await closeForumTopic(runtime.botToken, runtime.managerGroupId, threadId);
    await recordEvent({ eventType: "ticket_closed", ticketId, payload: { source: "inline_button" } });
  } else if (action === "reopen") {
    await reopenTicket(ticketId);
    if (threadId) await reopenForumTopic(runtime.botToken, runtime.managerGroupId, threadId);
    await recordEvent({ eventType: "ticket_reopened", ticketId, payload: { source: "inline_button" } });
  } else if (action === "copyuid") {
    await sendMessage(runtime.botToken, chatId, `<code>${ticket.telegram_user_id}</code>`);
    if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, "User ID sent");
    return { ok: true };
  } else if (action === "reply") {
    await sendMessage(
      runtime.botToken,
      chatId,
      `<b>Quick reply template</b>\nTicket: <code>${ticket.ticket_no}</code>\nUser: ${ticket.full_name || ticket.username || ticket.telegram_user_id}\n\nSuggested text:\n<code>Xin chào, mình đang hỗ trợ ticket ${ticket.ticket_no}. Bạn mô tả thêm giúp mình nhé.</code>`
    );
    if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, "Template sent");
    return { ok: true };
  } else {
    await sendMessage(runtime.botToken, chatId, formatTicketCard(ticket, messages), {
      replyMarkup: ticketKeyboard(ticket.id, ticket.status, String(ticket.telegram_user_id))
    });
    return { ok: true };
  }

  const updatedTicket = await getTicketById(ticketId);
  await sendMessage(runtime.botToken, chatId, formatTicketCard(updatedTicket, messages), {
    replyMarkup: ticketKeyboard(updatedTicket.id, updatedTicket.status, String(updatedTicket.telegram_user_id)),
    messageThreadId: updatedTicket.manager_topic_thread_id ? Number(updatedTicket.manager_topic_thread_id) : undefined
  });
  if (callbackQuery.id) await answerCallbackQuery(runtime.botToken, callbackQuery.id, "Updated");
  return { ok: true };
}

export function isMissingForumTopicError(error: unknown) {
  if (!(error instanceof TelegramApiError)) return false;
  const description = error.description.toLowerCase();
  return (
    description.includes("message thread not found") ||
    description.includes("message thread is closed") ||
    description.includes("topic not found") ||
    description.includes("forum topic not found")
  );
}

export async function createOrReplaceForumTopic(ticket: any, fullName: string, runtime: RuntimeConfig, reason: string) {
  const topicIdLabel = String(ticket.telegram_user_id || ticket.ticket_no || ticket.id || "TICKET");
  const topicName = (ticket.manager_topic_name || `${fullName} - ${topicIdLabel}`).slice(0, 128);
  try {
    const created = await createForumTopic(runtime.botToken, runtime.managerGroupId, topicName, { iconColor: DEFAULT_FORUM_TOPIC_COLOR });
    const threadId = Number(created.message_thread_id);
    await updateTicketTopic(ticket.id, { managerTopicThreadId: threadId, managerTopicName: created.name || topicName });
    await updateTicketNo(ticket.id, String(threadId));
    await recordEvent({
      eventType: reason === "stale_thread" ? "forum_topic_recreated" : "forum_topic_created",
      ticketId: ticket.id,
      payload: { message_thread_id: threadId, topic_name: created.name || topicName, reason }
    });
    ticket.manager_topic_thread_id = threadId;
    ticket.manager_topic_name = created.name || topicName;
    ticket.ticket_no = String(threadId);
    return threadId;
  } catch (error) {
    const isTelegramError = error instanceof TelegramApiError;
    await recordEvent({
      level: "error",
      eventType: reason === "stale_thread" ? "forum_topic_recreate_failed" : "forum_topic_create_failed",
      ticketId: ticket.id,
      message: isTelegramError ? error.description : error instanceof Error ? error.message : String(error),
      payload: {
        method: isTelegramError ? error.method : "createForumTopic",
        status: isTelegramError ? error.status : null,
        manager_group_id: runtime.managerGroupId,
        support_mode: SUPPORT_INBOX_MODE_FORUM,
        ticket_no: ticket.ticket_no,
        topic_name: topicName,
        reason
      }
    });
    throw error;
  }
}

async function relayUserMessageToManagerGroup(message: any, ticket: any, runtime: RuntimeConfig) {
  const template = (await getSetting("MANAGER_MESSAGE_TEMPLATE")) || DEFAULT_MANAGER_MESSAGE_TEMPLATE;
  const inboxMode = String((await getSetting(SUPPORT_INBOX_MODE_KEY)) || SUPPORT_INBOX_MODE_GROUP).toLowerCase();
  const from = message.from ?? {};
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "Unknown";
  let threadId = ticket.manager_topic_thread_id ? Number(ticket.manager_topic_thread_id) : null;
  if (inboxMode === SUPPORT_INBOX_MODE_FORUM && !threadId) {
    threadId = await createOrReplaceForumTopic(ticket, fullName, runtime, "missing_thread");
  }
  const rawText = String(message.text ?? message.caption ?? "[non-text message]");
  const displayMessage = rawText.trim() === "/start" ? "👋 User vừa bắt đầu trò chuyện (/start)" : rawText;

  let replyToManagerId: number | undefined;
  if (message.reply_to_message?.message_id) {
    const quoted = await findMessageByTelegramOrManagerMessageId(Number(message.reply_to_message.message_id)).catch(() => null);
    const targetId = Number(quoted?.manager_group_message_id || quoted?.manager_topic_message_id || 0);
    if (targetId > 0) replyToManagerId = targetId;
  }

  const caption = escapeHtml(
    renderManagerMessageTemplate(template, {
      ticket_no: String(ticket.ticket_no || "TICKET"),
      full_name: String(fullName),
      subject: String(ticket.subject || "No subject"),
      username: from.username ? `@${from.username}` : "",
      user_id: String(from.id ?? "n/a"),
      chat_id: String(message.chat?.id ?? "n/a"),
      message: displayMessage,
      reply_hint: "Reply to this message to answer the user."
    })
  );
  const sendToManager = (nextThreadId: number | null) =>
    message.text
      ? sendMessage(runtime.botToken, runtime.managerGroupId, caption, {
          messageThreadId: nextThreadId ?? undefined,
          replyToMessageId: replyToManagerId
        })
      : copyMessage(runtime.botToken, runtime.managerGroupId, message.chat.id, message.message_id, {
          caption,
          messageThreadId: nextThreadId ?? undefined,
          replyToMessageId: replyToManagerId
        });

  let sent;
  try {
    sent = await sendToManager(threadId);
  } catch (error) {
    if (inboxMode !== SUPPORT_INBOX_MODE_FORUM || !threadId || !isMissingForumTopicError(error)) throw error;
    await recordEvent({
      level: "warn",
      eventType: "forum_topic_stale_detected",
      ticketId: ticket.id,
      message: error instanceof TelegramApiError ? error.description : error instanceof Error ? error.message : String(error),
      payload: { old_message_thread_id: threadId, ticket_no: ticket.ticket_no }
    });
    threadId = await createOrReplaceForumTopic(ticket, fullName, runtime, "stale_thread");
    sent = await sendToManager(threadId);
  }

  return sent;
}

async function startWelcomeLoop(
  chatId: number,
  runtime: RuntimeConfig,
  ticketId: string,
  options: { finalTemplateOverride?: string; finalState?: string; finalEventType?: string } = {}
) {
  const enabled = String(await getSetting(WELCOME_ENABLED_KEY) || "true").toLowerCase() !== "false";
  if (!enabled) return;
  const template = (await getSetting(WELCOME_MESSAGE_KEY)) || DEFAULT_WELCOME_MESSAGE_TEMPLATE;
  const durationSeconds = Math.max(1, Number(await getSetting(WELCOME_DURATION_KEY)) || DEFAULT_WELCOME_DURATION_SECONDS);
  const intervalSeconds = Math.max(1, Number(await getSetting(WELCOME_INTERVAL_KEY)) || DEFAULT_WELCOME_INTERVAL_SECONDS);
  const effectPreset = String((await getSetting(WELCOME_EFFECT_PRESET_KEY)) || "dots").trim().toLowerCase();
  const customFramesRaw = await getSetting(WELCOME_CUSTOM_FRAMES_KEY);
  const finalTemplate = options.finalTemplateOverride || (await getSetting(WELCOME_FINAL_TEMPLATE_KEY)) || DEFAULT_WELCOME_FINAL_TEMPLATE;
  const staffNamesRaw = (await getSetting(WELCOME_STAFF_NAMES_KEY)) || DEFAULT_WELCOME_STAFF_NAMES.join("\n");
  const staffNames = staffNamesRaw.split(/\n+/).map((item: string) => item.trim()).filter(Boolean);
  const configuredStaffName = (await getSetting("SUPPORT_STAFF_NAME")).trim();
  if (configuredStaffName && !staffNames.includes(configuredStaffName)) staffNames.unshift(configuredStaffName);
  const staffName = staffNames[Math.floor(Math.random() * staffNames.length)] || "Nhân viên";
  const existing = activeWelcomeTimers.get(ticketId);
  if (existing) {
    existing.cancelled = true;
  }

  const state = { cancelled: false, messageId: undefined as number | undefined, chatId };
  activeWelcomeTimers.set(ticketId, state);

  const sendOnce = async () => {
    void sendChatAction(runtime.botToken, chatId, "typing").catch(() => {});
    const sent = await sendMessage(runtime.botToken, chatId, template);
    state.messageId = sent.message_id;
    await insertMessage({
      ticket_id: ticketId,
      direction: "admin_to_user",
      telegram_message_id: sent.message_id,
      text: template,
      payload: { source: "welcome_loop", state: "connecting" }
    });
  };

  await sendOnce();

  const startedAtMs = Date.now();
  const finalText = finalTemplate.replace(/\{staff_name\}/g, staffName);
  await recordEvent({
    eventType: "welcome_started",
    ticketId,
    payload: {
      staff_name: staffName,
      duration_seconds: durationSeconds,
      interval_seconds: intervalSeconds,
      effect_preset: effectPreset,
      template_preview: template.slice(0, 120),
      final_preview: finalText.slice(0, 120)
    }
  });
  const frames = buildWelcomeFrames(template, effectPreset, customFramesRaw);
  const tickCount = Math.max(1, Math.floor(durationSeconds / intervalSeconds));

  const runWelcomeSequence = async () => {
    try {
      for (let i = 1; i < tickCount; i += 1) {
        await sleep(intervalSeconds * 1000);
        if (state.cancelled || !state.messageId) return;
        const frame = frames[i % frames.length];
        void sendChatAction(runtime.botToken, chatId, "typing").catch(() => {});
        await recordEvent({
          eventType: "welcome_effect_tick",
          ticketId,
          payload: { tick: i, frame_preview: frame.slice(0, 120), duration_seconds: durationSeconds, interval_seconds: intervalSeconds }
        });
        await editMessageText(runtime.botToken, chatId, state.messageId, frame).catch((error) => {
          console.error("failed to edit welcome message", error);
        });
      }

      const remainingMs = Math.max(0, startedAtMs + durationSeconds * 1000 - Date.now());
      if (remainingMs > 0) {
        await sleep(remainingMs);
      }
      if (state.cancelled || !state.messageId) return;

      await recordEvent({
        eventType: options.finalEventType || "welcome_effect_final",
        ticketId,
        payload: { duration_seconds: durationSeconds, final_preview: finalText.slice(0, 120), state: options.finalState || "final" }
      });
      await editMessageText(runtime.botToken, chatId, state.messageId, finalText).catch((error) => {
        console.error("failed to finalize welcome message", error);
      });
      await insertMessage({
        ticket_id: ticketId,
        direction: "admin_to_user",
        telegram_message_id: state.messageId,
        text: finalText,
        payload: { source: "welcome_loop", state: options.finalState || "final" }
      }).catch((error) => {
        console.error("failed to persist final welcome message", error);
      });
    } finally {
      if (activeWelcomeTimers.get(ticketId) === state) {
        activeWelcomeTimers.delete(ticketId);
      }
    }
  };

  void runWelcomeSequence();
}

async function stopWelcomeLoop(ticketId: string, runtime: RuntimeConfig, userChatId?: number) {
  const state = activeWelcomeTimers.get(ticketId);
  if (state) {
    state.cancelled = true;
    activeWelcomeTimers.delete(ticketId);
  }

  let messageId = state?.messageId;
  const finalChatId = userChatId ?? state?.chatId;

  if (!messageId) {
    const recentMessages = await listMessages(ticketId, 20);
    const hasFinalized = recentMessages.some((m: any) => m.payload?.source === "welcome_loop" && m.payload?.state === "final");
    if (hasFinalized) return;
    const connectingMsg = recentMessages.find((m: any) => m.payload?.source === "welcome_loop" && m.payload?.state === "connecting" && m.telegram_message_id);
    if (connectingMsg) {
      messageId = Number(connectingMsg.telegram_message_id);
    }
  }

  if (!messageId || !Number.isFinite(finalChatId)) return;

  await recordEvent({
    eventType: "welcome_stopped",
    ticketId,
    payload: { message_id: messageId }
  }).catch(() => {});

  try {
    const finalTemplate = (await getSetting(WELCOME_FINAL_TEMPLATE_KEY)) || DEFAULT_WELCOME_FINAL_TEMPLATE;
    const finalText = finalTemplate.replace(/\{staff_name\}/g, String((await getConfiguredSupportStaffName()) || "Support"));
    await editMessageText(runtime.botToken, finalChatId as number, messageId, finalText);
    await insertMessage({
      ticket_id: ticketId,
      direction: "admin_to_user",
      telegram_message_id: messageId,
      text: finalText,
      payload: { source: "welcome_loop", state: "final" }
    });
  } catch (error) {
    console.error("failed to finalize welcome message", error);
  }
}

function detectChatAction(message: any): "typing" | "upload_photo" | "upload_video" | "upload_document" {
  if (message.photo) return "upload_photo";
  if (message.video || message.video_note) return "upload_video";
  if (message.document || message.audio || message.voice) return "upload_document";
  return "typing";
}

async function shouldIncludeStaffHeader(ticketId?: string): Promise<boolean> {
  if (!ticketId) return true;
  try {
    const recent = await listMessages(ticketId, 5);
    const lastMsg = recent[recent.length - 1];
    if (!lastMsg) return true;
    if (lastMsg.direction !== "admin_to_user") return true;
    const src = lastMsg.payload?.source;
    if (src === "welcome_loop" || src === "support_offline_notice") return true;
    const elapsedMs = Date.now() - new Date(lastMsg.created_at || 0).getTime();
    return !Number.isFinite(elapsedMs) || elapsedMs > 5 * 60 * 1000;
  } catch {
    return true;
  }
}

async function relayManagerReplyToUser(message: any, userChatId: number, runtime: RuntimeConfig, ticketId?: string) {
  const replyText = String(message.text ?? message.caption ?? "");
  const includeHeader = await shouldIncludeStaffHeader(ticketId);
  let outgoingText = replyText;

  if (includeHeader) {
    const supportReplyTemplate = (await getSetting("SUPPORT_REPLY_TEMPLATE")) || DEFAULT_SUPPORT_REPLY_TEMPLATE;
    const supportStaffName =
      (await resolveSupportStaffName(ticketId)) || (await getConfiguredSupportStaffName()) || "Support";
    outgoingText = renderSupportReplyTemplate(supportReplyTemplate, {
      staff_name: String(supportStaffName),
      text: replyText
    });
  }

  let replyToUserId: number | undefined;
  if (message.reply_to_message?.message_id) {
    const quoted = await findMessageByTelegramOrManagerMessageId(Number(message.reply_to_message.message_id)).catch(() => null);
    const targetId = Number(quoted?.telegram_message_id || 0);
    if (targetId > 0) replyToUserId = targetId;
  }

  await sendChatAction(runtime.botToken, Number(userChatId), detectChatAction(message)).catch(() => {});
  await sleep(500);
  if (message.text) {
    return sendMessage(runtime.botToken, Number(userChatId), outgoingText, {
      replyToMessageId: replyToUserId
    });
  }
  return copyMessage(runtime.botToken, Number(userChatId), message.chat.id, message.message_id, {
    caption: outgoingText || undefined,
    replyToMessageId: replyToUserId
  });
}

async function resolveSupportStaffName(ticketId?: string) {
  if (!ticketId) return "";
  const events = await listEvents(ticketId, 20);
  const welcomeEvent = events.find((event) => {
    const payload = event.payload as any;
    return event.event_type === "welcome_started" && payload && typeof payload.staff_name === "string";
  });
  return String((welcomeEvent?.payload as any)?.staff_name || "");
}

async function getConfiguredSupportStaffName() {
  const configured = String(await getSetting("SUPPORT_STAFF_NAME") || "").trim();
  if (!configured) return "";
  const lowered = configured.toLowerCase();
  if (lowered === "group" || lowered === "bot" || lowered === "telegram" || lowered === "support") return "";
  return configured;
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
