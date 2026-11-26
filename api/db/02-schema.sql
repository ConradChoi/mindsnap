-- mindsnap public schema, ported from supabase/migrations 0001,0003-0007 (0002 storage dropped).
-- Supabase-only parts (pg_net, vault, net.http_post, extensions schema) are removed; sentiment analysis is
-- processed by the API worker, the trigger only writes the pending row. Idempotent: safe to re-run.

set role mindsnap_service;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.profiles (
  id                    uuid primary key references auth.users(id) on delete cascade,
  display_name          text,
  last_nickname_change  timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  sentiment_analysis_enabled boolean not null default true
);
alter table public.profiles add column if not exists sentiment_analysis_enabled boolean not null default true;
alter table public.profiles enable row level security;
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select using (auth.uid() = id);
drop policy if exists profiles_insert_own on public.profiles;
create policy profiles_insert_own on public.profiles
  for insert with check (auth.uid() = id);
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);
drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, null)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create table if not exists public.snaps (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  title        text not null check (char_length(title) between 1 and 200),
  note         text,
  image_path   text,
  audio_path   text,
  tags         text[] not null default '{}',
  captured_at  timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz
);
create index if not exists snaps_user_active_idx
  on public.snaps (user_id, created_at desc) where deleted_at is null;
create index if not exists snaps_user_trash_idx
  on public.snaps (user_id, deleted_at) where deleted_at is not null;
alter table public.snaps enable row level security;
drop policy if exists snaps_select_own on public.snaps;
create policy snaps_select_own on public.snaps
  for select using (auth.uid() = user_id);
drop policy if exists snaps_insert_own on public.snaps;
create policy snaps_insert_own on public.snaps
  for insert with check (auth.uid() = user_id);
drop policy if exists snaps_update_own on public.snaps;
create policy snaps_update_own on public.snaps
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop trigger if exists snaps_set_updated_at on public.snaps;
create trigger snaps_set_updated_at
  before update on public.snaps
  for each row execute function public.set_updated_at();

create table if not exists public.mood_records (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  mood_level  smallint not null check (mood_level between 1 and 5),
  note        text,
  activities  text[] not null default '{}',
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz
);
create index if not exists mood_records_user_active_idx
  on public.mood_records (user_id, created_at desc) where deleted_at is null;
create index if not exists mood_records_user_trash_idx
  on public.mood_records (user_id, deleted_at) where deleted_at is not null;
alter table public.mood_records enable row level security;
drop policy if exists mood_records_select_own on public.mood_records;
create policy mood_records_select_own on public.mood_records
  for select using (auth.uid() = user_id);
drop policy if exists mood_records_insert_own on public.mood_records;
create policy mood_records_insert_own on public.mood_records
  for insert with check (auth.uid() = user_id);
drop policy if exists mood_records_update_own on public.mood_records;
create policy mood_records_update_own on public.mood_records
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table if not exists public.remember_today (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  mood_level        smallint not null check (mood_level between 1 and 5),
  memorable_event   text not null,
  reason            text not null,
  cause             text not null,
  improvement       text not null,
  action            text not null,
  summary           text not null,
  selected_date     timestamptz,
  with_notification boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  deleted_at        timestamptz
);
create index if not exists remember_today_user_active_idx
  on public.remember_today (user_id, created_at desc) where deleted_at is null;
create index if not exists remember_today_user_trash_idx
  on public.remember_today (user_id, deleted_at) where deleted_at is not null;
alter table public.remember_today enable row level security;
drop policy if exists remember_today_select_own on public.remember_today;
create policy remember_today_select_own on public.remember_today
  for select using (auth.uid() = user_id);
drop policy if exists remember_today_insert_own on public.remember_today;
create policy remember_today_insert_own on public.remember_today
  for insert with check (auth.uid() = user_id);
drop policy if exists remember_today_update_own on public.remember_today;
create policy remember_today_update_own on public.remember_today
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop trigger if exists remember_today_set_updated_at on public.remember_today;
create trigger remember_today_set_updated_at
  before update on public.remember_today
  for each row execute function public.set_updated_at();

create table if not exists public.activity_log (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  action      text not null,
  category    text not null,
  details     jsonb not null default '{}',
  user_agent  text,
  session_id  text,
  created_at  timestamptz not null default now()
);
create index if not exists activity_log_user_idx
  on public.activity_log (user_id, created_at desc);
alter table public.activity_log enable row level security;
drop policy if exists activity_log_select_own on public.activity_log;
create policy activity_log_select_own on public.activity_log
  for select using (auth.uid() = user_id);
drop policy if exists activity_log_insert_own on public.activity_log;
create policy activity_log_insert_own on public.activity_log
  for insert with check (auth.uid() = user_id);
-- no update/delete policy: logs are immutable, only the service role may purge them

create table if not exists public.personality_test_results (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  test_type   text not null check (test_type in ('shape', 'enneagram', 'life_cycle')),
  input       jsonb not null default '{}',
  result_key  text not null,
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz
);
create index if not exists personality_test_results_user_active_idx
  on public.personality_test_results (user_id, created_at desc) where deleted_at is null;
