create extension if not exists pgcrypto;

create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint unique not null,
  chat_id bigint not null,
  username text,
  first_name text,
  last_name text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table if not exists public.tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  ticket_no text unique,
  telegram_user_id bigint,
  chat_id bigint,
  username text,
  full_name text,
  manager_topic_thread_id bigint,
  manager_topic_name text,
  manager_topic_message_id bigint,
  status text not null default 'open',
  subject text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);

alter table public.tickets add column if not exists ticket_no text;
alter table public.tickets add column if not exists telegram_user_id bigint;
alter table public.tickets add column if not exists chat_id bigint;
alter table public.tickets add column if not exists username text;
alter table public.tickets add column if not exists full_name text;
alter table public.tickets add column if not exists manager_topic_thread_id bigint;
alter table public.tickets add column if not exists manager_topic_name text;
alter table public.tickets add column if not exists manager_topic_message_id bigint;
alter table public.tickets add column if not exists updated_at timestamptz not null default now();

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  direction text not null,
  telegram_message_id bigint,
  manager_group_message_id bigint,
  manager_topic_message_id bigint,
  reply_to_manager_message_id bigint,
  text text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.processed_updates (
  update_id bigint primary key,
  processed_at timestamptz not null default now()
);

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  level text not null default 'info',
  event_type text not null,
  ticket_id uuid references public.tickets(id) on delete set null,
  message text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.app_settings (
  key text primary key,
  value text not null default '',
  updated_at timestamptz not null default now()
);

create index if not exists idx_messages_manager_group_message_id
  on public.messages (manager_group_message_id);

create index if not exists idx_tickets_user_id
  on public.tickets (user_id);

create index if not exists idx_tickets_status_updated_at
  on public.tickets (status, updated_at desc);

create index if not exists idx_events_ticket_created_at
  on public.events (ticket_id, created_at desc);
