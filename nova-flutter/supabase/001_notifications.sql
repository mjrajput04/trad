-- NOVA — push tokens and notification preferences.
--
-- Run ONCE in Supabase → SQL Editor (project vdurrhxaffcszjfawfie).
-- Safe to re-run: every statement is idempotent.
--
-- Two tables:
--   device_tokens   which phone belongs to which user, so a push can be aimed
--   notify_prefs    what each user wants to be told about, read by nova-mailer
--                   BEFORE it sends, so a switch actually stops the message
--
-- Both are behind row-level security: a signed-in user can only ever see and
-- change their OWN rows. nova-mailer connects with the Postgres role directly
-- (not through PostgREST), so RLS does not block the sender.

-- ---------------------------------------------------------------- tokens

create table if not exists public.device_tokens (
  -- The FCM registration token IS the identity of an install. Making it the
  -- primary key means a reinstall or a token refresh upserts in place instead
  -- of piling up dead rows that FCM would reject one by one.
  token      text primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  platform   text not null default 'android',
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now()
);

-- The sender's query is "every token for these users", so index that way.
create index if not exists device_tokens_user_idx
  on public.device_tokens (user_id);

alter table public.device_tokens enable row level security;

drop policy if exists "own tokens readable" on public.device_tokens;
create policy "own tokens readable"
  on public.device_tokens for select
  using (auth.uid() = user_id);

drop policy if exists "own tokens writable" on public.device_tokens;
create policy "own tokens writable"
  on public.device_tokens for insert
  with check (auth.uid() = user_id);

drop policy if exists "own tokens updatable" on public.device_tokens;
create policy "own tokens updatable"
  on public.device_tokens for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Sign-out deletes the row. Scoped to the owner so one user cannot unsubscribe
-- another by guessing a token.
drop policy if exists "own tokens deletable" on public.device_tokens;
create policy "own tokens deletable"
  on public.device_tokens for delete
  using (auth.uid() = user_id);

-- ----------------------------------------------------------- preferences

create table if not exists public.notify_prefs (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  -- Default ON across the board: someone who installed a trade-alert app wants
  -- the trade alerts, and every switch is one tap away in Settings. A user with
  -- NO row is treated as all-on by both the app and the sender, so these
  -- defaults and that fallback must stay in step.
  alerts_push  boolean not null default true,
  alerts_email boolean not null default true,
  fills_push   boolean not null default true,
  fills_email  boolean not null default true,
  daily_email  boolean not null default true,
  updated_at   timestamptz not null default now()
);

alter table public.notify_prefs enable row level security;

drop policy if exists "own prefs readable" on public.notify_prefs;
create policy "own prefs readable"
  on public.notify_prefs for select
  using (auth.uid() = user_id);

drop policy if exists "own prefs insertable" on public.notify_prefs;
create policy "own prefs insertable"
  on public.notify_prefs for insert
  with check (auth.uid() = user_id);

drop policy if exists "own prefs updatable" on public.notify_prefs;
create policy "own prefs updatable"
  on public.notify_prefs for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ------------------------------------------------------------ the sender
--
-- One view so nova-mailer does not have to re-derive the fallback rule in SQL
-- every time: every user, their email, and their effective preferences with
-- "no row yet" already resolved to the defaults above.

create or replace view public.notify_targets as
select
  u.id    as user_id,
  u.email as email,
  coalesce(p.alerts_push,  true) as alerts_push,
  coalesce(p.alerts_email, true) as alerts_email,
  coalesce(p.fills_push,   true) as fills_push,
  coalesce(p.fills_email,  true) as fills_email,
  coalesce(p.daily_email,  true) as daily_email
from auth.users u
left join public.notify_prefs p on p.user_id = u.id
where u.email is not null;

-- The view reads auth.users, so it must never be reachable from the browser or
-- the phone. Only the service role and the direct Postgres connection get it.
revoke all on public.notify_targets from anon, authenticated;
