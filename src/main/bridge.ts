import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { timingSafeEqual } from 'node:crypto'

/**
 * Local bridge for the Stockroom Chrome extension.
 *
 * The app listens on 127.0.0.1 only, only while enabled in Settings
 * (default off), and every request must carry the per-install token in the
 * `x-stockroom-token` header. There is no external server: the extension
 * talks straight to this loopback endpoint.
 *
 * Save payload (JSON): { imageUrl?, imageBase64?, pageUrl, title }
 * - imageBase64: bytes the extension fetched itself (preferred: it carries
 *   the page's session/cookies and needs no server-side fetch).
 * - imageUrl: the app downloads it, with SSRF guards (http/https only,
 *   private/loopback/link-local destinations refused, redirects re-checked,
 *   size and time caps).
 * Either way the bytes must sniff as JPEG/PNG/WebP/GIF before import.
 */

export const BRIDGE_PORT = 47821
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_BODY_BYTES = 36 * 1024 * 1024 // base64 headroom over MAX_IMAGE_BYTES

export type BridgeSaveRequest = {
  imageBytes: Buffer
  extension: '.jpg' | '.png' | '.webp' | '.gif'
  pageUrl: string
  title: string
}

export type BridgeOptions = {
  /** Current token; read per request so regeneration takes effect live. */
  getToken: () => string
  /** Whether the bridge is enabled in Settings; read per request. */
  isEnabled: () => boolean
  /** Import validated bytes; resolves with a user-facing message. */
  onSave: (request: BridgeSaveRequest) => Promise<{ message: string }>
  /** Injectable for tests. */
  fetchImpl?: typeof fetch
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>
}

export function sniffImageExtension(bytes: Uint8Array): BridgeSaveRequest['extension'] | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png'
  if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 4)) === 'GIF8') return '.gif'
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return '.webp'
  return null
}

/** True for loopback/private/link-local/reserved IPs (SSRF guard). */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127)
      || a >= 224
  }
  if (version === 6) {
    const lower = address.toLowerCase()
    return lower === '::1' || lower === '::'
      || lower.startsWith('fe8') || lower.startsWith('fe9')
      || lower.startsWith('fea') || lower.startsWith('feb')
      || lower.startsWith('fc') || lower.startsWith('fd')
      || lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:10.')
      || lower.startsWith('::ffff:192.168.')
  }
  return true // unparseable: refuse
}

async function assertPublicUrl(
  url: URL,
  lookupImpl: NonNullable<BridgeOptions['lookupImpl']>,
): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http/https image URLs can be saved')
  const hostname = url.hostname.toLowerCase()
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('That image URL points at a local address and was refused')
  }
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new Error('That image URL points at a private address and was refused')
    return
  }
  const addresses = await lookupImpl(hostname)
  if (!addresses.length || addresses.some(entry => isPrivateAddress(entry.address))) {
    throw new Error('That image URL resolves to a private address and was refused')
  }
}

async function downloadImage(
  rawUrl: string,
  fetchImpl: typeof fetch,
  lookupImpl: NonNullable<BridgeOptions['lookupImpl']>,
): Promise<Buffer> {
  let url = new URL(rawUrl)
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicUrl(url, lookupImpl)
    const response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
      headers: { accept: 'image/jpeg,image/png,image/webp,image/gif' },
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location || hop === 3) throw new Error('Image download redirected too many times')
      url = new URL(location, url)
      continue
    }
    if (!response.ok) throw new Error(`Image download failed (HTTP ${response.status})`)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > MAX_IMAGE_BYTES) throw new Error('Image is larger than 25 MB')
    if (!response.body) throw new Error('Image download returned no data')
    const chunks: Uint8Array[] = []
    let total = 0
    const reader = response.body.getReader()
    try {
      while (true) {
        const next = await reader.read()
        if (next.done) break
        total += next.value.byteLength
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel()
          throw new Error('Image is larger than 25 MB')
        }
        chunks.push(next.value)
      }
    } finally { reader.releaseLock() }
    return Buffer.concat(chunks)
  }
  throw new Error('Image download redirected too many times')
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-stockroom-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  response.end(payload)
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error('Request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export function createBridgeServer(options: BridgeOptions): Server {
  const fetchImpl = options.fetchImpl ?? fetch
  const lookupImpl = options.lookupImpl ?? (async (hostname: string) => lookup(hostname, { all: true }))
  return createServer((request, response) => {
    void (async () => {
      try {
        if (request.method === 'OPTIONS') { sendJson(response, 204, {}); return }
        if (!options.isEnabled()) { sendJson(response, 403, { error: 'The Stockroom bridge is disabled in Settings' }); return }
        const token = request.headers['x-stockroom-token']
        if (!tokenMatches(typeof token === 'string' ? token : undefined, options.getToken())) {
          sendJson(response, 401, { error: 'Invalid Stockroom bridge token' })
          return
        }
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        if (request.method === 'GET' && url.pathname === '/health') {
          sendJson(response, 200, { ok: true, app: 'stockroom' })
          return
        }
        if (request.method !== 'POST' || url.pathname !== '/save') {
          sendJson(response, 404, { error: 'Not found' })
          return
        }
        const contentType = request.headers['content-type'] ?? ''
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, { error: 'Expected application/json' })
          return
        }
        let payload: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse((await readBody(request)).toString('utf8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('bad')
          payload = parsed as Record<string, unknown>
        } catch (error) {
          const message = error instanceof Error && error.message.includes('too large') ? error.message : 'Request body must be valid JSON'
          sendJson(response, 400, { error: message })
          return
        }
        const pageUrl = typeof payload.pageUrl === 'string' ? payload.pageUrl.slice(0, 2048) : ''
        const title = typeof payload.title === 'string' ? payload.title.slice(0, 500) : ''
        if (pageUrl && !/^https?:\/\//i.test(pageUrl)) {
          sendJson(response, 400, { error: 'pageUrl must use http/https' })
          return
        }
        let bytes: Buffer
        if (typeof payload.imageBase64 === 'string' && payload.imageBase64) {
          bytes = Buffer.from(payload.imageBase64, 'base64')
          if (bytes.length > MAX_IMAGE_BYTES) { sendJson(response, 413, { error: 'Image is larger than 25 MB' }); return }
        } else if (typeof payload.imageUrl === 'string' && payload.imageUrl) {
          bytes = await downloadImage(payload.imageUrl.slice(0, 4096), fetchImpl, lookupImpl)
        } else {
          sendJson(response, 400, { error: 'Provide imageBase64 or imageUrl' })
          return
        }
        const extension = sniffImageExtension(bytes)
        if (!extension) {
          sendJson(response, 415, { error: 'That file is not a JPEG, PNG, WebP or GIF image' })
          return
        }
        const { message } = await options.onSave({ imageBytes: bytes, extension, pageUrl, title })
        sendJson(response, 200, { ok: true, message })
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 240) : 'Save failed' })
      }
    })()
  })
}

/** Start listening on loopback only; resolves with the bound port. */
export function startBridge(options: BridgeOptions, port: number = BRIDGE_PORT): Promise<{ server: Server; port: number }> {
  const server = createBridgeServer(options)
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      resolvePromise({ server, port: typeof address === 'object' && address ? address.port : port })
    })
  })
}
