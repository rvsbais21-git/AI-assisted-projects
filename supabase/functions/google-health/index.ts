import 'jsr:@supabase/functions-js/edge-runtime.d.ts'

const API = 'https://health.googleapis.com/v4'
const FRONTEND_ORIGIN = Deno.env.get('FRONTEND_ORIGIN') || 'https://rvsbais21-git.github.io'
const cors = {
  'Access-Control-Allow-Origin': FRONTEND_ORIGIN,
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
const te = new TextEncoder()
const td = new TextDecoder()
function b64(value: Uint8Array) {
  // Avoid spreading multi-megabyte health payloads into a single function call.
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < value.length; offset += chunkSize) {
    binary += String.fromCharCode(...value.subarray(offset, Math.min(offset + chunkSize, value.length)))
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const un64 = (value: string) => Uint8Array.from(
  atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)),
  char => char.charCodeAt(0),
)
const base = () => required('SUPABASE_URL').replace(/\/$/, '')
const service = () => required('SUPABASE_SERVICE_ROLE_KEY')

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

async function encryptionKey(secretName = 'GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY') {
  const secret = required(secretName)
  if (secret.length < 32) throw new Error(secretName + ' must contain at least 32 characters.')
  const material = await crypto.subtle.digest('SHA-256', te.encode(secret))
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
async function encrypt(value: unknown, secretName = 'GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY') {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(secretName), te.encode(JSON.stringify(value)))
  return { iv: b64(iv), ciphertext: b64(new Uint8Array(cipher)) }
}
async function decrypt(iv: string, ciphertext: string, secretName = 'GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY') {
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(iv) }, await encryptionKey(secretName), un64(ciphertext))
  return JSON.parse(td.decode(clear))
}

async function connectionFor(userId: string) {
  const rows = await database('purgatory_google_health_connections?user_id=eq.' + encodeURIComponent(userId) + '&select=*')
  return rows?.[0] || null
}
async function saveConnection(userId: string, values: Record<string, unknown>) {
  const existing = await connectionFor(userId)
  if (existing) {
    return database('purgatory_google_health_connections?user_id=eq.' + encodeURIComponent(userId), {
      method: 'PATCH',
      body: JSON.stringify({ ...values, updated_at: new Date().toISOString() }),
    })
  }
  return database('purgatory_google_health_connections', {
    method: 'POST',
    body: JSON.stringify({ user_id: userId, ...values }),
  })
}
async function healthDataRecordFor(userId: string) {
  const rows = await database('purgatory_google_health_data?user_id=eq.' + encodeURIComponent(userId) + '&select=*')
  return rows?.[0] || null
}
async function decryptHealthDataRow(row: any) {
  if (!row || row.deleted_at || !row.data_iv || !row.data_ciphertext) return null
  return await decrypt(row.data_iv, row.data_ciphertext, 'GOOGLE_HEALTH_DATA_ENCRYPTION_KEY')
}
async function healthDataFor(userId: string) {
  return await decryptHealthDataRow(await healthDataRecordFor(userId))
}
async function storeHealthData(userId: string, value: Record<string, unknown>, expectedRevision: string | null) {
  const serialized = JSON.stringify(value)
  if (serialized.length > 2_000_000) throw new Error('Imported health data exceeds the 2 MB storage limit. Delete older imported data or sync a smaller range.')
  const encrypted = await encrypt(value, 'GOOGLE_HEALTH_DATA_ENCRYPTION_KEY')
  const range = value.range as { from?: string; to?: string } | null | undefined
  const record = value as Record<string, any>
  const body = {
    data_iv: encrypted.iv,
    data_ciphertext: encrypted.ciphertext,
    deleted_at: null,
    synced_at: record.syncedAt || new Date().toISOString(),
    date_from: range?.from || null,
    date_to: range?.to || null,
    updated_at: new Date().toISOString(),
    revision: crypto.randomUUID(),
  }
  let result: any[]
  if (expectedRevision === null) {
    try {
      result = await database('purgatory_google_health_data', {
        method: 'POST',
        body: JSON.stringify({ user_id: userId, ...body }),
      })
    } catch (error) {
      if ((error as any)?.status === 409 || (error as any)?.code === '23505') {
        const conflict = new Error('Encrypted health data changed concurrently. The update was not applied; retry the sync.') as Error & { code?: string }
        conflict.code = 'HEALTH_DATA_CONFLICT'
        throw conflict
      }
      throw error
    }
  } else {
    result = await database(
      'purgatory_google_health_data?user_id=eq.' + encodeURIComponent(userId)
      + '&revision=eq.' + encodeURIComponent(expectedRevision),
      { method: 'PATCH', body: JSON.stringify(body) },
    )
  }
  if (!Array.isArray(result) || result.length !== 1) {
    const conflict = new Error('Encrypted health data changed concurrently. The update was not applied; retry the sync.') as Error & { code?: string }
    conflict.code = 'HEALTH_DATA_CONFLICT'
    throw conflict
  }
}
async function deleteHealthData(userId: string) {
  // A persistent tombstone prevents an already-running sync from recreating deleted data.
  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await healthDataRecordFor(userId)
    const now = new Date().toISOString()
    const body = {
      data_iv: null,
      data_ciphertext: null,
      deleted_at: now,
      synced_at: null,
      date_from: null,
      date_to: null,
      updated_at: now,
      revision: crypto.randomUUID(),
    }
    let result: any[]
    if (!existing) {
      try {
        result = await database('purgatory_google_health_data', {
          method: 'POST',
          body: JSON.stringify({ user_id: userId, ...body }),
        })
      } catch (error) {
        if ((error as any)?.status === 409 || (error as any)?.code === '23505') continue
        throw error
      }
    } else {
      result = await database(
        'purgatory_google_health_data?user_id=eq.' + encodeURIComponent(userId)
        + '&revision=eq.' + encodeURIComponent(existing.revision),
        { method: 'PATCH', body: JSON.stringify(body) },
      )
    }
    if (Array.isArray(result) && result.length === 1) return
  }
  throw new Error('Could not commit the health-data deletion because another operation kept updating it. Retry deletion.')
}

