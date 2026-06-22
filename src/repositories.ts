import { supabase } from "./lib/supabase.js";

export async function upsertUser(input: {
  telegramUserId: number;
  chatId: number;
  username?: string;
  firstName?: string;
  lastName?: string;
}) {
  const { data, error } = await supabase
    .from("users")
    .upsert(
      {
        telegram_user_id: input.telegramUserId,
        chat_id: input.chatId,
        username: input.username ?? null,
        first_name: input.firstName ?? null,
        last_name: input.lastName ?? null,
        last_seen_at: new Date().toISOString()
      },
      { onConflict: "telegram_user_id" }
    )
    .select("*")
    .single();

  if (error) throw error;
  return data;
}

export async function getOpenTicketByUserId(userId: string) {
  const { data, error } = await supabase
    .from("tickets")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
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
  const ticketNo = `T${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const { data, error } = await supabase
    .from("tickets")
    .insert({
      user_id: userId,
      ticket_no: ticketNo,
      telegram_user_id: snapshot?.telegramUserId ?? null,
      chat_id: snapshot?.chatId ?? null,
      username: snapshot?.username ?? null,
      full_name: snapshot?.fullName ?? null,
      manager_topic_thread_id: snapshot?.managerTopicThreadId ?? null,
      manager_topic_name: snapshot?.managerTopicName ?? null,
      subject: subject ?? null,
      status: "open"
    })
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function closeTicket(ticketId: string) {
  const { data, error } = await supabase
    .from("tickets")
    .update({ status: "closed", closed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", ticketId)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function reopenTicket(ticketId: string) {
  const { data, error } = await supabase
    .from("tickets")
    .update({ status: "open", closed_at: null, updated_at: new Date().toISOString() })
    .eq("id", ticketId)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function insertMessage(input: Record<string, unknown>) {
  const { data, error } = await supabase.from("messages").insert(input).select("*").single();
  if (error) throw error;
  return data;
}

export async function recordProcessedUpdate(updateId: number) {
  const { error } = await supabase.from("processed_updates").insert({ update_id: updateId });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw error;
}

export async function recordEvent(input: {
  level?: "info" | "warn" | "error";
  eventType: string;
  ticketId?: string | null;
  message?: string;
  payload?: Record<string, unknown>;
}) {
  const { error } = await supabase.from("events").insert({
    level: input.level ?? "info",
    event_type: input.eventType,
    ticket_id: input.ticketId ?? null,
    message: input.message ?? null,
    payload: input.payload ?? {}
  });
  if (error) {
    console.error("failed to record event", error);
  }
}

export async function findMessageByManagerReplyMessageId(managerReplyMessageId: number) {
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .eq("manager_group_message_id", managerReplyMessageId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function findTicketByManagerTopicThreadId(managerTopicThreadId: number) {
  const { data, error } = await supabase
    .from("tickets")
    .select("*")
    .eq("manager_topic_thread_id", managerTopicThreadId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function updateTicketTopic(
  ticketId: string,
  input: { managerTopicThreadId?: number | null; managerTopicName?: string | null; managerTopicMessageId?: number | null }
) {
  const { data, error } = await supabase
    .from("tickets")
    .update({
      ...(typeof input.managerTopicThreadId !== "undefined" ? { manager_topic_thread_id: input.managerTopicThreadId } : {}),
      ...(typeof input.managerTopicName !== "undefined" ? { manager_topic_name: input.managerTopicName } : {}),
      ...(typeof input.managerTopicMessageId !== "undefined" ? { manager_topic_message_id: input.managerTopicMessageId } : {}),
      updated_at: new Date().toISOString()
    })
    .eq("id", ticketId)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function updateTicketNo(ticketId: string, ticketNo: string) {
  const { data, error } = await supabase
    .from("tickets")
    .update({
      ticket_no: ticketNo,
      updated_at: new Date().toISOString()
    })
    .eq("id", ticketId)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function getTicketById(ticketId: string) {
  const { data, error } = await supabase
    .from("tickets")
    .select("*")
    .eq("id", ticketId)
    .single();
  if (error) throw error;
  return data;
}

export async function listTickets(limit = 50, status?: string) {
  let query = supabase.from("tickets").select("*").order("created_at", { ascending: false }).limit(limit);
  if (status) query = query.eq("status", status);
  const { data, error } = await query;
  if (error) throw error;
  return data ?? [];
}

export async function countTickets(status?: string) {
  let query = supabase.from("tickets").select("id", { count: "exact", head: true });
  if (status) query = query.eq("status", status);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

export async function listMessages(ticketId: string, limit = 20) {
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .eq("ticket_id", ticketId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  const rows = data ?? [];
  const deduped = new Map<string, (typeof rows)[number]>();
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
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .eq("id", messageId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function findMessageByTelegramOrManagerMessageId(messageId: number) {
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .or(`telegram_message_id.eq.${messageId},manager_group_message_id.eq.${messageId},manager_topic_message_id.eq.${messageId}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function listEvents(ticketId?: string, limit = 50) {
  let query = supabase.from("events").select("*").order("created_at", { ascending: false }).limit(limit);
  if (ticketId) query = query.eq("ticket_id", ticketId);
  const { data, error } = await query;
  if (error) throw error;
  return data ?? [];
}

export async function countEvents(level?: string) {
  let query = supabase.from("events").select("id", { count: "exact", head: true });
  if (level) query = query.eq("level", level);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

export async function getSetting(key: string) {
  const { data, error } = await supabase
    .from("app_settings")
    .select("key,value,updated_at")
    .eq("key", key)
    .maybeSingle();
  if (error) throw error;
  return data?.value ?? "";
}

export async function setSetting(key: string, value: string) {
  const { data, error } = await supabase
    .from("app_settings")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" })
    .select("key,updated_at")
    .single();
  if (error) throw error;
  return data;
}

export async function getSettings(keys: string[]) {
  const { data, error } = await supabase
    .from("app_settings")
    .select("key,value,updated_at")
    .in("key", keys);
  if (error) throw error;
  return new Map((data ?? []).map((row) => [row.key, row]));
}
