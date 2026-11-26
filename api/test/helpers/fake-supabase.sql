-- Small stand-in for the production Supabase database (test only, never a real project).
-- auth.users / auth.identities carry Supabase's column names (and more columns than the new schema);
-- the public tables follow supabase/migrations 0001, 0003-0005 column for column (0002 storage, 0006/0007 pg_net omitted).

create schema auth;

create table auth.users (
  instance_id uuid,
  id uuid primary key,
  aud varchar(255),
  role varchar(255),
  email varchar(255),
  encrypted_password varchar(255),
  email_confirmed_at timestamptz,
  invited_at timestamptz,
  confirmation_token varchar(255),
  confirmation_sent_at timestamptz,
  recovery_token varchar(255),
  recovery_sent_at timestamptz,
  email_change_token_new varchar(255),
  email_change varchar(255),
  email_change_sent_at timestamptz,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb,
  raw_user_meta_data jsonb,
  is_super_admin boolean,
  created_at timestamptz,
  updated_at timestamptz,
  phone text unique default null,
  phone_confirmed_at timestamptz,
  confirmed_at timestamptz generated always as (least(email_confirmed_at, phone_confirmed_at)) stored,
  banned_until timestamptz,
  reauthentication_token varchar(255) default '',
  is_sso_user boolean not null default false,
  deleted_at timestamptz,
  is_anonymous boolean not null default false
);

create table auth.identities (
  provider_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  identity_data jsonb not null,
  provider text not null,
  last_sign_in_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz,
  email text generated always as (lower(identity_data ->> 'email')) stored,
  id uuid not null default gen_random_uuid() primary key,
  unique (provider_id, provider)
);

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table public.profiles (
  id                    uuid primary key references auth.users(id) on delete cascade,
  display_name          text,
  last_nickname_change  timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- Supabase creates the profile row on sign-up, exactly like the new schema's trigger
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name) values (new.id, null) on conflict (id) do nothing;
  return new;
end;
$$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create table public.snaps (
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

create table public.mood_records (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  mood_level  smallint not null check (mood_level between 1 and 5),
  note        text,
  activities  text[] not null default '{}',
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz
);

create table public.remember_today (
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

create table public.activity_log (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  action      text not null,
  category    text not null,
  details     jsonb not null default '{}',
  user_agent  text,
  session_id  text,
  created_at  timestamptz not null default now()
);

create table public.personality_test_results (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  test_type   text not null check (test_type in ('shape', 'enneagram', 'life_cycle')),
  input       jsonb not null default '{}',
  result_key  text not null,
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz
);

create table public.personality_test_content (
  test_type    text not null check (test_type in ('shape', 'enneagram', 'life_cycle')),
  content_key  text not null,
  content      jsonb not null,
  updated_at   timestamptz not null default now(),
  primary key (test_type, content_key)
);

create type public.sentiment_source_table as enum ('snap', 'mood_record', 'remember_today');

create table public.sentiment_analysis (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users(id) on delete cascade,
  source_table         public.sentiment_source_table not null,
  source_id            uuid not null,
  status               text not null default 'pending'
                         check (status in ('pending', 'completed', 'failed')),
  sentiment_score      real,
  sentiment_magnitude  real,
  entities             jsonb,
  error_message        text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (source_table, source_id)
);

alter table public.profiles add column sentiment_analysis_enabled boolean not null default true;

-- RLS on, as in Supabase (the migration reads with row_security = off and a bypassing role)
alter table public.profiles enable row level security;
alter table public.snaps enable row level security;
alter table public.mood_records enable row level security;
alter table public.remember_today enable row level security;
alter table public.activity_log enable row level security;
alter table public.personality_test_results enable row level security;
alter table public.personality_test_content enable row level security;
alter table public.sentiment_analysis enable row level security;

-- Supabase Storage's catalog (only the columns the migration reads); used to cross-check the REST listing
create schema storage;
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text,
  name text,
  owner uuid,
  created_at timestamptz default now(),
  metadata jsonb
);
