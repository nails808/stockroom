import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Library } from './database'
import { parseTagSuggestions, suggestTags } from './ai'
import { isPrivateAddress, sniffImageExtension, startBridge } from './bridge'
import { altTextFilenameStem, exportAssets, uniqueOutputPath } from './export'
import { rankDocuments, tokenise } from './search'
import { isTypingTarget, nextGridIndex } from '../renderer/src/ui/keyboard'
import type { ListQuery } from '../shared/types'

const temporary: string[] = []
function tempDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'stocky-phase2-'))
  temporary.push(path)
  return path
}
afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true }) })

const query = (patch: Partial<ListQuery> = {}): ListQuery => ({ search: '', tag: '', type: '', used: '', folder: '', trash: false, ...patch })

async function makePng(dir: string, name: string, width = 64, height = 48): Promise<string> {
  const path = join(dir, name)
  await sharp({ create: { width, height, channels: 3, background: '#aa2244' } }).png().toFile(path)
  return path
}

describe('description search (local TF-IDF)', () => {
  it('tokenises, drops stop words and stems plurals', () => {
    expect(tokenise('The red cars at sunset!')).toEqual(['red', 'car', 'sunset'])
  })

  it('ranks rare-term and multi-term matches first, word order free', () => {
    const docs = [
      { id: 1, fields: [{ text: 'a car on a road', weight: 3 }] },
      { id: 2, fields: [{ text: 'red sports car at sunset by the beach', weight: 3 }] },
      { id: 3, fields: [{ text: 'mountain lake at dawn', weight: 3 }] },
    ]
    const ranked = rankDocuments('sunset red car', docs)
    expect(ranked.map(r => r.id)).toEqual([2, 1])
    expect(rankDocuments('zebra', docs)).toEqual([])
  })

  it('semantic list search matches AI description, notes and tags', async () => {
    const source = tempDirectory(); const root = tempDirectory()
    const files = [await makePng(source, 'a.png'), await makePng(source, 'b.png'), await makePng(source, 'c.png')]
    const library = new Library(root)
    try {
      await library.importFiles(files, crypto.randomUUID(), () => false, () => undefined)
      const ids = library.list(query()).assets.map(a => a.id).sort((x, y) => x - y)
      library.update({ id: ids[0]!, aiDescription: 'A red car parked at sunset', tags: ['automotive'] })
      library.update({ id: ids[1]!, notes: 'blue ocean waves' })
      library.update({ id: ids[2]!, aiDescription: 'A car in a garage' })
      const page = library.list(query({ search: 'sunset car', semantic: true }))
      expect(page.assets.map(a => a.id)).toEqual([ids[0], ids[2]])
      expect(page.assets[0]?.aiDescription).toContain('red car')
      // Plain search also covers the AI description now.
      expect(library.list(query({ search: 'sunset' })).assets.map(a => a.id)).toEqual([ids[0]])
    } finally { library.close() }
  })
})

describe('AI tag suggestions', () => {
  it('parses JSON arrays, plain lists and de-duplicates', () => {
    expect(parseTagSuggestions('["Red car", "sunset", "red car"]')).toEqual(['Red car', 'sunset'])
    expect(parseTagSuggestions('- beach\n- golden hour, waves')).toEqual(['beach', 'golden hour', 'waves'])
    expect(parseTagSuggestions('')).toEqual([])
  })

  it('suggestTags honours consent/enabled gates and parses a mocked provider', async () => {
    const dir = tempDirectory()
    const file = await makePng(dir, 'sample.png')
    const request = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: '["crimson", "studio shot"]' } }] }), { status: 200 }))
    const config = { endpoint: 'https://example.test/v1', model: 'vision', secret: 'local-test', enabled: true }
    await expect(suggestTags({ ...config, enabled: false }, file, true, request)).rejects.toThrow(/disabled/)
    await expect(suggestTags(config, file, false, request)).rejects.toThrow(/consent/)
    expect(request).not.toHaveBeenCalled()
    await expect(suggestTags(config, file, true, request)).resolves.toEqual(['crimson', 'studio shot'])
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('optimised export', () => {
  it('resizes, converts format, writes alt sidecar and never overwrites', async () => {
    const source = tempDirectory(); const dest = tempDirectory()
    const image = await makePng(source, 'big.png', 400, 200)
    const items = [{ id: 1, name: 'big.png', path: image, mimeType: 'image/png', altText: 'A red car at sunset!' }]
    const progress: number[] = []
    const report = await exportAssets(items, dest,
      { format: 'webp', maxDimension: 100, quality: 80, altTextMode: 'both' },
      p => progress.push(p.done))
    expect(report.exported).toBe(1)
    expect(report.failed).toBe(0)
    const output = report.results[0]!.outputPath!
    expect(output.endsWith('a-red-car-at-sunset.webp')).toBe(true)
    const metadata = await sharp(output).metadata()
    expect(metadata.format).toBe('webp')
    expect(Math.max(metadata.width!, metadata.height!)).toBe(100)
    expect(readFileSync(report.results[0]!.sidecarPath!, 'utf8')).toBe('A red car at sunset!\n')
    expect(progress.at(-1)).toBe(1)

    // Second export of the same asset must not overwrite the first.
    const again = await exportAssets(items, dest,
      { format: 'webp', maxDimension: 100, quality: 80, altTextMode: 'both' })
    expect(again.results[0]!.outputPath).not.toBe(output)
    expect(existsSync(output)).toBe(true)
  })

  it('copies videos as originals and reports per-file errors', async () => {
    const source = tempDirectory(); const dest = tempDirectory()
    const video = join(source, 'clip.mp4')
    writeFileSync(video, Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]))
    const report = await exportAssets([
      { id: 1, name: 'clip.mp4', path: video, mimeType: 'video/mp4', altText: '' },
      { id: 2, name: 'missing.png', path: join(source, 'nope.png'), mimeType: 'image/png', altText: '' },
    ], dest, { format: 'jpeg', maxDimension: 0, quality: 82, altTextMode: 'none' })
    expect(report.exported).toBe(1)
    expect(report.failed).toBe(1)
    expect(report.results[0]!.outputPath!.endsWith('clip.mp4')).toBe(true)
    expect(report.results[1]!.error).toBeTruthy()
  })

  it('slugifies alt text and dedupes paths', () => {
    expect(altTextFilenameStem('  Hello, World!  ')).toBe('hello-world')
    const dir = tempDirectory()
    writeFileSync(join(dir, 'a.jpg'), 'x')
    expect(uniqueOutputPath(dir, 'a', '.jpg')).toBe(join(dir, 'a (1).jpg'))
  })
})

