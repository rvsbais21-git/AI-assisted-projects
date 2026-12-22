import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import { OAuth2Client, CodeChallengeMethod } from 'npm:google-auth-library@11.4.1'

const FRONTEND_ORIGIN = Deno.env.get('FRONTEND_ORIGIN') || 'https://rvsbais21-git.github.io'
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3'
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events',
]
const te = new TextEncoder()
const td = new TextDecoder()
const cors = {
  'Access-Control-Allow-Origin': FRONTEND_ORIGIN,
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})
const required = (name: string) => {
  const value = Deno.env.get(name)
  if (!value) throw new Error('Server configuration is incomplete: ' + name)
  return value
}
const base = () => required('SUPABASE_URL').replace(/\/$/, '')
const service = () => required('SUPABASE_SERVICE_ROLE_KEY')
function b64(value: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < value.length; offset += 0x8000) {
    binary += String.fromCharCode(...value.subarray(offset, Math.min(offset + 0x8000, value.length)))
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const un64 = (value: string) => Uint8Array.from(
  atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)),
  char => char.charCodeAt(0),
)

async function database(path: string, init: RequestInit = {}) {
  const response = await fetch(base() + '/rest/v1/' + path, {
    ...init,
    headers: {
      apikey: service(),
      Authorization: 'Bearer ' + service(),
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(init.headers || {}),
    },
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const error = new Error(body?.message || 'Database operation failed (' + response.status + ')') as Error & { status?: number; code?: string }
    error.status = response.status
    error.code = body?.code
    throw error
  }
  return body
}
async function authenticatedUser(request: Request) {
  const bearer = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '')
  if (!bearer) throw new Error('Sign in to PURGATORY first.')
  const response = await fetch(base() + '/auth/v1/user', {
    headers: { apikey: required('SUPABASE_ANON_KEY'), Authorization: 'Bearer ' + bearer },
  })
  if (!response.ok) throw new Error('PURGATORY session expired. Sign in again.')
  const user = await response.json()
  if (typeof user.id !== 'string') throw new Error('PURGATORY user identity is missing.')
  return user.id as string
}

