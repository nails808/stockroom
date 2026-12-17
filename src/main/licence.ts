import { createHash, timingSafeEqual } from 'node:crypto'
import type { LicenceStatus } from '../shared/types'

/**
 * Stockroom paid licensing.
 *
 * Stockroom costs $15 on Gumroad. Gumroad generates a unique license key
 * (serial) per sale and delivers it to the buyer; serials are never minted
 * by this app, so they cannot be guessed or keygenned locally. The app
 * talks to our Cloudflare Worker (see worker/), which verifies the serial
 * against Gumroad and binds it to a single machine ID. Using Stockroom on
 * another computer requires another serial (or deactivating this one first).
 */

// Gumroad product page buyers are sent to. Product is a draft until Bobby
// connects a payment method on Gumroad and publishes it.
export const GUMROAD_PRODUCT_URL = 'https://nails808.gumroad.com/l/Stockroom'
// TODO: replace <account> with Bobby's Cloudflare account subdomain once the
// worker in worker/ is deployed (wrangler deploy prints the real URL).
export const LICENCE_WORKER_URL = 'https://stockroom-licence.bittermusic.workers.dev'
export const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000
export const REVALIDATE_INTERVAL_MS = 6 * 60 * 60 * 1000

export type StoredLicence = {
  serial: string
  machineId: string
  activatedAt: string
  lastValidatedAt: string
}

export type LicenceStorage = {
  load(): StoredLicence | null
  save(state: StoredLicence): void
  clear(): void
}

export type LicenceFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) =>
  Promise<{ status: number; json(): Promise<unknown> }>

export type LicenceManagerOptions = {
  storage: LicenceStorage
  machineId: string
  fetchFn?: LicenceFetch
  workerUrl?: string
  now?: () => number
  /** Only honoured when the app is not packaged (local debugging). */
  devSerial?: string
  isPackaged?: boolean
}

export function normalizeSerial(value: string): string {
  return value.trim().toUpperCase()
}

/** Display-safe serial: every group masked except the last one. */
export function maskSerial(value: string): string {
  const serial = normalizeSerial(value)
  const groups = serial.split('-').filter(group => group.length > 0)
  if (groups.length > 1) return [...groups.slice(0, -1).map(() => '••••'), groups[groups.length - 1]].join('-')
  return serial.length > 4 ? `••••${serial.slice(-4)}` : '••••'
}

export function isPlausibleSerial(value: string): boolean {
  return /^[A-Z0-9][A-Z0-9-]{6,126}[A-Z0-9]$/.test(normalizeSerial(value))
}

/** Stable, non-reversible machine identifier derived from the OS machine UUID. */
export function machineIdFromUuid(uuid: string): string {
  return createHash('sha256').update(`stockroom-machine:${uuid.trim().toLowerCase()}`).digest('hex')
}

export function parseMacMachineUuid(ioregOutput: string): string | null {
  const match = ioregOutput.match(/"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/)
  return match ? match[1] : null
}

export function isWithinOfflineGrace(lastValidatedAt: string, now: number): boolean {
  const last = Date.parse(lastValidatedAt)
  return Number.isFinite(last) && now - last <= OFFLINE_GRACE_MS && now >= last - OFFLINE_GRACE_MS
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest()
  const hashB = createHash('sha256').update(b).digest()
  return timingSafeEqual(hashA, hashB)
}

type WorkerReply = { ok: boolean; code?: string; message?: string }

function parseWorkerReply(value: unknown): WorkerReply | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.ok !== 'boolean') return null
  return {
    ok: record.ok,
    code: typeof record.code === 'string' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message.slice(0, 300) : undefined,
  }
}

const inactive = (message?: string): LicenceStatus => ({ state: 'inactive', purchaseUrl: GUMROAD_PRODUCT_URL, ...(message ? { message } : {}) })

/** Licence details safe to show in Settings (masked serial, dates). */
function licenceDetails(stored: StoredLicence): Pick<LicenceStatus, 'maskedSerial' | 'activatedAt' | 'lastValidatedAt' | 'graceEndsAt'> {
  const lastValidated = Date.parse(stored.lastValidatedAt)
  return {
    maskedSerial: maskSerial(stored.serial),
    activatedAt: stored.activatedAt,
    lastValidatedAt: stored.lastValidatedAt,
    ...(Number.isFinite(lastValidated) ? { graceEndsAt: new Date(lastValidated + OFFLINE_GRACE_MS).toISOString() } : {}),
  }
}

export class LicenceManager {
  private readonly storage: LicenceStorage
  private readonly machineId: string
  private readonly fetchFn: LicenceFetch
  private readonly workerUrl: string
  private readonly now: () => number
  private readonly devSerial: string | null
  private cached: LicenceStatus = { state: 'checking', purchaseUrl: GUMROAD_PRODUCT_URL }
  private listeners = new Set<(status: LicenceStatus) => void>()

