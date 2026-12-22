# PURGATORY — Persistent Google Calendar connection

The Overview calendar and Academic spaced-revision reminders use a separate server-side Google Calendar OAuth connection. Google Health remains a separate integration.

## Google Cloud

Use the existing **PURGATORY Web Client** OAuth Web application client. Do not create another client.

1. Confirm Google Calendar API is enabled in the same Google Cloud project.
2. Keep the existing authorized JavaScript origin:
   `https://rvsbais21-git.github.io`
3. Add this additional authorized redirect URI:
   `https://dfqbdopeprehdkxurqgp.supabase.co/functions/v1/google-calendar`
4. Under Google Auth Platform → Data Access, include:
   - `https://www.googleapis.com/auth/calendar.readonly`
   - `https://www.googleapis.com/auth/calendar.events`
5. Keep the user's personal Google Account in the External / Testing test-user list.

The Health callback URI remains configured separately:
`https://dfqbdopeprehdkxurqgp.supabase.co/functions/v1/google-health`

## Supabase secrets

The new function reuses the existing server-side Google OAuth credentials and frontend URL:
- `GOOGLE_HEALTH_CLIENT_ID`
- `GOOGLE_HEALTH_CLIENT_SECRET`
- `GOOGLE_HEALTH_FRONTEND_URL`
- `FRONTEND_ORIGIN`

Add three Calendar-specific secrets:

- `GOOGLE_CALENDAR_REDIRECT_URI=https://dfqbdopeprehdkxurqgp.supabase.co/functions/v1/google-calendar`
- `GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY` — generate a fresh random value with `openssl rand -base64 48`.
- `GOOGLE_CALENDAR_STATE_SECRET` — generate a second, independent random value with the same command.

Do not reuse the Health encryption key or state secret. Keep the Calendar encryption key offline; losing it makes stored Calendar refresh tokens unrecoverable. Never put secrets in GitHub, frontend code, or chat.

## Database and Edge Function

Apply `supabase/migrations/20261222220000_google_calendar_token_vault.sql`.

Deploy the `google-calendar` Edge Function with JWT gateway verification disabled because the function itself validates the signed-in Supabase user for every POST action. The OAuth callback is public but protected by HMAC-signed, one-time state and PKCE.

## Behavior

- The browser requests a signed-in connection start from the Edge Function.
- Google returns an authorization code to the Supabase callback.
- The function exchanges the code using the pinned Google OAuth2 client library, then encrypts the refresh token with AES-GCM in the private Supabase vault.
- On page load, PURGATORY checks the server-side connection status and fetches events through the Edge Function.
- Access tokens are refreshed by the server using the stored refresh token. Google tokens are never stored in browser localStorage.
- The disconnect control revokes the Google grant and deletes the encrypted token record. Existing events in Google Calendar are not deleted.
- Google OAuth apps left in Testing can have refresh tokens expire after 7 days; that is a Google testing-mode limitation, not a page-refresh limitation. Reconnect after expiry or move through Google's production verification process before broader use.

## Connect

Sign in to PURGATORY Cloud Synchronisation, then select **Overview → Calendar → CONNECT GOOGLE CALENDAR**. The server-side token vault keeps the connection available after page refreshes and browser restarts.
