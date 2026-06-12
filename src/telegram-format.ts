export function formatUserSummary(message: any) {
  const from = message.from ?? {};
  const userName =
    [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "Unknown";

  return [
    "<b>New support message</b>",
    `From: ${escapeHtml(userName)}`,
    `User ID: <code>${from.id ?? "n/a"}</code>`,
    `Chat ID: <code>${message.chat?.id ?? "n/a"}</code>`
  ].join("\n");
}

export function formatAdminReplyText(text: string) {
  return `Support reply:\n${escapeHtml(text)}`;
}

export function renderSupportReplyTemplate(template: string, values: Record<string, string>) {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key) => values[key] ?? "");
}

export function formatTicketCard(ticket: any, messages: any[] = []) {
  const status = String(ticket?.status || "open").toUpperCase();
  const username = ticket?.username ? `@${ticket.username}` : "-";
  const fullName = ticket?.full_name || "-";
  const lines = [
    `<b>${escapeHtml(ticket?.ticket_no || "TICKET")}</b> <code>${escapeHtml(status)}</code>`,
    `User: <b>${escapeHtml(fullName)}</b> (${escapeHtml(username)})`,
    `User ID: <code>${escapeHtml(String(ticket?.telegram_user_id || ""))}</code>`,
    `Chat ID: <code>${escapeHtml(String(ticket?.chat_id || ""))}</code>`,
    `Subject: ${escapeHtml(ticket?.subject || "-")}`,
    "",
    "<b>Recent messages</b>"
  ];
  for (const msg of messages.slice(0, 8)) {
    const direction = String(msg?.direction || "").toUpperCase() === "ADMIN_TO_USER" ? "Admin -> User" : "User -> Admin";
    const preview = String(msg?.text || msg?.raw_data?.message_type || "").slice(0, 120) || "-";
    lines.push(`- <code>${escapeHtml(direction)}</code>: ${escapeHtml(preview)}`);
  }
  lines.push("", "Reply to the ticket message or use the buttons below.");
  return lines.join("\n");
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
