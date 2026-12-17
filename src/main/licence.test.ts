import { describe, expect, it, vi } from 'vitest'
import {
  LicenceManager, isPlausibleSerial, isWithinOfflineGrace, machineIdFromUuid, maskSerial,
  normalizeSerial, parseMacMachineUuid, OFFLINE_GRACE_MS,
  type LicenceFetch, type StoredLicence,
} from './licence'

const MACHINE = 'a'.repeat(64)
const OTHER_MACHINE = 'b'.repeat(64)
const SERIAL = 'ABCD1234-EFGH5678-IJKL9012-MNOP3456'
const NOW = Date.parse('2026-12-17T00:00:00Z')

function memoryStorage(initial: StoredLicence | null = null) {
  let state = initial
  return {
    load: () => state,
    save: (next: StoredLicence) => { state = next },
    clear: () => { state = null },
    current: () => state,
  }
}

function stored(overrides: Partial<StoredLicence> = {}): StoredLicence {
  return {
    serial: SERIAL, machineId: MACHINE,
    activatedAt: new Date(NOW - 1000).toISOString(),
    lastValidatedAt: new Date(NOW - 1000).toISOString(),
    ...overrides,
  }
}

const reply = (status: number, body: unknown): LicenceFetch =>
  vi.fn(async () => ({ status, json: async () => body }))

describe('serial helpers', () => {
  it('normalises and sanity-checks serials', () => {
    expect(normalizeSerial('  abcd-1234 ')).toBe('ABCD-1234')
    expect(isPlausibleSerial(SERIAL)).toBe(true)
    expect(isPlausibleSerial('short')).toBe(false)
    expect(isPlausibleSerial('has spaces in it ok')).toBe(false)
    expect(isPlausibleSerial('')).toBe(false)
  })

  it('derives a stable hashed machine id and parses ioreg output', () => {
    const uuid = '12345678-1234-1234-1234-1234567890AB'
    expect(machineIdFromUuid(uuid)).toBe(machineIdFromUuid(uuid.toLowerCase()))
    expect(machineIdFromUuid(uuid)).toMatch(/^[0-9a-f]{64}$/)
    expect(machineIdFromUuid(uuid)).not.toContain('12345678')
    expect(parseMacMachineUuid(`"IOPlatformUUID" = "${uuid}"`)).toBe(uuid)
    expect(parseMacMachineUuid('nothing here')).toBeNull()
  })

  it('masks serials to the last group only', () => {
    expect(maskSerial(SERIAL)).toBe('••••-••••-••••-MNOP3456')
    expect(maskSerial('abcd1234')).toBe('••••1234')
    expect(maskSerial('ab')).toBe('••••')
    expect(maskSerial(SERIAL)).not.toContain('ABCD1234')
  })

  it('applies the offline grace window', () => {
    expect(isWithinOfflineGrace(new Date(NOW - OFFLINE_GRACE_MS + 1).toISOString(), NOW)).toBe(true)
    expect(isWithinOfflineGrace(new Date(NOW - OFFLINE_GRACE_MS - 1).toISOString(), NOW)).toBe(false)
    expect(isWithinOfflineGrace('not a date', NOW)).toBe(false)
  })
})

