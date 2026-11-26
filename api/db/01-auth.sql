create schema if not exists auth authorization mindsnap_service;

set role mindsnap_service;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists users_email_lower_key on auth.users (lower(email)) where email is not null;

create table if not exists auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  provider text not null check (provider in ('google', 'apple', 'email')),
  provider_id text not null,
  email text,
  provider_refresh_token text,
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  unique (provider, provider_id)
);
create index if not exists identities_user_idx on auth.identities (user_id);

-- tokens are stored only as sha256 hex; plaintext never reaches the database
create table if not exists auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  access_hash text not null unique,
  access_expires_at timestamptz not null,
  refresh_hash text not null unique,
  refresh_expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on auth.sessions (user_id);
create index if not exists sessions_refresh_expires_idx on auth.sessions (refresh_expires_at);

create table if not exists auth.oauth_states (
  state_hash text primary key,
  provider text not null,
  client text not null check (client in ('web', 'native')),
  code_challenge text,
  nonce text,
  expires_at timestamptz not null
);

create table if not exists auth.auth_codes (
  code_hash text primary key,
  user_id uuid not null references auth.users on delete cascade,
  code_challenge text,
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists auth_codes_user_idx on auth.auth_codes (user_id);

create table if not exists auth.email_tokens (
  token_hash text primary key,
  user_id uuid not null references auth.users on delete cascade,
  purpose text not null check (purpose = 'recovery'),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists email_tokens_user_idx on auth.email_tokens (user_id);

create table if not exists auth.rate_events (
  id bigint generated always as identity primary key,
  bucket text not null,
  key text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_events_bucket_key_created_idx on auth.rate_events (bucket, key, created_at);
create index if not exists rate_events_created_idx on auth.rate_events (created_at);

-- RLS policies in 02-schema.sql read the caller from the transaction-local setting set by withUser
create or replace function auth.uid() returns uuid
  language sql stable
  as $$ select nullif(current_setting('mindsnap.user_id', true), '')::uuid $$;

reset role;

-- auth tables are reachable only through withService (owner); the authenticated role gets nothing but auth.uid()
revoke all on schema auth from public;
grant usage on schema auth to mindsnap_authenticated;
revoke execute on all functions in schema auth from public;
grant execute on function auth.uid() to mindsnap_authenticated;
