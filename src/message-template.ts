export const DEFAULT_MANAGER_MESSAGE_TEMPLATE = `📩 {full_name} ({username}) · {ticket_no}
🏷 {subject} · ID: {user_id}

{message}`;

export const DEFAULT_SUPPORT_REPLY_TEMPLATE = `👤 {staff_name}

{text}`;

export function renderManagerMessageTemplate(template: string, values: Record<string, string>) {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key) => values[key] ?? "");
}
