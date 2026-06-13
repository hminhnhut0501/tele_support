export const DEFAULT_MANAGER_MESSAGE_TEMPLATE = `{ticket_no}
New support message
From: {full_name}
Subject: {subject}
User ID: {user_id}
Chat ID: {chat_id}

{message}

{reply_hint}`;

export function renderManagerMessageTemplate(template: string, values: Record<string, string>) {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key) => values[key] ?? "");
}
