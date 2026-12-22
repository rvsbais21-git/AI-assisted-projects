-- Secure server-side Google Calendar OAuth token vault.
-- Only the google-calendar Edge Function service role can read or write these records.
create table if not exists public.purgatory_google_calendar_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  token_iv text not null,
  token_ciphertext text not null,
  scopes text not null default '',
  connected_at timestamptz not null default now(),
  last_error text,
  updated_at timestamptz not null default now()
);
alter table public.purgatory_google_calendar_connections enable row level security;
revoke all on public.purgatory_google_calendar_connections from public, anon, authenticated;
grant all on public.purgatory_google_calendar_connections to service_role;

-- Short-lived, one-time state + PKCE verifier records protect the OAuth callback.
create table if not exists public.purgatory_google_calendar_oauth_states (
  nonce uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  code_verifier text,
  created_at timestamptz not null default now()
);
alter table public.purgatory_google_calendar_oauth_states enable row level security;
revoke all on public.purgatory_google_calendar_oauth_states from public, anon, authenticated;
grant all on public.purgatory_google_calendar_oauth_states to service_role;
create index if not exists purgatory_google_calendar_oauth_expiry_idx
  on public.purgatory_google_calendar_oauth_states(expires_at);
