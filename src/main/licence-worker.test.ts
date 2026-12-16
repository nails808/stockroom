import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain-JS worker module, no type declarations
import { bindingDecision, gumroadVerdict, handleRequest } from '../../worker/src/index.js'

const MACHINE = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const SERIAL = 'ABCD1234-EFGH5678-IJKL9012-MNOP3456'
const TEST_SERIAL = 'SR-TESTTEST-TESTTEST-TESTTEST-TESTTEST'

function fakeKv() {
  const store = new Map<string, string>()
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
  }
}

function env(kv = fakeKv()) {
  return { LICENSES: kv, GUMROAD_PRODUCT_ID: 'product-123', TEST_SERIAL }
}

const gumroadOk = vi.fn(async () => ({
  status: 200,
  json: async () => ({ success: true, uses: 0, purchase: { refunded: false, chargebacked: false, disputed: false } }),
}))

function post(path: string, body: unknown): Request {
  return new Request(`https://worker.example${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('worker binding decisions', () => {
  it('binds when free, ok for same machine, rejects other machines', () => {
    expect(bindingDecision(null, MACHINE)).toBe('bind')
    expect(bindingDecision({ machineId: MACHINE }, MACHINE)).toBe('ok')
    expect(bindingDecision({ machineId: OTHER }, MACHINE)).toBe('bound-elsewhere')
  })

  it('treats refunded/chargebacked/disputed Gumroad purchases as invalid', () => {
    expect(gumroadVerdict(200, { success: true, purchase: {} })).toBe('valid')
    expect(gumroadVerdict(200, { success: true, purchase: { refunded: true } })).toBe('invalid')
    expect(gumroadVerdict(200, { success: true, purchase: { chargebacked: true } })).toBe('invalid')
    expect(gumroadVerdict(200, { success: true, purchase: { disputed: true, dispute_won: false } })).toBe('invalid')
    expect(gumroadVerdict(200, { success: true, purchase: { disputed: true, dispute_won: true } })).toBe('valid')
    expect(gumroadVerdict(404, { success: false })).toBe('invalid')
  })
})

describe('worker endpoints', () => {
  it('activates, validates same machine, rejects second machine, deactivates', async () => {
    const kv = fakeKv()
    const e = env(kv)
    expect((await handleRequest(post('/activate', { serial: SERIAL, machineId: MACHINE }), e, gumroadOk)).status).toBe(200)
    // KV stores only the serial hash, never the serial itself.
    expect([...kv.store.keys()].join()).not.toContain(SERIAL)
    expect((await handleRequest(post('/validate', { serial: SERIAL, machineId: MACHINE }), e, gumroadOk)).status).toBe(200)
    const second = await handleRequest(post('/activate', { serial: SERIAL, machineId: OTHER }), e, gumroadOk)
    expect(second.status).toBe(409)
    expect((await second.json()).code).toBe('bound')
    expect((await handleRequest(post('/validate', { serial: SERIAL, machineId: OTHER }), e, gumroadOk)).status).toBe(409)
    // Wrong machine cannot deactivate someone else's binding.
    expect((await handleRequest(post('/deactivate', { serial: SERIAL, machineId: OTHER }), e, gumroadOk)).status).toBe(403)
    expect((await handleRequest(post('/deactivate', { serial: SERIAL, machineId: MACHINE }), e, gumroadOk)).status).toBe(200)
    // After deactivation the serial can move to the other computer.
    expect((await handleRequest(post('/activate', { serial: SERIAL, machineId: OTHER }), e, gumroadOk)).status).toBe(200)
  })

  it('rejects serials Gumroad does not recognise and never binds them', async () => {
    const kv = fakeKv()
    const gumroad404 = vi.fn(async () => ({ status: 404, json: async () => ({ success: false }) }))
    const res = await handleRequest(post('/activate', { serial: SERIAL, machineId: MACHINE }), env(kv), gumroad404)
    expect(res.status).toBe(403)
    expect(kv.store.size).toBe(0)
  })

  it('sends product_id and increment_uses_count=false to Gumroad', async () => {
    const fetchFn = vi.fn(async () => ({ status: 200, json: async () => ({ success: true, purchase: {} }) }))
    await handleRequest(post('/activate', { serial: SERIAL, machineId: MACHINE }), env(), fetchFn)
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe('https://api.gumroad.com/v2/licenses/verify')
    const params = new URLSearchParams(init.body)
    expect(params.get('product_id')).toBe('product-123')
    expect(params.get('license_key')).toBe(SERIAL)
    expect(params.get('increment_uses_count')).toBe('false')
  })

  it('accepts the test serial on any machine without Gumroad or KV', async () => {
    const kv = fakeKv()
    const fetchFn = vi.fn(async () => { throw new Error('must not be called') })
    for (const machineId of [MACHINE, OTHER]) {
      expect((await handleRequest(post('/activate', { serial: TEST_SERIAL, machineId }), env(kv), fetchFn)).status).toBe(200)
      expect((await handleRequest(post('/validate', { serial: TEST_SERIAL, machineId }), env(kv), fetchFn)).status).toBe(200)
    }
    expect(fetchFn).not.toHaveBeenCalled()
    expect(kv.store.size).toBe(0)
  })

  it('rejects malformed requests generically', async () => {
    expect((await handleRequest(post('/activate', { serial: 'x', machineId: MACHINE }), env(), gumroadOk)).status).toBe(400)
    expect((await handleRequest(post('/activate', { serial: SERIAL, machineId: 'nope' }), env(), gumroadOk)).status).toBe(400)
    expect((await handleRequest(new Request('https://worker.example/activate'), env(), gumroadOk)).status).toBe(404)
  })
})
