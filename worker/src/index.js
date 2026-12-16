// Stockroom licence worker.
//
// Gumroad mints a unique license key per sale and emails it to the buyer,
// so serials are unguessable and never shared between buyers. This worker
// is the enforcement point: it verifies a serial against Gumroad, then
// binds it to exactly one machine ID in Workers KV. A serial activated on
// one computer is rejected on every other computer until deactivated.
//
// Endpoints (POST, JSON { serial, machineId }):
//   /activate    verify + bind to this machine (409 if bound elsewhere)
//   /validate    verify + confirm still bound to this machine
//   /deactivate  release the binding (requires serial + machineId match)
//
// Secrets/vars: TEST_SERIAL (secret), GUMROAD_PRODUCT_ID (var).
// KV binding: LICENSES. Only SHA-256 hashes of serials are stored.

const GUMROAD_VERIFY_URL = 'https://api.gumroad.com/v2/licenses/verify'
const RATE_LIMIT_PER_MINUTE = 30
const rateBuckets = new Map()

export function normalizeSerial(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

export function isPlausibleSerial(serial) {
  return /^[A-Z0-9][A-Z0-9-]{6,126}[A-Z0-9]$/.test(serial)
}

export function isPlausibleMachineId(machineId) {
  return typeof machineId === 'string' && /^[0-9a-f]{64}$/.test(machineId)
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Constant-time comparison via digests, so length/content don't leak. */
export async function constantTimeEquals(a, b) {
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)])
  let diff = 0
  for (let i = 0; i < hashA.length; i += 1) diff |= hashA.charCodeAt(i) ^ hashB.charCodeAt(i)
  return diff === 0
}

/**
 * Decide what an existing KV binding means for a request.
 * Returns 'bind' (no binding yet), 'ok' (bound to this machine) or
 * 'bound-elsewhere'.
 */
export function bindingDecision(existing, machineId) {
  if (!existing) return 'bind'
  return existing.machineId === machineId ? 'ok' : 'bound-elsewhere'
}

/**
 * Interpret a Gumroad verify response. Gumroad returns success:true even
 * for refunded/chargebacked purchases, so the purchase flags decide.
 */
export function gumroadVerdict(httpStatus, body, now = Date.now()) {
  if (httpStatus === 404 || !body || body.success !== true) return 'invalid'
  const purchase = body.purchase ?? {}
  if (purchase.refunded === true || purchase.chargebacked === true) return 'invalid'
  if (purchase.disputed === true && purchase.dispute_won !== true) return 'invalid'
  for (const field of ['subscription_ended_at', 'subscription_cancelled_at', 'subscription_failed_at']) {
    const value = purchase[field]
    if (value && Date.parse(value) <= now) return 'invalid'
  }
  return 'valid'
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

const invalidSerial = () => json(403, { ok: false, code: 'invalid', message: 'That serial could not be verified. Check it against your Gumroad purchase email and try again.' })
const boundElsewhere = () => json(409, { ok: false, code: 'bound', message: 'This serial is already linked to another computer. Deactivate it there first, or buy another serial for this computer.' })

function rateLimited(request) {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const minute = Math.floor(Date.now() / 60_000)
  const key = `${ip}:${minute}`
  const count = (rateBuckets.get(key) ?? 0) + 1
  rateBuckets.set(key, count)
  if (rateBuckets.size > 10_000) rateBuckets.clear()
  return count > RATE_LIMIT_PER_MINUTE
}

async function verifyWithGumroad(env, serial, fetchFn) {
  const response = await fetchFn(GUMROAD_VERIFY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      product_id: env.GUMROAD_PRODUCT_ID,
      license_key: serial,
      // Routine checks must not burn Gumroad's uses count.
      increment_uses_count: 'false',
    }).toString(),
  })
  let body = null
  try { body = await response.json() } catch { body = null }
  if (response.status >= 500) return 'unavailable'
  return gumroadVerdict(response.status, body)
}

export async function handleRequest(request, env, fetchFn = fetch) {
  const url = new URL(request.url)
  if (request.method !== 'POST' || !['/activate', '/validate', '/deactivate'].includes(url.pathname)) {
    return json(404, { ok: false, code: 'not-found', message: 'Not found.' })
  }
  if (rateLimited(request)) {
    return json(429, { ok: false, code: 'rate-limited', message: 'Too many attempts. Wait a minute and try again.' })
  }
  let input
  try { input = await request.json() } catch { return json(400, { ok: false, code: 'bad-request', message: 'Invalid request.' }) }
  const serial = normalizeSerial(input?.serial)
  const machineId = input?.machineId
  if (!isPlausibleSerial(serial) || !isPlausibleMachineId(machineId)) {
    return json(400, { ok: false, code: 'bad-request', message: 'Invalid request.' })
  }

  // Bobby's debug serial: unlimited machines/uses, never bound in KV.
  if (env.TEST_SERIAL && await constantTimeEquals(serial, normalizeSerial(env.TEST_SERIAL))) {
    return json(200, { ok: true })
  }

  const key = `licence:${await sha256Hex(serial)}`
  const existingRaw = await env.LICENSES.get(key)
  const existing = existingRaw ? JSON.parse(existingRaw) : null
  const decision = bindingDecision(existing, machineId)

  if (url.pathname === '/deactivate') {
    if (decision === 'bound-elsewhere') return invalidSerial()
    if (existing) await env.LICENSES.delete(key)
    return json(200, { ok: true })
  }

  const verdict = await verifyWithGumroad(env, serial, fetchFn)
  if (verdict === 'unavailable') {
    return json(502, { ok: false, code: 'unavailable', message: 'The licence server could not verify your serial right now. Try again shortly.' })
  }
  if (verdict !== 'valid') return invalidSerial()

  if (url.pathname === '/validate') {
    if (decision === 'bound-elsewhere') return boundElsewhere()
    if (decision === 'bind') return invalidSerial()
    await env.LICENSES.put(key, JSON.stringify({ ...existing, lastSeenAt: new Date().toISOString() }))
    return json(200, { ok: true })
  }

  // /activate
  if (decision === 'bound-elsewhere') return boundElsewhere()
  const nowIso = new Date().toISOString()
  await env.LICENSES.put(key, JSON.stringify({
    machineId,
    activatedAt: existing?.activatedAt ?? nowIso,
    lastSeenAt: nowIso,
  }))
  return json(200, { ok: true })
}

export default {
  fetch(request, env) {
    return handleRequest(request, env)
  },
}
