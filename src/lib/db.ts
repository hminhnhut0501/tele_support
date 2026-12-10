import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { env } from "../config.js";

const dbPath = env.SQLITE_PATH === ":memory:" ? ":memory:" : path.resolve(process.cwd(), env.SQLITE_PATH);

if (dbPath !== ":memory:") {
  mkdirSync(path.dirname(dbPath), { recursive: true });
}

export const db: Database.Database = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  telegram_user_id INTEGER UNIQUE NOT NULL,
  chat_id INTEGER NOT NULL,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_no TEXT UNIQUE,
  telegram_user_id INTEGER,
  chat_id INTEGER,
  username TEXT,
  full_name TEXT,
  manager_topic_thread_id INTEGER,
  manager_topic_name TEXT,
  manager_topic_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  subject TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  telegram_message_id INTEGER,
  manager_group_message_id INTEGER,
  manager_topic_message_id INTEGER,
  reply_to_manager_message_id INTEGER,
  text TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'info',
  event_type TEXT NOT NULL,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  message TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_manager_group_message_id ON messages (manager_group_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_ticket_created_at ON messages (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets (user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status_updated_at ON tickets (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_topic_thread_id ON tickets (manager_topic_thread_id);
CREATE INDEX IF NOT EXISTS idx_events_ticket_created_at ON events (ticket_id, created_at DESC);
`);

export function closeDb() {
  try {
    db.close();
  } catch {
    // Ignore if already closed
  }
}

export async function backupDatabase(backupDir = "data/backups", keepDays = 7): Promise<string | null> {
  if (dbPath === ":memory:") return null;
  const resolvedDir = path.resolve(process.cwd(), backupDir);
  mkdirSync(resolvedDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const targetPath = path.join(resolvedDir, `tele-support-${day}.db`);
  await db.backup(targetPath);

  const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  for (const name of readdirSync(resolvedDir)) {
    if (!name.startsWith("tele-support-") || !name.endsWith(".db")) continue;
    const fullPath = path.join(resolvedDir, name);
    try {
      if (statSync(fullPath).mtimeMs < cutoffMs) {
        unlinkSync(fullPath);
      }
    } catch {
      // Ignore cleanup error on individual file
    }
  }
  return targetPath;
}
