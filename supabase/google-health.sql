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
revoke all on public.purgatory_google_health_connections from anon, authenticated;
grant all on public.purgatory_google_health_connections to service_role;
create index if not exists purgatory_google_health_last_sync_idx on public.purgatory_google_health_connections(last_sync_at);

-- Encrypted imported metrics are stored separately from the general application state.
-- This keeps health records out of browser localStorage and ordinary JSON backups.
create table if not exists public.purgatory_google_health_data (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data_iv text not null,
  data_ciphertext text not null,
  synced_at timestamptz,
  date_from date,
  date_to date,
  updated_at timestamptz not null default now()
);
alter table public.purgatory_google_health_data enable row level security;
revoke all on public.purgatory_google_health_data from anon, authenticated;
grant all on public.purgatory_google_health_data to service_role;

-- Short-lived one-time OAuth state nonces prevent callback replay.
create table if not exists public.purgatory_google_health_oauth_states (
  nonce uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.purgatory_google_health_oauth_states enable row level security;
revoke all on public.purgatory_google_health_oauth_states from anon, authenticated;
grant all on public.purgatory_google_health_oauth_states to service_role;
create index if not exists purgatory_google_health_oauth_expiry_idx
  on public.purgatory_google_health_oauth_states(expires_at);
