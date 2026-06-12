type TelegramResponse<T> = { ok: true; result: T } | { ok: false; description: string };

const apiBase = "https://api.telegram.org";

async function telegramFetch<T>(token: string, method: string, body: unknown): Promise<T> {
  const response = await fetch(`${apiBase}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  const data = (await response.json()) as TelegramResponse<T>;
  if (!data.ok) {
    throw new Error(`Telegram API error on ${method}: ${data.description}`);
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

export function sendMessage(
  token: string,
  chatId: number,
  text: string,
  options?: { replyToMessageId?: number; replyMarkup?: unknown }
) {
  return telegramFetch<{ message_id: number }>(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(options?.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  });
}

export function copyMessage(
  token: string,
  chatId: number,
  fromChatId: number,
  messageId: number,
  options?: { caption?: string; replyToMessageId?: number; replyMarkup?: unknown }
) {
  return telegramFetch<{ message_id: number }>(token, "copyMessage", {
    chat_id: chatId,
    from_chat_id: fromChatId,
    message_id: messageId,
    ...(options?.caption ? { caption: options.caption, parse_mode: "HTML" } : {}),
    ...(options?.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  });
}

export function deleteMessage(token: string, chatId: number, messageId: number) {
  return telegramFetch<boolean>(token, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId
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

export function setWebhook(token: string, url: string, secretToken: string) {
  return telegramFetch<boolean>(token, "setWebhook", {
    url,
    secret_token: secretToken,
    allowed_updates: ["message", "edited_message", "callback_query"]
  });
}