async function hmacKey() {
  const secret = required('GOOGLE_HEALTH_STATE_SECRET')
  if (secret.length < 32) throw new Error('GOOGLE_HEALTH_STATE_SECRET must contain at least 32 characters.')
  return crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
async function hmac(value: string) {
  const key = await hmacKey()
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, te.encode(value))))
}
async function verifyHmac(value: string, signature: string) {
  const key = await hmacKey()
  try { return await crypto.subtle.verify('HMAC', key, un64(signature), te.encode(value)) } catch { return false }
}
async function newOAuthState(userId: string) {
  const payload = b64(te.encode(JSON.stringify({ sub: userId, iat: Date.now(), nonce: crypto.randomUUID() })))
  const state = payload + '.' + await hmac(payload)
  const decoded = JSON.parse(td.decode(un64(payload)))
  const codeVerifier = b64(crypto.getRandomValues(new Uint8Array(32)))
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
  await database('purgatory_google_health_oauth_states?expires_at=lt.' + encodeURIComponent(new Date().toISOString()), { method: 'DELETE' }).catch(() => null)
  await database('purgatory_google_health_oauth_states', {
    method: 'POST',
    body: JSON.stringify({ nonce: decoded.nonce, user_id: userId, code_verifier: codeVerifier, expires_at: expiresAt }),
  })
  return { state, codeVerifier }
}
async function consumeOAuthState(value: string) {
  const parts = value.split('.')
  if (parts.length !== 2 || parts[0].length > 2048) throw new Error('Invalid Google authorization state.')
  if (!(await verifyHmac(parts[0], parts[1]))) throw new Error('Google authorization state signature is invalid.')
  let payload: any
  try { payload = JSON.parse(td.decode(un64(parts[0]))) } catch { throw new Error('Google authorization state is malformed.') }
  if (typeof payload.sub !== 'string' || typeof payload.nonce !== 'string' || !Number.isFinite(payload.iat)) {
    throw new Error('Google authorization state is malformed.')
  }
  if (Date.now() - payload.iat > 10 * 60_000 || payload.iat > Date.now() + 60_000) {
    throw new Error('Google authorization expired. Start the connection again.')
  }
  const now = new Date().toISOString()
  const rows = await database(
    'purgatory_google_health_oauth_states?nonce=eq.' + encodeURIComponent(payload.nonce)
    + '&user_id=eq.' + encodeURIComponent(payload.sub)
    + '&used_at=is.null&expires_at=gt.' + encodeURIComponent(now),
    { method: 'PATCH', body: JSON.stringify({ used_at: now }) },
  )
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0].code_verifier !== 'string') throw new Error('Google authorization state was already used, expired, or incomplete.')
  return { userId: payload.sub as string, codeVerifier: rows[0].code_verifier as string }
}

