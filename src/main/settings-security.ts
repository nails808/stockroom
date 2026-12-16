export interface SecureStore {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
}

export function validateAiEndpoint(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('AI endpoint must be a valid URL') }
  const hostname = url.hostname.toLowerCase()
  const localhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  if (url.username || url.password) throw new Error('AI endpoint must not embed credentials')
  if (url.protocol !== 'https:' && !(localhost && url.protocol === 'http:')) {
    throw new Error('AI endpoint must use HTTPS (HTTP is allowed for localhost only)')
  }
  return url
}

export function encryptSecret(secret: string, storage: SecureStore): Buffer {
  if (!storage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable; the key was not saved')
  const value = secret.trim()
  if (!value || value.length > 16_384 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Secret must be one non-empty printable line of at most 16 KB')
  return storage.encryptString(value)
}

export function assertPermanentTrashAllowed(settingEnabled: boolean, confirmed: boolean): void {
  if (!settingEnabled) throw new Error('Permanent delete-on-trash is disabled in settings')
  if (!confirmed) throw new Error('Permanent deletion requires explicit confirmation')
}
