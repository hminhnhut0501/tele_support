-- Safe migration for forum topic support.
-- Run this after the base schema to add topic-aware columns without affecting existing tickets.

alter table public.tickets
  add column if not exists manager_topic_thread_id bigint;

alter table public.tickets
  add column if not exists manager_topic_name text;

alter table public.tickets
  add column if not exists manager_topic_message_id bigint;

alter table public.messages
  add column if not exists manager_topic_message_id bigint;

do $$
begin
  if not exists (
    select 1
    from pg_indexes
    where schemaname = 'public'
      and indexname = 'idx_tickets_manager_topic_thread_id'
  ) then
    create index idx_tickets_manager_topic_thread_id
      on public.tickets (manager_topic_thread_id);
  end if;
end $$;

