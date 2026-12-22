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
- GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY (long random secret)
- GOOGLE_HEALTH_STATE_SECRET (different long random secret)
- GOOGLE_HEALTH_FRONTEND_URL=https://rvsbais21-git.github.io/AI-assisted-projects/
- FRONTEND_ORIGIN=https://rvsbais21-git.github.io

Supabase injects `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` into Edge Functions. Do not try to create secrets with the reserved `SUPABASE_` prefix. Never place service-role credentials or Google client secrets in the frontend or GitHub.

Example:
supabase secrets set GOOGLE_HEALTH_CLIENT_ID=... GOOGLE_HEALTH_CLIENT_SECRET=... GOOGLE_HEALTH_REDIRECT_URI=... GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY=... GOOGLE_HEALTH_STATE_SECRET=... GOOGLE_HEALTH_FRONTEND_URL=... FRONTEND_ORIGIN=...

## Privacy and policy readiness

The app includes a dedicated `privacy.html` notice and an affirmative in-app confirmation immediately before Google OAuth. Review the Google Health API Developer and User Data Policy before enabling access. The policy requires clear disclosure, user deletion controls, encryption of health data at rest and in transit, and limits use to the visible health/fitness feature. The imported health metrics are currently stored in browser `localStorage` and in the user's Supabase state when cloud sync is enabled; PURGATORY does not add separate field-level encryption for those metrics in localStorage. Device-level encryption should be enabled. Because cloud sync transfers health data off-device, Google may require a CASA security assessment before public use. Do not submit this integration for production verification until the storage/security model has been reviewed and brought into compliance.

## Behavior
- Connect uses Google OAuth authorization code flow and requests read-only scopes.
- The callback verifies a signed, short-lived state bound to the authenticated PURGATORY user, exchanges the code, checks users.getIdentity, and stores encrypted tokens in a private table.
- Sync imports a rolling 90-day window and refreshes access tokens on demand.
- The UI stores provider metrics under db.fitness.googleHealth, separate from manually entered values.
- Imported activities do not enter the XP ledger. Manual programme completion remains authoritative.
- Sync is user-triggered; webhooks/background sync are not configured.
