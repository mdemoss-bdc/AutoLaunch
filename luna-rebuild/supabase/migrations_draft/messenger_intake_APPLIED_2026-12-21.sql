-- =====================================================================
-- APPLIED 2026-12-21 to the self-hosted box (api.autolaunch.org),
-- additive only. Step zero of the Messenger integration (intake only).
--
-- messenger_connections: one row per AutoLaunch user holding their
-- Facebook Page connection for Messenger — mirrors instagram_connections
-- (applied earlier): tokens live server-side only, never shipped to the
-- browser or logged. The messenger-webhook Edge Function reads this table
-- with the service role to attribute inbound messages to an account.
-- Browsers get exactly one ability: SELECT their own row. There are
-- deliberately NO client INSERT / UPDATE / DELETE policies: only the
-- service role may create, rotate, or remove a connection.
--
-- messenger_messages: inbound Messenger intake, mirrors instagram_messages
-- (meta mid unique for dedupe, owner SELECT-only). Two deliberate
-- differences for step zero: user_id is NULLABLE (events for Pages with
-- no connection yet still land, unattributed, so delivery can be proven
-- end to end before any Page connects), and the full raw event is kept
-- as jsonb so the later bridge into closer_messages has everything it
-- needs. Echoes of the Page's own messages are stored flagged is_echo
-- with direction 'out', never as buyer messages.
-- =====================================================================

create table if not exists public.messenger_connections (
  user_id uuid primary key references auth.users (id) on delete cascade,
  page_id text not null unique,
  page_name text,
  access_token text,
  token_expires_at timestamptz,
  scope text,
  updated_at timestamptz default now()
);

comment on table public.messenger_connections is
  'Per-user Facebook Page connection for Messenger (Page id, Page access token). Written only by Edge Functions via the service role; tokens never leave the server. Step zero (intake) 2026-12-21.';

alter table public.messenger_connections enable row level security;

drop policy if exists "messenger_connections_select_own" on public.messenger_connections;
create policy "messenger_connections_select_own" on public.messenger_connections
  for select using (auth.uid() = user_id);

-- No insert / update / delete policies on purpose — see header.

create table if not exists public.messenger_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete cascade,
  page_id text not null,
  sender_id text not null,
  recipient_id text,
  participant_psid text,
  direction text not null default 'in',
  is_echo boolean not null default false,
  text text,
  mid text,
  status text not null default 'received',
  event_timestamp timestamptz,
  raw jsonb not null,
  created_at timestamptz not null default now(),
  constraint messenger_messages_direction_check check (direction in ('in', 'out'))
);

comment on table public.messenger_messages is
  'Inbound Facebook Messenger intake (step zero, 2026-12-21). Written only by the messenger-webhook Edge Function via the service role. user_id is set when the Page is connected (messenger_connections); null means unattributed intake. mid is unique: Meta retries land once.';

create unique index if not exists messenger_messages_mid_unique
  on public.messenger_messages (mid);
create index if not exists messenger_messages_page_thread_idx
  on public.messenger_messages (page_id, participant_psid, created_at);

alter table public.messenger_messages enable row level security;

drop policy if exists "messenger_messages_select_own" on public.messenger_messages;
create policy "messenger_messages_select_own" on public.messenger_messages
  for select to authenticated using (auth.uid() = user_id);

-- No insert / update / delete policies on purpose — service role only.

-- After applying, run: notify pgrst, 'reload schema';
