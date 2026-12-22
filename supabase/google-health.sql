-- Private Google Health OAuth token vault. Only the Supabase Edge Function service role can access it.
create table if not exists public.purgatory_google_health_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  token_iv text not null,
  token_ciphertext text not null,
  google_user_id text,
  health_user_id text,
  scopes text not null default '',
  connected_at timestamptz not null default now(),
  last_sync_at timestamptz,
  last_sync_from date,
  last_sync_to date,
  last_error text,
  updated_at timestamptz not null default now()
);
alter table public.purgatory_google_health_connections enable row level security;
revoke all on public.purgatory_google_health_connections from public, anon, authenticated;
grant all on public.purgatory_google_health_connections to service_role;
create index if not exists purgatory_google_health_last_sync_idx on public.purgatory_google_health_connections(last_sync_at);

-- Encrypted imported metrics are stored separately from the general application state.
-- This keeps health records out of browser localStorage and ordinary JSON backups.
create table if not exists public.purgatory_google_health_data (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data_iv text,
  data_ciphertext text,
  deleted_at timestamptz,
  synced_at timestamptz,
  date_from date,
  date_to date,
  updated_at timestamptz not null default now(),
  revision uuid not null default gen_random_uuid()
);
alter table public.purgatory_google_health_data enable row level security;
revoke all on public.purgatory_google_health_data from public, anon, authenticated;
grant all on public.purgatory_google_health_data to service_role;

-- Short-lived one-time OAuth state nonces prevent callback replay.
create table if not exists public.purgatory_google_health_oauth_states (
  nonce uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  code_verifier text,
  created_at timestamptz not null default now()
);
alter table public.purgatory_google_health_oauth_states enable row level security;
revoke all on public.purgatory_google_health_oauth_states from public, anon, authenticated;
grant all on public.purgatory_google_health_oauth_states to service_role;
alter table public.purgatory_google_health_oauth_states add column if not exists code_verifier text;
create index if not exists purgatory_google_health_oauth_expiry_idx
  on public.purgatory_google_health_oauth_states(expires_at);

-- Upgrade an already-created encrypted data vault without destroying any ciphertext.
alter table public.purgatory_google_health_data alter column data_iv drop not null;
alter table public.purgatory_google_health_data alter column data_ciphertext drop not null;
alter table public.purgatory_google_health_data add column if not exists deleted_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.purgatory_google_health_data'::regclass
      and conname = 'purgatory_google_health_data_cipher_pair_check'
  ) then
    alter table public.purgatory_google_health_data
      add constraint purgatory_google_health_data_cipher_pair_check
      check ((data_iv is null and data_ciphertext is null) or (data_iv is not null and data_ciphertext is not null));
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.purgatory_google_health_data'::regclass
      and conname = 'purgatory_google_health_data_tombstone_check'
  ) then
    alter table public.purgatory_google_health_data
      add constraint purgatory_google_health_data_tombstone_check
      check (deleted_at is null or (data_iv is null and data_ciphertext is null));
  end if;
end
$$;

-- Unique revision tokens make encrypted-row compare-and-swap safe even for
-- multiple writes occurring within the same millisecond.
alter table public.purgatory_google_health_data
  add column if not exists revision uuid not null default gen_random_uuid();
