import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { validateAiEndpoint } from './settings-security'

export type AiConfig = { endpoint: string; model: string; secret: string; enabled: boolean }
type AiFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export async function describeImage(
  config: AiConfig,
  imagePath: string,
  consent: boolean,
  request: AiFetch = fetch,
): Promise<string> {
  return requestImageText(config, imagePath, consent,
    'Describe this image concisely for an asset catalogue.', 400, request)
}

/**
 * Suggest catalogue tags for one image. Same consent/config gates as
 * describeImage: AI off by default, explicit per-image consent required,
 * the image goes only to the user's own configured provider.
 */
export async function suggestTags(
  config: AiConfig,
  imagePath: string,
  consent: boolean,
  request: AiFetch = fetch,
): Promise<string[]> {
  const text = await requestImageText(config, imagePath, consent,
    'Suggest 5 to 10 short catalogue tags for this image (subjects, colours, mood, setting, style). Reply with ONLY a JSON array of strings, e.g. ["red car", "sunset"]. No other text.',
    300, request)
  return parseTagSuggestions(text)
}

/** Parse a provider reply into clean, de-duplicated tags (max 12). */
export function parseTagSuggestions(text: string): string[] {
  let candidates: string[] = []
  const jsonMatch = /\[[\s\S]*\]/.exec(text)
  if (jsonMatch) {
    try {
      const parsed: unknown = JSON.parse(jsonMatch[0])
      if (Array.isArray(parsed)) candidates = parsed.filter((v): v is string => typeof v === 'string')
    } catch { /* fall through to text parsing */ }
  }
  if (!candidates.length) {
    candidates = text.split(/[\n,;]+/).map(part => part.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/^["']|["']$/g, ''))
  }
  const seen = new Set<string>()
  const tags: string[] = []
  for (const raw of candidates) {
    const tag = raw.trim().replace(/\s+/g, ' ').slice(0, 40)
    const key = tag.toLowerCase()
    if (!tag || seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= 12) break
  }
  return tags
}

async function requestImageText(
  config: AiConfig,
  imagePath: string,
  consent: boolean,
  prompt: string,
  maxTokens: number,
  request: AiFetch,
): Promise<string> {
  if (!consent) throw new Error('Explicit image-sharing consent is required')
  if (!config.enabled) throw new Error('AI is disabled in settings')
  if (!config.secret || !config.model || !config.endpoint) throw new Error('AI endpoint is not fully configured')
  const endpoint = validateAiEndpoint(config.endpoint)
  const fileInfo = await stat(imagePath)
  if (!fileInfo.isFile() || fileInfo.size <= 0 || fileInfo.size > 8 * 1024 * 1024) throw new Error('Selected image exceeds the 8 MB AI request limit')
  const bytes = await readFile(imagePath)
  const extension = extname(imagePath).toLowerCase()
  const mime = extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : extension === '.gif' ? 'image/gif' : 'image/jpeg'
  const apiUrl = new URL(endpoint)
  if (!apiUrl.pathname.replace(/\/+$/, '').endsWith('/chat/completions')) {
    apiUrl.pathname = `${apiUrl.pathname.replace(/\/+$/, '')}/chat/completions`
  }
  const response = await request(apiUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${config.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
      ] }],
      max_tokens: maxTokens,
    }),
  })
  const body = await readLimitedText(response, 256_000)
  if (!response.ok) throw new Error(`AI service returned HTTP ${response.status}`)
  let payload: unknown
  try { payload = JSON.parse(body) } catch { throw new Error('AI service returned invalid JSON') }
  if (!isRecord(payload) || !Array.isArray(payload.choices)) throw new Error('AI service response did not contain a description')
  const first: unknown = payload.choices[0]
  if (!isRecord(first) || !isRecord(first.message) || typeof first.message.content !== 'string') throw new Error('AI service response did not contain text')
  const result = first.message.content.trim()
  if (!result || result.length > 10_000) throw new Error('AI service returned an invalid description')
  return result
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      length += next.value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw new Error('AI service response was too large')
      }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
