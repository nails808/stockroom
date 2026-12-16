import { describe, expect, it, vi } from 'vitest'
import { assertPermanentTrashAllowed, encryptSecret, validateAiEndpoint, type SecureStore } from './settings-security'

describe('credential settings safety', () => {
  it('allows HTTPS and explicit loopback HTTP only', () => {
    expect(validateAiEndpoint('https://provider.example/v1').protocol).toBe('https:')
    expect(validateAiEndpoint('http://localhost:8080/v1').hostname).toBe('localhost')
    expect(() => validateAiEndpoint('http://provider.example/v1')).toThrow(/HTTPS/)
    expect(() => validateAiEndpoint('https://user:pass@provider.example/v1')).toThrow(/credentials/)
  })

  it('fails closed when secure storage is unavailable and never returns plaintext', () => {
    const storage: SecureStore = {
      isEncryptionAvailable: vi.fn(() => false),
      encryptString: vi.fn(() => Buffer.from('encrypted')),
    }
    expect(() => encryptSecret('private-key', storage)).toThrow(/unavailable/)
    expect(storage.encryptString).not.toHaveBeenCalled()
    const available: SecureStore = {
      isEncryptionAvailable: () => true,
      encryptString: vi.fn(() => Buffer.from('ciphertext')),
    }
    const ciphertext = encryptSecret('private-key', available)
    expect(ciphertext.toString()).toBe('ciphertext')
    expect(available.encryptString).toHaveBeenCalledWith('private-key')
  })

  it('rejects multiline or oversized secrets', () => {
    const storage: SecureStore = { isEncryptionAvailable: () => true, encryptString: vi.fn(() => Buffer.from('ciphertext')) }
    expect(() => encryptSecret('line one\nline two', storage)).toThrow(/printable line/)
    expect(() => encryptSecret('x'.repeat(16_385), storage)).toThrow(/16 KB/)
    expect(storage.encryptString).not.toHaveBeenCalled()
  })

  it('keeps permanent delete-on-trash disabled and unconfirmed by default', () => {
    expect(() => assertPermanentTrashAllowed(false, true)).toThrow(/disabled/)
    expect(() => assertPermanentTrashAllowed(true, false)).toThrow(/confirmation/)
    expect(() => assertPermanentTrashAllowed(true, true)).not.toThrow()
  })
})