alter table public.personality_test_results enable row level security;
drop policy if exists personality_test_results_select_own on public.personality_test_results;
create policy personality_test_results_select_own on public.personality_test_results
  for select using (auth.uid() = user_id);
drop policy if exists personality_test_results_insert_own on public.personality_test_results;
create policy personality_test_results_insert_own on public.personality_test_results
  for insert with check (auth.uid() = user_id);
drop policy if exists personality_test_results_update_own on public.personality_test_results;
create policy personality_test_results_update_own on public.personality_test_results
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table if not exists public.personality_test_content (
  test_type    text not null check (test_type in ('shape', 'enneagram', 'life_cycle')),
  content_key  text not null,
  content      jsonb not null,
  updated_at   timestamptz not null default now(),
  primary key (test_type, content_key)
);
alter table public.personality_test_content enable row level security;
drop policy if exists personality_test_content_select_all on public.personality_test_content;
create policy personality_test_content_select_all on public.personality_test_content
  for select using (true);
drop trigger if exists personality_test_content_set_updated_at on public.personality_test_content;
create trigger personality_test_content_set_updated_at
  before update on public.personality_test_content
  for each row execute function public.set_updated_at();
-- content is written only through the service role

do $$
begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where n.nspname = 'public' and t.typname = 'sentiment_source_table') then
    create type public.sentiment_source_table as enum ('snap', 'mood_record', 'remember_today');
  end if;
end
$$;

create table if not exists public.sentiment_analysis (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users(id) on delete cascade,
  source_table         public.sentiment_source_table not null,
  source_id            uuid not null,
  status               text not null default 'pending'
                         check (status in ('pending', 'completed', 'failed')),
  sentiment_score      real,     -- -1.0 .. 1.0
  sentiment_magnitude  real,     -- >= 0
  entities             jsonb,    -- [{name, type, salience}, ...]
  error_message        text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  claimed_at           timestamptz,  -- worker lease: set while a worker owns a pending row (never exposed by the API)
  unique (source_table, source_id)
);
alter table public.sentiment_analysis add column if not exists claimed_at timestamptz;
create index if not exists sentiment_analysis_user_idx
  on public.sentiment_analysis (user_id, created_at desc);
-- worker claim and the 03:30 stale-pending purge scan only pending rows by age
create index if not exists sentiment_analysis_pending_idx
  on public.sentiment_analysis (created_at) where status = 'pending';
alter table public.sentiment_analysis enable row level security;
drop policy if exists sentiment_analysis_select_own on public.sentiment_analysis;
create policy sentiment_analysis_select_own on public.sentiment_analysis
  for select using (auth.uid() = user_id);
drop trigger if exists sentiment_analysis_set_updated_at on public.sentiment_analysis;
create trigger sentiment_analysis_set_updated_at
  before update on public.sentiment_analysis
  for each row execute function public.set_updated_at();

-- Writes a pending row in the same transaction; the API worker processes it later.
-- security definer: authenticated has no write access to sentiment_analysis.
create or replace function public.notify_analyze_sentiment()
returns trigger
language plpgsql
security definer set search_path = public, pg_temp
as $$
declare
  v_source_table text;
  v_text text;
  v_enabled boolean;
begin
  -- opted-out users get no row at all; a missing profile (NULL) counts as enabled
  select sentiment_analysis_enabled into v_enabled
  from public.profiles
  where id = new.user_id;

  if v_enabled is false then
    return new;
  end if;

  if tg_table_name = 'snaps' then
    v_source_table := 'snap';
    v_text := new.note;
  elsif tg_table_name = 'mood_records' then
    v_source_table := 'mood_record';
    v_text := new.note;
  elsif tg_table_name = 'remember_today' then
    v_source_table := 'remember_today';
    v_text := concat_ws(
      E'\n',
      '기억에 남는 일: ' || new.memorable_event,
      '이유: ' || new.reason,
      '원인: ' || new.cause,
      '개선할 점: ' || new.improvement,
      '행동: ' || new.action,
      '요약: ' || new.summary
    );
  else
    return new;
  end if;

  if v_text is null or btrim(v_text) = '' then
    return new;
  end if;

  insert into public.sentiment_analysis (user_id, source_table, source_id, status)
  values (new.user_id, v_source_table::public.sentiment_source_table, new.id, 'pending')
  on conflict (source_table, source_id) do nothing;

  return new;
end;
$$;

drop trigger if exists snaps_notify_sentiment on public.snaps;
create trigger snaps_notify_sentiment
  after insert on public.snaps
  for each row execute function public.notify_analyze_sentiment();
drop trigger if exists mood_records_notify_sentiment on public.mood_records;
create trigger mood_records_notify_sentiment
  after insert on public.mood_records
  for each row execute function public.notify_analyze_sentiment();
drop trigger if exists remember_today_notify_sentiment on public.remember_today;
create trigger remember_today_notify_sentiment
  after insert on public.remember_today
  for each row execute function public.notify_analyze_sentiment();

reset role;
