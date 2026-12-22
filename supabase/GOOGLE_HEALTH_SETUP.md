# PURGATORY — Google Health API

Read-only Google Health import for steps, distance, weight, daily resting heart rate, sleep and exercise sessions. Imported data is source-labelled and never grants XP or completes a training slot.

## Google account prerequisite
Sign in to the Google Health mobile app with the personal Google Account whose data you want to share. Workspace accounts cannot create a Google Health profile.

## Google Cloud
1. Create a **development** Google Cloud project and enable Google Health API.
2. Create an OAuth 2.0 Web application client using Google's Google Health setup flow. The setup flow asks for `https://www.google.com` as an authorized redirect URI; keep it.
3. In the OAuth client settings, add this **additional** authorized redirect URI for PURGATORY's server-side callback:
   `https://dfqbdopeprehdkxurqgp.supabase.co/functions/v1/google-health`
   It must match `GOOGLE_HEALTH_REDIRECT_URI` exactly, including scheme and path.
4. Set OAuth audience to **External / Testing** and add the personal Google Account linked to Google Health as a test user. Do not use an Internal / Workspace-only audience.
5. Add these read-only scopes under Data Access:
   - `https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly`
   - `https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly`
   - `https://www.googleapis.com/auth/googlehealth.sleep.readonly`

Google permits granular consent. PURGATORY syncs only categories covered by granted scopes and displays which categories were skipped. To grant missing categories later, reconnect and consent to the additional scopes.

**Testing-mode limitation:** Google refresh tokens expire after 7 days while the OAuth consent screen remains in Testing. You will need to reconnect after expiry. Google says published-mode refresh tokens generally remain valid unless revoked or unused for a prolonged period. Use a separate development Google Cloud project for testing. Review https://developers.google.com/health/setup, https://developers.google.com/health/scopes, and https://developers.google.com/health/reference/rest/v4/users.dataTypes.dataPoints/reconcile.

## Supabase
Run supabase/google-health.sql in the Supabase SQL editor. Deploy:
supabase functions deploy google-health --no-verify-jwt

Set Edge Function secrets:
- GOOGLE_HEALTH_CLIENT_ID
- GOOGLE_HEALTH_CLIENT_SECRET
- GOOGLE_HEALTH_REDIRECT_URI=https://dfqbdopeprehdkxurqgp.supabase.co/functions/v1/google-health
- GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY (at least 32 random characters; used only for OAuth tokens)
- GOOGLE_HEALTH_DATA_ENCRYPTION_KEY (at least 32 random characters; separate from the token key and used only for imported health metrics)
- GOOGLE_HEALTH_STATE_SECRET (at least 32 random characters; used only for HMAC OAuth state signing)
- GOOGLE_HEALTH_FRONTEND_URL=https://rvsbais21-git.github.io/AI-assisted-projects/
- FRONTEND_ORIGIN=https://rvsbais21-git.github.io

Supabase injects `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` into Edge Functions. Do not try to create secrets with the reserved `SUPABASE_` prefix. Never place service-role credentials or Google client secrets in the frontend or GitHub.

Generate three independent high-entropy secrets locally (for example, `openssl rand -base64 48`) and enter each directly in the Supabase Dashboard. Store a secure offline recovery copy of the two encryption keys. Losing an encryption key makes the corresponding stored ciphertext unrecoverable. Do not rotate either key by simply replacing the secret; rotation requires decrypting and re-encrypting existing rows first.

Example:
supabase secrets set GOOGLE_HEALTH_CLIENT_ID=... GOOGLE_HEALTH_CLIENT_SECRET=... GOOGLE_HEALTH_REDIRECT_URI=... GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY=... GOOGLE_HEALTH_DATA_ENCRYPTION_KEY=... GOOGLE_HEALTH_STATE_SECRET=... GOOGLE_HEALTH_FRONTEND_URL=... FRONTEND_ORIGIN=...

## Database migration

Run the complete `supabase/google-health.sql` migration. In addition to the encrypted OAuth token vault, it creates:
- `purgatory_google_health_data`: application-encrypted health metrics, inaccessible to browser roles.
- `purgatory_google_health_oauth_states`: short-lived, one-time OAuth nonce records and server-side PKCE verifiers.

The function uses a separate encryption secret for metrics and tokens. The OAuth state table is used to atomically consume a callback nonce once. The health-data table retains a minimal deletion tombstone (with no ciphertext) so an in-flight sync cannot resurrect records after deletion; a later user-triggered sync may explicitly create a new dataset. Deleting a Supabase Auth user cascades deletion of the connection, encrypted health-data and pending-state rows. This does not revoke an outstanding Google grant automatically; the user should remove PURGATORY from Google Account third-party connections if the account is being deleted.

## Privacy and policy readiness

The app includes a dedicated `privacy.html` notice and an affirmative in-app confirmation immediately before Google OAuth. Review the Google Health API Developer and User Data Policy before enabling access. The policy requires clear disclosure, user deletion controls, encryption of health data at rest and in transit, and limits use to the visible health/fitness feature. Imported health metrics are now stored in the separate encrypted server vault and are not part of browser `localStorage` or the ordinary `purgatory_state` document after legacy migration. They are returned to the authenticated browser only for display. The privacy notice explains the migration and deletion boundaries. Because health data is processed off-device, confirm the applicable Google verification and CASA assessment requirements before public use. Do not submit the integration for production verification until the storage, key-management and deletion model has been reviewed and brought into compliance.

## Behavior
- OAuth uses Google's supported Node.js OAuth2 client library, pinned in the Edge Function as `npm:google-auth-library@11.4.1`. The same library generates the authorization URL, exchanges the authorization code, refreshes credentials, makes authenticated Google Health requests and revokes grants. Do not replace these operations with hand-written token or bearer-token HTTP requests; Google's current integration guidance requires its OAuth2 client libraries.
- Connect uses OAuth authorization-code flow with PKCE (S256), HMAC-signed single-use state, and read-only scopes.
- The callback consumes the state nonce exactly once, checks the bound PURGATORY user, exchanges the code with the PKCE verifier through Google's client library, validates the Google Health identity, and stores encrypted tokens in a private table.
- Sync imports a rolling 90-day window and refreshes access tokens on demand.
- The UI fetches encrypted-vault records for display in browser memory; imported metrics are not written to `db.fitness`, localStorage or normal JSON backups after legacy migration.
- Imported activities do not enter the XP ledger. Manual programme completion remains authoritative.
- Sync is user-triggered; webhooks/background sync are not configured.