describe('extension bridge', () => {
  it('sniffs image magic bytes and flags private addresses', () => {
    expect(sniffImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('.jpg')
    expect(sniffImageExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('.png')
    expect(sniffImageExtension(Buffer.from('not an image'))).toBeNull()
    expect(isPrivateAddress('127.0.0.1')).toBe(true)
    expect(isPrivateAddress('192.168.1.5')).toBe(true)
    expect(isPrivateAddress('10.0.0.9')).toBe(true)
    expect(isPrivateAddress('8.8.8.8')).toBe(false)
    expect(isPrivateAddress('::1')).toBe(true)
  })

  it('enforces enabled flag, token, content type and image validation over HTTP', async () => {
    let enabled = true
    const saved: Array<{ pageUrl: string; title: string; extension: string }> = []
    const { server, port } = await startBridge({
      getToken: () => 'test-token-0123456789abcdef',
      isEnabled: () => enabled,
      onSave: async request => {
        saved.push({ pageUrl: request.pageUrl, title: request.title, extension: request.extension })
        return { message: 'Saved to Stockroom.' }
      },
    }, 0)
    const base = `http://127.0.0.1:${port}`
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer()
    try {
      // No token -> 401
      expect((await fetch(`${base}/health`)).status).toBe(401)
      // Wrong token -> 401
      expect((await fetch(`${base}/health`, { headers: { 'x-stockroom-token': 'wrong' } })).status).toBe(401)
      // Good token -> 200
      const health = await fetch(`${base}/health`, { headers: { 'x-stockroom-token': 'test-token-0123456789abcdef' } })
      expect(health.status).toBe(200)
      // Wrong content type -> 415
      const wrongType = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'x-stockroom-token': 'test-token-0123456789abcdef', 'content-type': 'text/plain' },
        body: 'hello',
      })
      expect(wrongType.status).toBe(415)
      // Non-image bytes -> 415
      const notImage = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'x-stockroom-token': 'test-token-0123456789abcdef', 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: Buffer.from('nope').toString('base64'), pageUrl: 'https://example.com/', title: 'T' }),
      })
      expect(notImage.status).toBe(415)
      // SSRF: private image URL refused without any fetch
      const ssrf = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'x-stockroom-token': 'test-token-0123456789abcdef', 'content-type': 'application/json' },
        body: JSON.stringify({ imageUrl: 'http://127.0.0.1:47821/health', pageUrl: 'https://example.com/', title: 'T' }),
      })
      expect(ssrf.status).toBe(400)
      // Valid save -> 200 and handler receives metadata
      const ok = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'x-stockroom-token': 'test-token-0123456789abcdef', 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: png.toString('base64'), pageUrl: 'https://example.com/post', title: 'A post' }),
      })
      expect(ok.status).toBe(200)
      expect(saved).toEqual([{ pageUrl: 'https://example.com/post', title: 'A post', extension: '.png' }])
      // Disabled -> 403 even with the right token
      enabled = false
      expect((await fetch(`${base}/health`, { headers: { 'x-stockroom-token': 'test-token-0123456789abcdef' } })).status).toBe(403)
    } finally {
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()))
    }
  })
})

describe('keyboard navigation logic', () => {
  it('moves by one and by row, clamping at the ends', () => {
    expect(nextGridIndex(0, 'ArrowRight', 4, 10)).toBe(1)
    expect(nextGridIndex(0, 'ArrowLeft', 4, 10)).toBe(0)
    expect(nextGridIndex(1, 'ArrowDown', 4, 10)).toBe(5)
    expect(nextGridIndex(8, 'ArrowDown', 4, 10)).toBe(9)
    expect(nextGridIndex(5, 'ArrowUp', 4, 10)).toBe(1)
    expect(nextGridIndex(5, 'Home', 4, 10)).toBe(0)
    expect(nextGridIndex(5, 'End', 4, 10)).toBe(9)
    expect(nextGridIndex(-1, 'ArrowDown', 4, 10)).toBe(0)
    expect(nextGridIndex(0, 'ArrowRight', 4, 0)).toBe(-1)
  })

  it('detects typing targets', () => {
    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true)
    expect(isTypingTarget({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isTypingTarget({ tagName: 'BUTTON' })).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
})