async function encryptionKey() {
  const secret = required('GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY')
  if (secret.length < 32) throw new Error('GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY must contain at least 32 characters.')
  const material = await crypto.subtle.digest('SHA-256', te.encode(secret))
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
async function encrypt(value: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(), te.encode(JSON.stringify(value)))
  return { iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) }
}
async function decrypt(iv: string, ciphertext: string) {
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(iv) }, await encryptionKey(), un64(ciphertext))
  return JSON.parse(td.decode(clear))
}
async function hmacKey() {
  const secret = required('GOOGLE_CALENDAR_STATE_SECRET')
  if (secret.length < 32) throw new Error('GOOGLE_CALENDAR_STATE_SECRET must contain at least 32 characters.')
  return crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
async function hmac(value: string) {
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(), te.encode(value))))
}
async function verifyHmac(value: string, signature: string) {
  try { return await crypto.subtle.verify('HMAC', await hmacKey(), un64(signature), te.encode(value)) } catch { return false }
}
function oauthClient() {
  return new OAuth2Client({
    clientId: required('GOOGLE_HEALTH_CLIENT_ID'),
    clientSecret: required('GOOGLE_HEALTH_CLIENT_SECRET'),
    redirectUri: required('GOOGLE_CALENDAR_REDIRECT_URI'),
  })
}
async function connectionFor(userId: string) {
  const rows = await database('purgatory_google_calendar_connections?user_id=eq.' + encodeURIComponent(userId) + '&select=*')
  return rows?.[0] || null
}
async function saveConnection(userId: string, values: Record<string, unknown>) {
  const existing = await connectionFor(userId)
  if (existing) {
    return database('purgatory_google_calendar_connections?user_id=eq.' + encodeURIComponent(userId), {
      method: 'PATCH',
      body: JSON.stringify({ ...values, updated_at: new Date().toISOString() }),
    })
  }
  return database('purgatory_google_calendar_connections', {
    method: 'POST',
    body: JSON.stringify({ user_id: userId, ...values }),
  })
}
async function newOAuthState(userId: string) {
  const payload = b64(te.encode(JSON.stringify({ sub: userId, iat: Date.now(), nonce: crypto.randomUUID() })))
  const state = payload + '.' + await hmac(payload)
  const decoded = JSON.parse(td.decode(un64(payload)))
  const codeVerifier = b64(crypto.getRandomValues(new Uint8Array(32)))
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
  await database('purgatory_google_calendar_oauth_states?expires_at=lt.' + encodeURIComponent(new Date().toISOString()), { method: 'DELETE' }).catch(() => null)
  await database('purgatory_google_calendar_oauth_states', {
    method: 'POST',
    body: JSON.stringify({ nonce: decoded.nonce, user_id: userId, code_verifier: codeVerifier, expires_at: expiresAt }),
  })
  return { state, codeVerifier }
}
async function consumeOAuthState(value: string) {
  const parts = value.split('.')
  if (parts.length !== 2 || parts[0].length > 2048) throw new Error('Invalid Google Calendar authorization state.')
  if (!(await verifyHmac(parts[0], parts[1]))) throw new Error('Google Calendar authorization state signature is invalid.')
  let payload: any
  try { payload = JSON.parse(td.decode(un64(parts[0]))) } catch { throw new Error('Google Calendar authorization state is malformed.') }
  if (typeof payload.sub !== 'string' || typeof payload.nonce !== 'string' || !Number.isFinite(payload.iat)) {
    throw new Error('Google Calendar authorization state is malformed.')
  }
  if (Date.now() - payload.iat > 10 * 60_000 || payload.iat > Date.now() + 60_000) {
    throw new Error('Google Calendar authorization expired. Start the connection again.')
  }
  const now = new Date().toISOString()
  const rows = await database(
    'purgatory_google_calendar_oauth_states?nonce=eq.' + encodeURIComponent(payload.nonce)
    + '&user_id=eq.' + encodeURIComponent(payload.sub)
    + '&used_at=is.null&expires_at=gt.' + encodeURIComponent(now),
    { method: 'PATCH', body: JSON.stringify({ used_at: now }) },
  )
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0].code_verifier !== 'string') {
    throw new Error('Google Calendar authorization state was already used, expired, or incomplete.')
  }
  return { userId: payload.sub as string, codeVerifier: rows[0].code_verifier as string }
}
function frontendUrl(result: string, message: string) {
  const configured = new URL(required('GOOGLE_HEALTH_FRONTEND_URL'))
  if (configured.protocol !== 'https:' || configured.origin !== 'https://rvsbais21-git.github.io') {
    throw new Error('GOOGLE_HEALTH_FRONTEND_URL must use the configured HTTPS GitHub Pages origin.')
  }
  configured.searchParams.set('googleCalendar', result)
  configured.hash = 'overview'
  configured.searchParams.set('calendarMessage', message.slice(0, 180))
  return configured.toString()
}
async function oauthCallback(request: Request) {
  const url = new URL(request.url)
  if (url.searchParams.has('error')) {
    return Response.redirect(frontendUrl('denied', 'Google denied Calendar access.'), 303)
  }
  try {
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    if (!code || !state) throw new Error('Google Calendar authorization response is incomplete.')
    const consumed = await consumeOAuthState(state)
    const oauth = oauthClient()
    const tokenResponse = await oauth.getToken({ code, codeVerifier: consumed.codeVerifier, redirect_uri: required('GOOGLE_CALENDAR_REDIRECT_URI') })
    const tokens = tokenResponse.tokens
    let refreshToken = tokens.refresh_token
    if (!refreshToken) {
      const prior = await connectionFor(consumed.userId)
      if (prior?.token_iv && prior?.token_ciphertext) {
        const oldTokens = await decrypt(prior.token_iv, prior.token_ciphertext)
        refreshToken = oldTokens.refresh_token
      }
    }
    if (!refreshToken) throw new Error('Google did not return a refresh token. Revoke PURGATORY in Google Account permissions and connect again.')
    const stored = {
      access_token: tokens.access_token || null,
      refresh_token: refreshToken,
      expires_at: Number(tokens.expiry_date) || Date.now() + 3600_000,
    }
    const encrypted = await encrypt(stored)
    await saveConnection(consumed.userId, {
      token_iv: encrypted.iv,
      token_ciphertext: encrypted.ciphertext,
      scopes: tokens.scope || SCOPES.join(' '),
      connected_at: new Date().toISOString(),
      last_error: null,
    })
    return Response.redirect(frontendUrl('connected', 'Google Calendar connected. You can now refresh PURGATORY without reconnecting.'), 303)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Calendar connection failed.'
    return Response.redirect(frontendUrl('error', message), 303)
  }
}
async function accessFor(userId: string) {
  const row = await connectionFor(userId)
  if (!row?.token_iv || !row?.token_ciphertext) throw new Error('Google Calendar is not connected.')
  if (row.last_error === 'invalid_grant') throw new Error('Google Calendar authorization was revoked or expired. Reconnect Google Calendar.')
  const stored = await decrypt(row.token_iv, row.token_ciphertext)
  const oauth = oauthClient()
  oauth.setCredentials({
    access_token: stored.access_token || undefined,
    refresh_token: stored.refresh_token,
    expiry_date: Number(stored.expires_at) || undefined,
  })
  try {
    await oauth.getAccessToken()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Calendar token refresh failed.'
    const code = (error as any)?.response?.data?.error
    if (code === 'invalid_grant' || message.includes('invalid_grant')) {
      await saveConnection(userId, { last_error: 'invalid_grant' })
      throw new Error('Google Calendar authorization was revoked or expired. Reconnect Google Calendar.')
    }
    throw new Error(message)
  }
  const credentials = oauth.credentials
  if (!credentials.access_token) throw new Error('Google did not issue a Calendar access token.')
  const expiry = Number(credentials.expiry_date) || Date.now() + 3600_000
  const nextStored = {
    access_token: credentials.access_token,
    refresh_token: credentials.refresh_token || stored.refresh_token,
    expires_at: expiry,
  }
  if (nextStored.access_token !== stored.access_token || nextStored.refresh_token !== stored.refresh_token || expiry !== Number(stored.expires_at)) {
    const encrypted = await encrypt(nextStored)
    await saveConnection(userId, { token_iv: encrypted.iv, token_ciphertext: encrypted.ciphertext, last_error: null })
  }
  return oauth
}
function validDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}
function safeText(value: unknown, max = 160) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}
async function fetchEvents(oauth: OAuth2Client, timeMin: string, timeMax: string) {
  const min = Date.parse(timeMin), max = Date.parse(timeMax)
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max || max - min > 370 * 86400_000) {
    throw new Error('Calendar date range is invalid.')
  }
  const events: any[] = []
  let pageToken: string | undefined
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '2500',
    })
    if (pageToken) params.set('pageToken', pageToken)
    const response = await oauth.request<any>({
      url: GOOGLE_CALENDAR_API + '/calendars/primary/events?' + params.toString(),
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    const data = response.data || {}
    events.push(...(Array.isArray(data.items) ? data.items : []))
    pageToken = data.nextPageToken
    if (!pageToken) break
  }
  return events.map(event => ({
    id: safeText(event.id, 512),
    summary: safeText(event.summary || 'Untitled event', 500),
    start: event.start?.date || event.start?.dateTime || '',
    end: event.end?.date || event.end?.dateTime || '',
  }))
}
async function syncRevisions(oauth: OAuth2Client, revisions: any[], pendingDeletes: string[]) {
  if (revisions.length > 500 || pendingDeletes.length > 500) throw new Error('Too many revision records to sync in one request.')
  let created = 0, updated = 0, deleted = 0, failed = 0
  const results: any[] = []
  for (const eventId of pendingDeletes) {
    if (typeof eventId !== 'string' || !eventId || eventId.length > 512) continue
    try {
      await oauth.request({ url: GOOGLE_CALENDAR_API + '/calendars/primary/events/' + encodeURIComponent(eventId), method: 'DELETE' })
      deleted++
    } catch (error) {
      const status = (error as any)?.response?.status
      if (status === 404 || status === 410) deleted++
      else failed++
    }
  }
  for (const item of revisions) {
    const key = safeText(item?.key, 300)
    const index = Number(item?.index)
    const subjectName = safeText(item?.subjectName, 140)
    const module = safeText(item?.module, 180)
    const dueDate = item?.dueDate
    const days = Number(item?.days)
    if (!key || !Number.isInteger(index) || index < 0 || !subjectName || !module || !validDate(dueDate) || !Number.isInteger(days) || days < 1 || days > 365) {
      failed++
      continue
    }
    const event = {
      summary: 'PURGATORY · ' + subjectName + ' · ' + module + ' · Revision ' + (index + 1) + '/4',
      description: 'Spaced revision reminder generated by PURGATORY.\nSubject: ' + subjectName + '\nModule: ' + module + '\nRevision interval: +' + days + ' days\nMark completion in PURGATORY.',
      start: { date: dueDate },
      end: { date: new Date(Date.parse(dueDate + 'T00:00:00Z') + 86400_000).toISOString().slice(0, 10) },
    }
    const existingId = safeText(item?.calendarEventId, 512)
    let response: any
    try {
      const url = GOOGLE_CALENDAR_API + '/calendars/primary/events' + (existingId ? '/' + encodeURIComponent(existingId) : '')
      try {
        response = await oauth.request({ url, method: existingId ? 'PATCH' : 'POST', data: event, headers: { 'Content-Type': 'application/json' } })
      } catch (error) {
        if (!existingId || (error as any)?.response?.status !== 404) throw error
        response = await oauth.request({ url: GOOGLE_CALENDAR_API + '/calendars/primary/events', method: 'POST', data: event, headers: { 'Content-Type': 'application/json' } })
      }
      const saved = response.data || {}
      if (typeof saved.id !== 'string') throw new Error('Google did not return a saved Calendar event ID.')
      if (existingId) updated++; else created++
      results.push({ key, index, calendarEventId: saved.id })
    } catch {
      failed++
    }
  }
  return { created, updated, deleted, failed, results }
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const url = new URL(request.url)
  if (request.method === 'GET' && (url.searchParams.has('code') || url.searchParams.has('error'))) return oauthCallback(request)
  try {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
    const userId = await authenticatedUser(request)
    const body = await request.json().catch(() => ({}))
    if (body.action === 'start') {
      const { state, codeVerifier } = await newOAuthState(userId)
      const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(codeVerifier))))
      const oauth = oauthClient()
      const authorizationUrl = oauth.generateAuthUrl({
        response_type: 'code',
        access_type: 'offline',
        include_granted_scopes: true,
        prompt: 'consent',
        scope: SCOPES,
        state,
        code_challenge: challenge,
        code_challenge_method: CodeChallengeMethod.S256,
      })
      return json({ authorizationUrl })
    }
    if (body.action === 'status') {
      try {
        await accessFor(userId)
        const row = await connectionFor(userId)
        return json({ connected: true, connectedAt: row?.connected_at || null, scopes: row?.scopes || '' })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Calendar status check failed.'
        if (message.includes('not connected')) return json({ connected: false, error: null })
        return json({ connected: false, authorizationNeedsReconnect: message.includes('revoked or expired'), error: message })
      }
    }
    if (body.action === 'events') {
      const oauth = await accessFor(userId)
      const events = await fetchEvents(oauth, String(body.timeMin || ''), String(body.timeMax || ''))
      return json({ events })
    }
    if (body.action === 'syncRevisions') {
      const oauth = await accessFor(userId)
      const revisions = Array.isArray(body.revisions) ? body.revisions : []
      const pendingDeletes = Array.isArray(body.pendingDeletes) ? body.pendingDeletes : []
      return json(await syncRevisions(oauth, revisions, pendingDeletes))
    }
    if (body.action === 'disconnect') {
      const row = await connectionFor(userId)
      if (!row) return json({ disconnected: true })
      const stored = await decrypt(row.token_iv, row.token_ciphertext)
      const oauth = oauthClient()
      oauth.setCredentials({ refresh_token: stored.refresh_token, access_token: stored.access_token || undefined })
      const token = stored.refresh_token || stored.access_token
      if (token) await oauth.revokeToken(token)
      await database('purgatory_google_calendar_connections?user_id=eq.' + encodeURIComponent(userId), { method: 'DELETE' })
      return json({ disconnected: true })
    }
    return json({ error: 'Unknown Google Calendar action.' }, 400)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected Google Calendar error.'
    return json({ error: message }, 400)
  }
})
