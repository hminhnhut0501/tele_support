import { randomUUID } from "node:crypto";
import { db } from "./lib/db.js";

function nowIso() {
  return new Date().toISOString();
}

function parsePayload(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function hydrateMessage(row: any) {
  if (!row) return row;
  return { ...row, payload: parsePayload(row.payload) };
}

function hydrateEvent(row: any) {
  if (!row) return row;
  return { ...row, payload: parsePayload(row.payload) };
}

export async function upsertUser(input: {
  telegramUserId: number;
  chatId: number;
  username?: string;
  firstName?: string;
  lastName?: string;
}) {
  const now = nowIso();
  const existing = db
    .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
    .get(input.telegramUserId) as { id: string } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE users
       SET chat_id = ?, username = ?, first_name = ?, last_name = ?, last_seen_at = ?
       WHERE id = ?`
    ).run(
      input.chatId,
      input.username ?? null,
      input.firstName ?? null,
      input.lastName ?? null,
      now,
      existing.id
    );
    return db.prepare("SELECT * FROM users WHERE id = ?").get(existing.id) as any;
  }

  const id = randomUUID();
  db.prepare(
    `INSERT INTO users (id, telegram_user_id, chat_id, username, first_name, last_name, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.telegramUserId,
    input.chatId,
    input.username ?? null,
    input.firstName ?? null,
    input.lastName ?? null,
    now,
    now
  );
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
}

export async function getUserById(userId: string) {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as any;
  if (!row) throw new Error(`User not found: ${userId}`);
  return row;
}

export async function getOpenTicketByUserId(userId: string) {
  return (
    (db
      .prepare(
        `SELECT * FROM tickets
         WHERE user_id = ? AND status = 'open'
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(userId) as any) ?? null
  );
}

export async function createTicket(
  userId: string,
  subject?: string,
  snapshot?: {
    telegramUserId?: number;
    chatId?: number;
    username?: string | null;
    fullName?: string | null;
    managerTopicThreadId?: number | null;
    managerTopicName?: string | null;
  }
) {
  const id = randomUUID();
  const now = nowIso();
  const baseTicketNo = `T${now.replace(/\D/g, "").slice(0, 14)}`;
  const collision = db.prepare("SELECT 1 FROM tickets WHERE ticket_no = ?").get(baseTicketNo);
  const ticketNo = collision ? `${baseTicketNo}${Math.floor(10 + Math.random() * 90)}` : baseTicketNo;

  db.prepare(
    `INSERT INTO tickets (
      id, user_id, ticket_no, telegram_user_id, chat_id, username, full_name,
      manager_topic_thread_id, manager_topic_name, subject, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
  ).run(
    id,
    userId,
    ticketNo,
    snapshot?.telegramUserId ?? null,
    snapshot?.chatId ?? null,
    snapshot?.username ?? null,
    snapshot?.fullName ?? null,
    snapshot?.managerTopicThreadId ?? null,
    snapshot?.managerTopicName ?? null,
    subject ?? null,
    now,
    now
  );

  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as any;
}

export async function closeTicket(ticketId: string) {
  const now = nowIso();
  db.prepare("UPDATE tickets SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(now, now, ticketId);
  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
}

export async function reopenTicket(ticketId: string) {
  const now = nowIso();
  db.prepare("UPDATE tickets SET status = 'open', closed_at = NULL, updated_at = ? WHERE id = ?").run(now, ticketId);
  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
}

export async function updateTicketSubject(ticketId: string, subject: string) {
  const now = nowIso();
  db.prepare("UPDATE tickets SET subject = ?, updated_at = ? WHERE id = ?").run(subject, now, ticketId);
  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
}

export async function insertMessage(input: Record<string, unknown>) {
  const id = randomUUID();
  const now = nowIso();
  const payloadStr = JSON.stringify(input.payload ?? {});

  db.prepare(
    `INSERT INTO messages (
      id, ticket_id, direction, telegram_message_id, manager_group_message_id,
      manager_topic_message_id, reply_to_manager_message_id, text, payload, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.ticket_id ?? null,
    input.direction ?? "user_to_admin",
    input.telegram_message_id ?? null,
    input.manager_group_message_id ?? null,
    input.manager_topic_message_id ?? null,
    input.reply_to_manager_message_id ?? null,
    input.text ?? null,
    payloadStr,
    now
  );

  return hydrateMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
}

export async function recordProcessedUpdate(updateId: number) {
  const info = db
    .prepare("INSERT OR IGNORE INTO processed_updates (update_id, processed_at) VALUES (?, ?)")
    .run(updateId, nowIso());
  return info.changes > 0;
}

export async function recordEvent(input: {
  level?: "info" | "warn" | "error";
  eventType: string;
  ticketId?: string | null;
  message?: string;
  payload?: Record<string, unknown>;
}) {
  try {
    db.prepare(
      `INSERT INTO events (id, level, event_type, ticket_id, message, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      randomUUID(),
      input.level ?? "info",
      input.eventType,
      input.ticketId ?? null,
      input.message ?? null,
      JSON.stringify(input.payload ?? {}),
      nowIso()
    );
  } catch (error) {
    console.error("failed to record event", error);
  }
}

export async function findMessageByManagerReplyMessageId(managerReplyMessageId: number) {
  const row = db
    .prepare(
      `SELECT * FROM messages
       WHERE manager_group_message_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(managerReplyMessageId);
  return row ? hydrateMessage(row) : null;
}

export async function findTicketByManagerTopicThreadId(managerTopicThreadId: number) {
  return (
    (db
      .prepare("SELECT * FROM tickets WHERE manager_topic_thread_id = ? LIMIT 1")
      .get(managerTopicThreadId) as any) ?? null
  );
}

export async function updateTicketTopic(
  ticketId: string,
  input: { managerTopicThreadId?: number | null; managerTopicName?: string | null; managerTopicMessageId?: number | null }
) {
  const fields: string[] = [];
  const params: unknown[] = [];

  if (typeof input.managerTopicThreadId !== "undefined") {
    fields.push("manager_topic_thread_id = ?");
    params.push(input.managerTopicThreadId);
  }
  if (typeof input.managerTopicName !== "undefined") {
    fields.push("manager_topic_name = ?");
    params.push(input.managerTopicName);
  }
  if (typeof input.managerTopicMessageId !== "undefined") {
    fields.push("manager_topic_message_id = ?");
    params.push(input.managerTopicMessageId);
  }
  fields.push("updated_at = ?");
  params.push(nowIso(), ticketId);

  db.prepare(`UPDATE tickets SET ${fields.join(", ")} WHERE id = ?`).run(...params);
  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
}

export async function updateTicketNo(ticketId: string, ticketNo: string) {
  db.prepare("UPDATE tickets SET ticket_no = ?, updated_at = ? WHERE id = ?").run(ticketNo, nowIso(), ticketId);
  return db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
}

export async function getTicketById(ticketId: string) {
  const row = db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId) as any;
  if (!row) throw new Error(`Ticket not found: ${ticketId}`);
  return row;
}

export async function listTickets(limit = 50, status?: string) {
  if (status) {
    return db
      .prepare("SELECT * FROM tickets WHERE status = ? ORDER BY created_at DESC LIMIT ?")
      .all(status, limit) as any[];
  }
  return db.prepare("SELECT * FROM tickets ORDER BY created_at DESC LIMIT ?").all(limit) as any[];
}

export async function countTickets(status?: string) {
  const row = status
    ? (db.prepare("SELECT COUNT(*) as count FROM tickets WHERE status = ?").get(status) as { count: number })
    : (db.prepare("SELECT COUNT(*) as count FROM tickets").get() as { count: number });
  return row?.count ?? 0;
}

export async function listMessages(ticketId: string, limit = 20) {
  const rows = (
    db
      .prepare("SELECT * FROM messages WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(ticketId, limit) as any[]
  ).map(hydrateMessage);

  const deduped = new Map<string, any>();
  for (const row of rows) {
    const key = `${String(row.telegram_message_id ?? "")}:${String(row.direction ?? "")}`;
    if (!deduped.has(key)) deduped.set(key, row);
  }
  return Array.from(deduped.values()).sort((a, b) => {
    const at = new Date(a.created_at || 0).getTime();
    const bt = new Date(b.created_at || 0).getTime();
    return at - bt;
  });
}

export async function getMessageById(messageId: string) {
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId);
  return row ? hydrateMessage(row) : null;
}

export async function findMessageByTelegramOrManagerMessageId(messageId: number) {
  const row = db
    .prepare(
      `SELECT * FROM messages
       WHERE telegram_message_id = ? OR manager_group_message_id = ? OR manager_topic_message_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(messageId, messageId, messageId);
  return row ? hydrateMessage(row) : null;
}

export async function listEvents(ticketId?: string, limit = 50) {
  const rows = ticketId
    ? (db
        .prepare("SELECT * FROM events WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(ticketId, limit) as any[])
    : (db.prepare("SELECT * FROM events ORDER BY created_at DESC LIMIT ?").all(limit) as any[]);
  return rows.map(hydrateEvent);
}

export async function countEvents(level?: string) {
  const row = level
    ? (db.prepare("SELECT COUNT(*) as count FROM events WHERE level = ?").get(level) as { count: number })
    : (db.prepare("SELECT COUNT(*) as count FROM events").get() as { count: number });
  return row?.count ?? 0;
}

export async function getSetting(key: string) {
  const row = db
    .prepare("SELECT key, value, updated_at FROM app_settings WHERE key = ?")
    .get(key) as { key: string; value: string; updated_at: string } | undefined;
  return row?.value ?? "";
}

export async function setSetting(key: string, value: string) {
  const now = nowIso();
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, now);
  return { key, updated_at: now };
}

export async function getSettings(keys: string[]) {
  if (!keys.length) return new Map<string, { key: string; value: string; updated_at: string }>();
  const placeholders = keys.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT key, value, updated_at FROM app_settings WHERE key IN (${placeholders})`)
    .all(...keys) as Array<{ key: string; value: string; updated_at: string }>;
  return new Map(rows.map((row) => [row.key, row]));
}

export function pruneOldRecords(options: { updatesDays?: number; eventsDays?: number } = {}) {
  const updatesCutoff = new Date(Date.now() - (options.updatesDays ?? 7) * 24 * 60 * 60 * 1000).toISOString();
  const eventsCutoff = new Date(Date.now() - (options.eventsDays ?? 30) * 24 * 60 * 60 * 1000).toISOString();

  const updatesRes = db.prepare("DELETE FROM processed_updates WHERE processed_at < ?").run(updatesCutoff);
  const eventsRes = db.prepare("DELETE FROM events WHERE created_at < ?").run(eventsCutoff);
  db.pragma("wal_checkpoint(TRUNCATE)");

  return {
    deletedUpdates: updatesRes.changes,
    deletedEvents: eventsRes.changes
  };
}