async function tokenRequest(parameters: URLSearchParams) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: parameters,
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(body.error_description || body.error || 'Google token exchange failed.')
    ;(error as Error & { googleError?: string }).googleError = body.error
    throw error
  }
  return body
}
function isAccountNotLinked(error: any) {
  return error?.status === 'ACCOUNT_NOT_LINKED'
    || error?.details?.some?.((detail: any) => detail?.reason === 'ACCOUNT_NOT_LINKED')
}
async function googleApi(accessToken: string, path: string) {
  const response = await fetch(API + '/' + path, {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (isAccountNotLinked(body?.error)) {
      throw new Error('Your Google Account is not linked to a Google Health profile. Open the Google Health mobile app, finish account setup, and reconnect.')
    }
    if (response.status === 401) throw new Error('Google authorization expired. Reconnect Google Health.')
    const status = body?.error?.status || body?.error?.code || response.status
    throw new Error(String(status) + ': ' + (body?.error?.message || 'Google Health API request failed.'))
  }
  return body
}
async function accessFor(userId: string, forceRefresh = false) {
  const row = await connectionFor(userId)
  if (!row?.token_iv || !row?.token_ciphertext) throw new Error('Google Health is not connected.')
  if (row.last_error === 'invalid_grant') throw new Error('Google authorization was revoked or expired. Reconnect Google Health.')
  const tokens = await decrypt(row.token_iv, row.token_ciphertext)
  if (!forceRefresh && tokens.expires_at > Date.now() + 90_000) return { access: tokens.access_token, record: row }
  if (!tokens.refresh_token) throw new Error('Google authorization has no refresh token. Reconnect Google Health.')
  let refreshed: any
  try {
    refreshed = await tokenRequest(new URLSearchParams({
      client_id: required('GOOGLE_HEALTH_CLIENT_ID'),
      client_secret: required('GOOGLE_HEALTH_CLIENT_SECRET'),
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Token refresh failed.'
    const googleError = (error as Error & { googleError?: string })?.googleError
    const invalidGrant = googleError === 'invalid_grant' || message.includes('invalid_grant')
    if (invalidGrant) await saveConnection(userId, { last_error: 'invalid_grant' })
    throw new Error(invalidGrant ? 'Google authorization was revoked or expired. Reconnect Google Health.' : message)
  }
  const nextTokens = {
    ...tokens,
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token || tokens.refresh_token,
    expires_at: Date.now() + Number(refreshed.expires_in || 3600) * 1000,
  }
  const encrypted = await encrypt(nextTokens)
  const scopes = refreshed.scope || row.scopes
  await saveConnection(userId, { token_iv: encrypted.iv, token_ciphertext: encrypted.ciphertext, scopes, last_error: null })
  return { access: nextTokens.access_token, record: { ...row, scopes } }
}

const numberOrNull = (value: unknown) => {
  if (value === null || value === undefined || value === '') return null
  const result = Number(value)
  return Number.isFinite(result) ? result : null
}
const civilDate = (value: any) => value?.year
  ? String(value.year).padStart(4, '0') + '-' + String(value.month).padStart(2, '0') + '-' + String(value.day).padStart(2, '0')
  : ''
const dateFromCivil = (value: any) => civilDate(value?.date)
const durationSeconds = (value: unknown) => {
  if (typeof value !== 'string') return null
  const match = value.match(/^([0-9]+(?:\.[0-9]+)?)s$/)
  return match ? Number(match[1]) : null
}
function normalizeDataPoints(type: string, points: any[]) {
  const daily: Record<string, any> = {}
  const activities: any[] = []
  const ordered = type === 'weight'
    ? [...points].sort((left, right) => Date.parse(left.weight?.sampleTime?.physicalTime || '') - Date.parse(right.weight?.sampleTime?.physicalTime || ''))
    : points
  for (const point of ordered) {
    const unionKey: Record<string, string> = { 'daily-resting-heart-rate': 'dailyRestingHeartRate' }
    const value = point[unionKey[type] || type] || point[type] || {}
    const interval = value.interval || {}
    const sampleTime = value.sampleTime || {}
    const day = type === 'sleep'
      ? dateFromCivil(interval.civilEndTime)
      : type === 'weight'
        ? dateFromCivil(sampleTime.civilTime)
        : type === 'daily-resting-heart-rate'
          ? civilDate(value.date)
          : dateFromCivil(interval.civilStartTime) || dateFromCivil(sampleTime.civilTime)
    if (type === 'exercise') {
      const startTime = interval.startTime || null
      const endTime = interval.endTime || null
      const activeSeconds = durationSeconds(value.activeDuration)
      activities.push({
        id: point.dataPointName || point.name || 'exercise:' + String(startTime || '') + ':' + String(endTime || ''),
        date: day,
        startTime,
        endTime,
        durationMinutes: activeSeconds !== null
          ? activeSeconds / 60
          : startTime && endTime ? Math.max(0, (Date.parse(endTime) - Date.parse(startTime)) / 60_000) : null,
        exerciseType: value.exerciseType || 'unknown',
        displayName: value.displayName || null,
        distanceMeters: numberOrNull(value.metricsSummary?.distanceMillimeters) === null
          ? null : Number(value.metricsSummary.distanceMillimeters) / 1000,
        calories: numberOrNull(value.metricsSummary?.caloriesKcal),
        source: 'google-health',
      })
      continue
    }
    if (!day) continue
    daily[day] ??= {}
    let field = ''
    let metric: number | null = null
    let aggregation: 'sum' | 'last' = 'last'
    if (type === 'steps') {
      field = 'steps'
      metric = numberOrNull(value.count)
      aggregation = 'sum'
    } else if (type === 'distance') {
      field = 'distanceMeters'
      const millimeters = numberOrNull(value.millimeters)
      metric = millimeters === null ? null : millimeters / 1000
      aggregation = 'sum'
    } else if (type === 'weight') {
      field = 'weightKg'
      const grams = numberOrNull(value.weightGrams)
      metric = grams === null ? null : grams / 1000
    } else if (type === 'daily-resting-heart-rate') {
      field = 'restingHeartRate'
      metric = numberOrNull(value.beatsPerMinute)
    } else if (type === 'sleep') {
      field = 'sleepMinutes'
      metric = numberOrNull(value.summary?.minutesAsleep)
      aggregation = 'sum'
    }
    if (field && metric !== null) daily[day][field] = aggregation === 'sum'
      ? (daily[day][field] || 0) + metric
      : metric
  }
  return { daily, activities }
}
function civilToday(timeZone: string) {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
  } catch {
    throw new Error('The browser supplied an invalid timezone. Refresh and reconnect.')
  }
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return values.year + '-' + values.month + '-' + values.day
}
function addCivilDays(date: string, delta: number) {
  const [year, month, day] = date.split('-').map(Number)
  const value = new Date(Date.UTC(year, month - 1, day + delta))
  return value.toISOString().slice(0, 10)
}
async function listDataPoints(access: string, type: string, filter: string, pageSize: number, reconcile = false) {
  const records: any[] = []
  let pageToken = ''
  for (let page = 0; page < 100; page++) {
    const parameters = new URLSearchParams({ filter, pageSize: String(pageSize) })
    if (pageToken) parameters.set('pageToken', pageToken)
    const resource = 'users/me/dataTypes/' + type + '/dataPoints' + (reconcile ? ':reconcile' : '')
    const response = await googleApi(access, resource + '?' + parameters)
    records.push(...(response.dataPoints || []))
    pageToken = response.nextPageToken || ''
    if (!pageToken) return records
  }
  throw new Error('Google returned more than 100 pages for ' + type + '. No partial import was saved; narrow the sync range and retry.')
}
function validCivilDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}
function boundedNumber(value: unknown, minimum: number, maximum: number) {
  const number = numberOrNull(value)
  return number !== null && number >= minimum && number <= maximum ? number : null
}
function sanitizeLegacyHealthData(input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Legacy Google Health data is malformed.')
  if (!input.daily || typeof input.daily !== 'object' || Array.isArray(input.daily)) throw new Error('Legacy daily metrics are malformed.')
  if (Object.keys(input.daily).length > 4000 || !Array.isArray(input.activities) || input.activities.length > 5000) {
    throw new Error('Legacy Google Health data exceeds the migration limits.')
  }
  const daily: Record<string, any> = {}
  for (const [date, source] of Object.entries(input.daily)) {
    if (!validCivilDate(date) || !source || typeof source !== 'object' || Array.isArray(source)) continue
    const value: Record<string, number> = {}
    const fields: Record<string, [number, number]> = {
      steps: [0, 2_000_000],
      distanceMeters: [0, 1_000_000],
      weightKg: [0.1, 1000],
      restingHeartRate: [20, 250],
      sleepMinutes: [0, 1440],
    }
    for (const [field, [min, max]] of Object.entries(fields)) {
      const metric = boundedNumber((source as any)[field], min, max)
      if (metric !== null) value[field] = metric
    }
    if (Object.keys(value).length) daily[date] = value
  }
  const activities = input.activities.flatMap((source: any) => {
    if (!source || typeof source !== 'object' || Array.isArray(source) || !validCivilDate(source.date)) return []
    const durationMinutes = boundedNumber(source.durationMinutes, 0, 1440)
    const distanceMeters = boundedNumber(source.distanceMeters, 0, 1_000_000)
    const calories = boundedNumber(source.calories, 0, 100_000)
    const text = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : ''
    return [{
      id: text(source.id, 500) || crypto.randomUUID(),
      date: source.date,
      startTime: text(source.startTime, 80) || null,
      endTime: text(source.endTime, 80) || null,
      durationMinutes,
      exerciseType: text(source.exerciseType, 100) || 'unknown',
      displayName: text(source.displayName, 200) || null,
      distanceMeters,
      calories,
      source: 'google-health',
    }]
  })
  const syncedAt = typeof input.syncedAt === 'string' && Number.isFinite(Date.parse(input.syncedAt)) ? input.syncedAt : null
  const range = input.range && validCivilDate(input.range.from) && validCivilDate(input.range.to)
    ? { from: input.range.from, to: input.range.to }
    : null
  return { daily, activities, syncedAt, range, migratedFromLocalStorageAt: new Date().toISOString() }
}
function mergeLegacyHealthData(existing: any, legacy: any) {
  const daily: Record<string, any> = {}
  const days = new Set([...Object.keys(legacy?.daily || {}), ...Object.keys(existing?.daily || {})])
  for (const day of days) daily[day] = { ...(legacy?.daily?.[day] || {}), ...(existing?.daily?.[day] || {}) }
  const byId = new Map<string, any>()
  for (const item of [...(legacy?.activities || []), ...(existing?.activities || [])]) {
    const id = String(item.id || JSON.stringify(item))
    if (!byId.has(id)) byId.set(id, item)
    else byId.set(id, { ...byId.get(id), ...item })
  }
  const activities = [...byId.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  if (activities.length > 5000) throw new Error('Imported exercise history exceeds 5,000 sessions. Export an encrypted copy before reducing old records.')
  const existingTime = Date.parse(existing?.syncedAt || '') || 0
  const legacyTime = Date.parse(legacy?.syncedAt || '') || 0
  return {
    daily,
    activities,
    syncedAt: new Date(Math.max(Date.now(), existingTime, legacyTime)).toISOString(),
    range: existing?.range || legacy?.range || null,
    migratedFromLocalStorageAt: new Date().toISOString(),
  }
}
function mergeSyncWindow(existing: any, fresh: any, start: string, end: string, activeTypes: string[]) {
  const daily: Record<string, any> = { ...(existing?.daily || {}) }
  const fields: Record<string, string[]> = {
    steps: ['steps'],
    distance: ['distanceMeters'],
    weight: ['weightKg'],
    'daily-resting-heart-rate': ['restingHeartRate'],
    sleep: ['sleepMinutes'],
  }
  for (const date of Object.keys(daily)) {
    if (date < start || date > end) continue
    for (const type of activeTypes) for (const field of fields[type] || []) delete daily[date][field]
    if (!Object.keys(daily[date]).length) delete daily[date]
  }
  for (const [date, values] of Object.entries(fresh.daily || {})) daily[date] = { ...(daily[date] || {}), ...(values as any) }
  let activities: any[] = Array.isArray(existing?.activities) ? existing.activities.slice() : []
  if (activeTypes.includes('exercise')) activities = activities.filter(item => !(item.date >= start && item.date <= end))
  const byId = new Map<string, any>()
  for (const item of [...activities, ...(fresh.activities || [])]) {
    const id = String(item.id || JSON.stringify(item))
    byId.set(id, item)
  }
  activities = [...byId.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  if (activities.length > 5000) throw new Error('This account has more than 5,000 exercise sessions in the retained history. Delete older imported data before syncing again.')
  return { daily, activities, syncedAt: new Date().toISOString(), range: { from: start, to: end } }
}
async function syncHealthData(userId: string, timeZone: string) {
  const startedAt = Date.now()
  const { access, record } = await accessFor(userId)
  const initialRow = await healthDataRecordFor(userId)
  const end = civilToday(timeZone)
  const start = addCivilDays(end, -89)
  const endExclusive = addCivilDays(end, 1)
  const activityScope = 'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly'
  const metricsScope = 'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly'
  const sleepScope = 'https://www.googleapis.com/auth/googlehealth.sleep.readonly'
  const specs: Array<[string, string, number, string, boolean]> = [
    ['steps', 'steps.interval.civil_start_time >= "' + start + '" AND steps.interval.civil_start_time < "' + endExclusive + '"', 1000, activityScope, true],
    ['distance', 'distance.interval.civil_start_time >= "' + start + '" AND distance.interval.civil_start_time < "' + endExclusive + '"', 1000, activityScope, true],
    ['weight', 'weight.sample_time.civil_time >= "' + start + '" AND weight.sample_time.civil_time < "' + endExclusive + '"', 1000, metricsScope, false],
    ['daily-resting-heart-rate', 'daily_resting_heart_rate.date >= "' + start + '" AND daily_resting_heart_rate.date < "' + endExclusive + '"', 1000, metricsScope, false],
    ['sleep', 'sleep.interval.civil_end_time >= "' + start + '" AND sleep.interval.civil_end_time < "' + endExclusive + '"', 25, sleepScope, true],
    ['exercise', 'exercise.interval.civil_start_time >= "' + start + '" AND exercise.interval.civil_start_time < "' + endExclusive + '"', 25, activityScope, true],
  ]
  const granted = new Set(String(record?.scopes || '').split(/\s+/).filter(Boolean))
  const active = specs.filter(spec => granted.has(spec[3]))
  const unavailableTypes = specs.filter(spec => !granted.has(spec[3])).map(spec => spec[0])
  if (!active.length) throw new Error('No read-only Google Health data permissions were granted. Reconnect and allow at least one category. Existing imported data was not deleted.')
  const responses = await Promise.all(active.map(spec => listDataPoints(access, spec[0], spec[1], spec[2], spec[4])))
  const fresh = { daily: {} as Record<string, any>, activities: [] as any[] }
  active.forEach((spec, index) => {
    const normalized = normalizeDataPoints(spec[0], responses[index])
    for (const [date, values] of Object.entries(normalized.daily)) {
      fresh.daily[date] ??= {}
      for (const [field, value] of Object.entries(values)) {
        if (field === 'steps' || field === 'distanceMeters' || field === 'sleepMinutes') {
          fresh.daily[date][field] = (fresh.daily[date][field] || 0) + Number(value)
        } else {
          fresh.daily[date][field] = value
        }
      }
    }
    fresh.activities.push(...normalized.activities)
  })
  let result: any = null
  let saved = false
  for (let attempt = 0; attempt < 6; attempt++) {
    const latestRow = attempt === 0 ? initialRow : await healthDataRecordFor(userId)
    if (latestRow?.deleted_at && Date.parse(latestRow.deleted_at) >= startedAt) {
      throw new Error('Imported health data was deleted while this sync was running. The deletion was preserved; start a new sync only if you want to import the data again.')
    }
    const latest = await decryptHealthDataRow(latestRow)
    const latestSyncAt = Date.parse(latest?.syncedAt || '') || 0
    if (latestSyncAt > startedAt) {
      throw new Error('A newer Google Health sync completed first. Its data was preserved; refresh the Fitness view.')
    }
    result = mergeSyncWindow(latest, fresh, start, end, active.map(spec => spec[0]))
    try {
      await storeHealthData(userId, result, latestRow?.revision || null)
      saved = true
      break
    } catch (error) {
      if ((error as any)?.code !== 'HEALTH_DATA_CONFLICT') throw error
    }
  }
  if (!saved) throw new Error('Google Health data changed repeatedly while syncing. No partial results were saved; retry.')
  const syncedAt = String(result.syncedAt)
  await saveConnection(userId, { last_sync_at: syncedAt, last_sync_from: start, last_sync_to: end, last_error: null })
  return { ...result, syncedAt, from: start, to: end, availableTypes: active.map(spec => spec[0]), unavailableTypes, storage: 'encrypted-server-vault' }
}

function safeFrontendUrl() {
  const configured = required('GOOGLE_HEALTH_FRONTEND_URL')
  const url = new URL(configured)
  const allowed = new Set(['https://rvsbais21-git.github.io'])
  if (url.protocol !== 'https:' || !allowed.has(url.origin)) throw new Error('GOOGLE_HEALTH_FRONTEND_URL must use the configured HTTPS GitHub Pages origin.')
  return url.toString()
}
async function oauthCallback(request: Request) {
  const url = new URL(request.url)
  const frontend = safeFrontendUrl()
  if (url.searchParams.has('error')) {
    const state = url.searchParams.get('state')
    if (state) await consumeOAuthState(state).catch(() => null)
    return Response.redirect(frontend + '?googleHealth=denied#fitness', 303)
  }
  try {
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    if (!code || !state) throw new Error('Google authorization response is incomplete.')
    const consumed = await consumeOAuthState(state)
    const userId = consumed.userId
    const tokens = await tokenRequest(new URLSearchParams({
      code,
      client_id: required('GOOGLE_HEALTH_CLIENT_ID'),
      client_secret: required('GOOGLE_HEALTH_CLIENT_SECRET'),
      redirect_uri: required('GOOGLE_HEALTH_REDIRECT_URI'),
      grant_type: 'authorization_code',
      code_verifier: consumed.codeVerifier,
    }))
    if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Revoke the previous grant in Google Account permissions and reconnect.')
    const identity = await googleApi(tokens.access_token, 'users/me/identity')
    if (!identity.healthUserId) throw new Error('Google did not return a linked Google Health user identity.')
    const encrypted = await encrypt({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + Number(tokens.expires_in || 3600) * 1000,
    })
    await saveConnection(userId, {
      token_iv: encrypted.iv,
      token_ciphertext: encrypted.ciphertext,
      google_user_id: identity.legacyUserId || null,
      health_user_id: identity.healthUserId,
      scopes: tokens.scope || [
        'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
        'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
        'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
      ].join(' '),
      connected_at: new Date().toISOString(),
      last_error: null,
    })
    return Response.redirect(frontend + '?googleHealth=connected#fitness', 303)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google connection failed.'
    const code = message.includes('not linked') ? 'account_not_linked' : /scope|permission|ACCESS_TOKEN_SCOPE_INSUFFICIENT|PERMISSION_DENIED/i.test(message) ? 'permission_missing' : 'connection_failed'
    return Response.redirect(frontend + '?googleHealth=' + code + '#fitness', 303)
  }
}

async function disconnectGoogle(userId: string) {
  const row = await connectionFor(userId)
  if (!row) return { disconnected: true, alreadyDisconnected: true, retainedImportedData: true }
  if (row.token_iv && row.token_ciphertext) {
    let tokens: any
    try { tokens = await decrypt(row.token_iv, row.token_ciphertext) } catch {
      throw new Error('Stored Google credentials could not be decrypted. They were retained; resolve the encryption-key configuration before retrying disconnect.')
    }
    const revokeToken = tokens.refresh_token || tokens.access_token
    if (revokeToken) {
      const response = await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(revokeToken), { method: 'POST' })
      if (!response.ok) throw new Error('Google did not confirm token revocation (HTTP ' + response.status + '). Credentials were retained so revocation can be retried.')
    }
  }
  await database('purgatory_google_health_connections?user_id=eq.' + encodeURIComponent(userId), { method: 'DELETE' })
  return { disconnected: true, retainedImportedData: true }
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
      const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      auth.searchParams.set('client_id', required('GOOGLE_HEALTH_CLIENT_ID'))
      auth.searchParams.set('redirect_uri', required('GOOGLE_HEALTH_REDIRECT_URI'))
      auth.searchParams.set('response_type', 'code')
      auth.searchParams.set('access_type', 'offline')
      auth.searchParams.set('include_granted_scopes', 'true')
      auth.searchParams.set('scope', [
        'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
        'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
        'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
      ].join(' '))
      auth.searchParams.set('state', state)
      auth.searchParams.set('code_challenge', challenge)
      auth.searchParams.set('code_challenge_method', 'S256')
      auth.searchParams.set('prompt', 'consent')
      return json({ authorizationUrl: auth.toString() })
    }
    if (body.action === 'status') {
      let row = await connectionFor(userId)
      if (row?.token_ciphertext && row.last_error !== 'invalid_grant') {
        try {
          // Check the refresh grant rather than trusting an unexpired access token.
          await accessFor(userId, true)
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Google authorization could not be verified.'
          if (message.toLowerCase().includes('revoked') || message.toLowerCase().includes('expired') || message.toLowerCase().includes('no refresh token')) {
            await saveConnection(userId, { last_error: 'invalid_grant' })
          } else {
            throw error
          }
        }
        row = await connectionFor(userId)
      }
      return json({
        connected: Boolean(row?.token_ciphertext && row.last_error !== 'invalid_grant'),
        connectedAt: row?.connected_at || null,
        lastSyncAt: row?.last_sync_at || null,
        lastSyncFrom: row?.last_sync_from || null,
        lastSyncTo: row?.last_sync_to || null,
        scopes: row?.scopes || '',
        authorizationNeedsReconnect: row?.last_error === 'invalid_grant',
      })
    }
    if (body.action === 'data') {
      const data = await healthDataFor(userId)
      return json(data || { daily: {}, activities: [], syncedAt: null, range: null })
    }
    if (body.action === 'storeLocalData') {
      if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return json({ error: 'Legacy Google Health data is malformed.' }, 400)
      const data = sanitizeLegacyHealthData(body.data)
      const previousRow = await healthDataRecordFor(userId)
      if (previousRow?.deleted_at) {
        return json({ migrated: false, deletedPreviously: true, error: 'These legacy browser records were not restored because imported health data was previously deleted from PURGATORY. Delete the old local copy instead of re-importing it.' }, 409)
      }
      const previous = await decryptHealthDataRow(previousRow)
      const merged = mergeLegacyHealthData(previous, data)
      await storeHealthData(userId, merged, previousRow?.revision || null)
      return json({ migrated: true, dailyRecords: Object.keys(data.daily).length, activities: data.activities.length })
    }
    if (body.action === 'sync') {
      const timeZone = typeof body.timeZone === 'string' ? body.timeZone.slice(0, 100) : 'UTC'
      return json(await syncHealthData(userId, timeZone))
    }
    if (body.action === 'deleteData') {
      await deleteHealthData(userId)
      return json({ deleted: true })
    }
    if (body.action === 'disconnect') return json(await disconnectGoogle(userId))
    return json({ error: 'Unknown action.' }, 400)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected Google Health error.'
    return json({ error: message }, 400)
  }
})