  constructor(options: LicenceManagerOptions) {
    this.storage = options.storage
    this.machineId = options.machineId
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init))
    this.workerUrl = (options.workerUrl ?? LICENCE_WORKER_URL).replace(/\/$/, '')
    this.now = options.now ?? Date.now
    // The debug serial only ever works in unpackaged builds, via env var.
    // In packaged builds the same serial is checked by the worker, where it
    // lives as the TEST_SERIAL secret and is never shipped in the app.
    this.devSerial = options.isPackaged === false && options.devSerial ? normalizeSerial(options.devSerial) : null
  }

  status(): LicenceStatus {
    return this.cached
  }

  isLicensed(): boolean {
    return this.cached.state === 'active' || this.cached.state === 'offline-grace'
  }

  onChange(listener: (status: LicenceStatus) => void): void {
    this.listeners.add(listener)
  }

  private setStatus(status: LicenceStatus): LicenceStatus {
    this.cached = status
    for (const listener of this.listeners) listener(status)
    return status
  }

  private isDevSerial(serial: string): boolean {
    return this.devSerial !== null && constantTimeEquals(normalizeSerial(serial), this.devSerial)
  }

  private async callWorker(path: '/activate' | '/validate' | '/deactivate', serial: string): Promise<{ httpStatus: number; reply: WorkerReply | null }> {
    const response = await this.fetchFn(`${this.workerUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial, machineId: this.machineId }),
    })
    let reply: WorkerReply | null = null
    try { reply = parseWorkerReply(await response.json()) } catch { reply = null }
    return { httpStatus: response.status, reply }
  }

  /** Validate any stored serial. Call on launch and periodically. */
  async refresh(): Promise<LicenceStatus> {
    const stored = this.storage.load()
    if (!stored) return this.setStatus(inactive())
    if (stored.machineId !== this.machineId) {
      return this.setStatus(inactive('This serial is linked to a different computer. Enter a serial for this computer, or buy one.'))
    }
    if (this.isDevSerial(stored.serial)) {
      return this.setStatus({ state: 'active', purchaseUrl: GUMROAD_PRODUCT_URL, ...licenceDetails(stored) })
    }
    try {
      const { httpStatus, reply } = await this.callWorker('/validate', stored.serial)
      if (reply?.ok) {
        const updated = { ...stored, lastValidatedAt: new Date(this.now()).toISOString() }
        this.storage.save(updated)
        return this.setStatus({ state: 'active', purchaseUrl: GUMROAD_PRODUCT_URL, ...licenceDetails(updated) })
      }
      if (httpStatus >= 400 && httpStatus < 500 && reply) {
        // Definitive answer from the worker (invalid / refunded / bound
        // elsewhere): the licence is not valid on this computer.
        return this.setStatus(inactive(reply.message ?? 'This serial is not valid for this computer.'))
      }
      throw new Error('Licence server unavailable')
    } catch {
      if (isWithinOfflineGrace(stored.lastValidatedAt, this.now())) {
        return this.setStatus({
          state: 'offline-grace',
          purchaseUrl: GUMROAD_PRODUCT_URL,
          message: 'Could not reach the licence server. Stockroom will keep working for a few days offline.',
          ...licenceDetails(stored),
        })
      }
      return this.setStatus(inactive('Could not reach the licence server, and the offline grace period has ended. Connect to the internet and reopen Stockroom.'))
    }
  }

  async activate(serialInput: string): Promise<LicenceStatus> {
    const serial = normalizeSerial(serialInput)
    if (!isPlausibleSerial(serial)) throw new Error('Enter the serial from your Gumroad purchase email.')
    if (this.isDevSerial(serial)) {
      const nowIso = new Date(this.now()).toISOString()
      const stored: StoredLicence = { serial, machineId: this.machineId, activatedAt: nowIso, lastValidatedAt: nowIso }
      this.storage.save(stored)
      return this.setStatus({ state: 'active', purchaseUrl: GUMROAD_PRODUCT_URL, ...licenceDetails(stored) })
    }
    let result: { httpStatus: number; reply: WorkerReply | null }
    try {
      result = await this.callWorker('/activate', serial)
    } catch {
      throw new Error('Could not reach the licence server. Check your internet connection and try again.')
    }
    if (!result.reply?.ok) {
      throw new Error(result.reply?.message ?? 'That serial could not be verified. Check it and try again.')
    }
    const nowIso = new Date(this.now()).toISOString()
    const stored: StoredLicence = { serial, machineId: this.machineId, activatedAt: nowIso, lastValidatedAt: nowIso }
    this.storage.save(stored)
    return this.setStatus({ state: 'active', purchaseUrl: GUMROAD_PRODUCT_URL, ...licenceDetails(stored) })
  }

  /** Release this computer's serial so it can be used on another computer. */
  async deactivate(): Promise<LicenceStatus> {
    const stored = this.storage.load()
    if (!stored) return this.setStatus(inactive())
    if (!this.isDevSerial(stored.serial)) {
      let result: { httpStatus: number; reply: WorkerReply | null }
      try {
        result = await this.callWorker('/deactivate', stored.serial)
      } catch {
        throw new Error('Could not reach the licence server. Check your internet connection and try again.')
      }
      if (!result.reply?.ok) throw new Error(result.reply?.message ?? 'This serial could not be deactivated.')
    }
    this.storage.clear()
    return this.setStatus(inactive())
  }
}
