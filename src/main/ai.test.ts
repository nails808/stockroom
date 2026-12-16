import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeImage } from './ai'

const roots: string[] = []
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'stockroom-ai-test-'))
  roots.push(root)
  const file = join(root, 'sample.png')
  writeFileSync(file, Buffer.from([1, 2, 3, 4]))
  return file
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('AI image request safety', () => {
  it('makes no network request when AI is disabled or consent is absent', async () => {
    const request = vi.fn(async () => new Response('{}'))
    const config = { endpoint: 'https://example.test/v1', model: 'model', secret: 'never-rendered', enabled: false }
    await expect(describeImage(config, fixture(), true, request)).rejects.toThrow(/disabled/)
    await expect(describeImage({ ...config, enabled: true }, fixture(), false, request)).rejects.toThrow(/consent/)
    expect(request).not.toHaveBeenCalled()
  })

  it('sends selected image only after consent and returns bounded response text', async () => {
    const file = fixture()
    const request = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer local-test-secret')
      return new Response(JSON.stringify({ choices: [{ message: { content: 'A test image description.' } }] }), { status: 200 })
    })
    const result = await describeImage({ endpoint: 'https://example.test/v1', model: 'vision-model', secret: 'local-test-secret', enabled: true }, file, true, request)
    expect(result).toBe('A test image description.')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects insecure remote endpoints before networking', async () => {
    const request = vi.fn(async () => new Response('{}'))
    await expect(describeImage({ endpoint: 'http://remote.test/v1', model: 'm', secret: 'secret', enabled: true }, fixture(), true, request)).rejects.toThrow(/HTTPS/)
    expect(request).not.toHaveBeenCalled()
  })
})