describe('LicenceManager', () => {
  it('is inactive with no stored serial and makes no network call', async () => {
    const fetchFn = reply(200, { ok: true })
    const manager = new LicenceManager({ storage: memoryStorage(), machineId: MACHINE, fetchFn, now: () => NOW })
    expect((await manager.refresh()).state).toBe('inactive')
    expect(fetchFn).not.toHaveBeenCalled()
    expect(manager.isLicensed()).toBe(false)
  })

  it('activates a valid serial, stores it bound to this machine, and sends machineId to the worker', async () => {
    const storage = memoryStorage()
    const fetchFn = reply(200, { ok: true })
    const manager = new LicenceManager({ storage, machineId: MACHINE, fetchFn, workerUrl: 'https://worker.example', now: () => NOW })
    const status = await manager.activate(SERIAL.toLowerCase())
    expect(status.state).toBe('active')
    expect(storage.current()).toMatchObject({ serial: SERIAL, machineId: MACHINE })
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(url).toBe('https://worker.example/activate')
    expect(JSON.parse(init.body)).toEqual({ serial: SERIAL, machineId: MACHINE })
  })

  it('rejects activation when the serial is bound to another computer', async () => {
    const storage = memoryStorage()
    const fetchFn = reply(409, { ok: false, code: 'bound', message: 'This serial is already linked to another computer.' })
    const manager = new LicenceManager({ storage, machineId: MACHINE, fetchFn, now: () => NOW })
    await expect(manager.activate(SERIAL)).rejects.toThrow(/another computer/)
    expect(storage.current()).toBeNull()
    expect(manager.isLicensed()).toBe(false)
  })

  it('rejects malformed serials without calling the worker', async () => {
    const fetchFn = reply(200, { ok: true })
    const manager = new LicenceManager({ storage: memoryStorage(), machineId: MACHINE, fetchFn, now: () => NOW })
    await expect(manager.activate('nope')).rejects.toThrow(/serial/)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('validates a stored serial and refreshes lastValidatedAt', async () => {
    const storage = memoryStorage(stored({ lastValidatedAt: new Date(NOW - 86_400_000).toISOString() }))
    const manager = new LicenceManager({ storage, machineId: MACHINE, fetchFn: reply(200, { ok: true }), now: () => NOW })
    expect((await manager.refresh()).state).toBe('active')
    expect(storage.current()?.lastValidatedAt).toBe(new Date(NOW).toISOString())
  })

  it('goes inactive when the worker definitively rejects the stored serial', async () => {
    const storage = memoryStorage(stored())
    const manager = new LicenceManager({
      storage, machineId: MACHINE, now: () => NOW,
      fetchFn: reply(403, { ok: false, code: 'invalid', message: 'That serial could not be verified.' }),
    })
    const status = await manager.refresh()
    expect(status.state).toBe('inactive')
    expect(status.message).toMatch(/could not be verified/)
  })

  it('keeps working offline within the grace period, then locks after it', async () => {
    const offline: LicenceFetch = vi.fn(async () => { throw new Error('network down') })
    const within = new LicenceManager({
      storage: memoryStorage(stored({ lastValidatedAt: new Date(NOW - 3 * 86_400_000).toISOString() })),
      machineId: MACHINE, fetchFn: offline, now: () => NOW,
    })
    expect((await within.refresh()).state).toBe('offline-grace')
    expect(within.isLicensed()).toBe(true)

    const beyond = new LicenceManager({
      storage: memoryStorage(stored({ lastValidatedAt: new Date(NOW - OFFLINE_GRACE_MS - 1000).toISOString() })),
      machineId: MACHINE, fetchFn: offline, now: () => NOW,
    })
    expect((await beyond.refresh()).state).toBe('inactive')
    expect(beyond.isLicensed()).toBe(false)
  })

  it('treats a server error like being offline (grace applies)', async () => {
    const manager = new LicenceManager({
      storage: memoryStorage(stored()), machineId: MACHINE, now: () => NOW,
      fetchFn: reply(502, { ok: false, message: 'upstream' }),
    })
    expect((await manager.refresh()).state).toBe('offline-grace')
  })

  it('refuses a stored serial linked to a different machine id', async () => {
    const fetchFn = reply(200, { ok: true })
    const manager = new LicenceManager({
      storage: memoryStorage(stored({ machineId: OTHER_MACHINE })),
      machineId: MACHINE, fetchFn, now: () => NOW,
    })
    expect((await manager.refresh()).state).toBe('inactive')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('exposes masked licence details for Settings after validation', async () => {
    const manager = new LicenceManager({
      storage: memoryStorage(stored()), machineId: MACHINE,
      fetchFn: reply(200, { ok: true }), now: () => NOW,
    })
    const status = await manager.refresh()
    expect(status.state).toBe('active')
    expect(status.maskedSerial).toBe('••••-••••-••••-MNOP3456')
    expect(status.activatedAt).toBe(stored().activatedAt)
    expect(status.lastValidatedAt).toBe(new Date(NOW).toISOString())
    expect(status.graceEndsAt).toBe(new Date(NOW + OFFLINE_GRACE_MS).toISOString())
    expect(JSON.stringify(status)).not.toContain(SERIAL)
  })

  it('deactivates via the worker and clears local state', async () => {
    const storage = memoryStorage(stored())
    const fetchFn = reply(200, { ok: true })
    const manager = new LicenceManager({ storage, machineId: MACHINE, fetchFn, workerUrl: 'https://worker.example', now: () => NOW })
    await manager.refresh()
    expect((await manager.deactivate()).state).toBe('inactive')
    expect(storage.current()).toBeNull()
    const urls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0])
    expect(urls).toContain('https://worker.example/deactivate')
  })

  it('honours the dev serial only in unpackaged builds', async () => {
    const devSerial = 'SR-TESTTEST-TESTTEST-TESTTEST-TESTTEST'
    const fetchFn = reply(403, { ok: false, message: 'no' })
    const unpackaged = new LicenceManager({
      storage: memoryStorage(), machineId: MACHINE, fetchFn, now: () => NOW,
      devSerial, isPackaged: false,
    })
    expect((await unpackaged.activate(devSerial)).state).toBe('active')
    expect(fetchFn).not.toHaveBeenCalled()

    const packaged = new LicenceManager({
      storage: memoryStorage(), machineId: MACHINE, fetchFn, now: () => NOW,
      devSerial, isPackaged: true,
    })
    await expect(packaged.activate(devSerial)).rejects.toThrow()
    expect(fetchFn).toHaveBeenCalled()
  })
})
