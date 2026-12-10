type TelegramResponse<T> = { ok: true; result: T } | { ok: false; description: string };

const apiBase = "https://api.telegram.org";

export class TelegramApiError extends Error {
  method: string;
  description: string;
  status: number;
  constructor(method: string, status: number, description: string) {
    super(`Telegram API error on ${method}: ${description}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.description = description;
    this.status = status;
  }
}

async function telegramFetch<T>(token: string, method: string, body: unknown): Promise<T> {
  const response = await fetch(`${apiBase}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  const data = (await response.json()) as TelegramResponse<T>;
  if (!data.ok) {
    throw new TelegramApiError(method, response.status, data.description);
  }
  return data.result;
}

export function answerCallbackQuery(token: string, callbackQueryId: string, text?: string) {
  return telegramFetch<boolean>(token, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {})
  });
}

export function getMe(token: string) {
  return telegramFetch<{ id: number; is_bot: boolean; first_name: string; username?: string }>(token, "getMe", {});
}

export function getWebhookInfo(token: string) {
  return telegramFetch<{
    url: string;
    has_custom_certificate: boolean;
    pending_update_count: number;
    last_error_date?: number;
    last_error_message?: string;
    max_connections?: number;
    allowed_updates?: string[];
  }>(token, "getWebhookInfo", {});
}

export function getChat(token: string, chatId: number) {
  return telegramFetch<{
    id: number;
    type: "private" | "group" | "supergroup" | "channel";
    title?: string;
    username?: string;
    is_forum?: boolean;
  }>(token, "getChat", { chat_id: chatId });
}

export function getChatMember(
  token: string,
  chatId: number,
  userId: number
) {
  return telegramFetch<{
    status: string;
    user: { id: number; is_bot: boolean; first_name: string; username?: string };
    can_manage_chat?: boolean;
    can_delete_messages?: boolean;
    can_manage_topics?: boolean;
  }>(token, "getChatMember", { chat_id: chatId, user_id: userId });
}

export function sendMessage(
  token: string,
  chatId: number,
  text: string,
  options?: { replyToMessageId?: number; replyMarkup?: unknown; messageThreadId?: number }
) {
  return telegramFetch<{ message_id: number }>(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(options?.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
    ...(options?.messageThreadId ? { message_thread_id: options.messageThreadId } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  });
}

export function copyMessage(
  token: string,
  chatId: number,
  fromChatId: number,
  messageId: number,
  options?: { caption?: string; replyToMessageId?: number; replyMarkup?: unknown; messageThreadId?: number }
) {
  return telegramFetch<{ message_id: number }>(token, "copyMessage", {
    chat_id: chatId,
    from_chat_id: fromChatId,
    message_id: messageId,
    ...(options?.caption ? { caption: options.caption, parse_mode: "HTML" } : {}),
    ...(options?.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
    ...(options?.messageThreadId ? { message_thread_id: options.messageThreadId } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  });
}

export function deleteMessage(token: string, chatId: number, messageId: number) {
  return telegramFetch<boolean>(token, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId
  });
}

export function setMessageReaction(
  token: string,
  chatId: number,
  messageId: number,
  reactions: Array<{ type: "emoji"; emoji: string }>,
  options?: { isBig?: boolean }
) {
  return telegramFetch<boolean>(token, "setMessageReaction", {
    chat_id: chatId,
    message_id: messageId,
    reaction: reactions,
    ...(typeof options?.isBig === "boolean" ? { is_big: options.isBig } : {})
  });
}

export function editMessageText(
  token: string,
  chatId: number,
  messageId: number,
  text: string,
  options?: { replyMarkup?: unknown }
) {
  return telegramFetch<boolean>(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  });
}

export function createForumTopic(
  token: string,
  chatId: number,
  name: string,
  options?: { iconColor?: number; iconCustomEmojiId?: string }
) {
  return telegramFetch<{ message_thread_id: number; name: string; icon_color?: number; icon_custom_emoji_id?: string }>(
    token,
    "createForumTopic",
    {
      chat_id: chatId,
      name,
      ...(options?.iconColor ? { icon_color: options.iconColor } : {}),
      ...(options?.iconCustomEmojiId ? { icon_custom_emoji_id: options.iconCustomEmojiId } : {})
    }
  );
}

export function closeForumTopic(token: string, chatId: number, messageThreadId: number) {
  return telegramFetch<boolean>(token, "closeForumTopic", { chat_id: chatId, message_thread_id: messageThreadId });
}

export function reopenForumTopic(token: string, chatId: number, messageThreadId: number) {
  return telegramFetch<boolean>(token, "reopenForumTopic", { chat_id: chatId, message_thread_id: messageThreadId });
}

export function deleteForumTopic(token: string, chatId: number, messageThreadId: number) {
  return telegramFetch<boolean>(token, "deleteForumTopic", { chat_id: chatId, message_thread_id: messageThreadId });
}

export function editForumTopic(
  token: string,
  chatId: number,
  messageThreadId: number,
  options?: { name?: string; iconCustomEmojiId?: string }
) {
  return telegramFetch<boolean>(token, "editForumTopic", {
    chat_id: chatId,
    message_thread_id: messageThreadId,
    ...(typeof options?.name === "string" ? { name: options.name } : {}),
    ...(typeof options?.iconCustomEmojiId === "string" ? { icon_custom_emoji_id: options.iconCustomEmojiId } : {})
  });
}

export function setWebhook(token: string, url: string, secretToken: string) {
  return telegramFetch<boolean>(token, "setWebhook", {
    url,
    secret_token: secretToken,
    allowed_updates: ["message", "edited_message", "callback_query", "message_reaction", "message_reaction_count"]
  });
}

export function sendChatAction(
  token: string,
  chatId: number,
  action: "typing" | "upload_photo" | "upload_video" | "upload_document" = "typing"
) {
  return telegramFetch<boolean>(token, "sendChatAction", {
    chat_id: chatId,
    action
  });
}
