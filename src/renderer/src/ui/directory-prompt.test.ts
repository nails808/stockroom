import { describe, expect, it } from 'vitest'
import { directoryStatusLabel, shouldPromptForDirectory } from './directory-prompt'

const base = { licensed: true, libraryChecked: true, hasLibrary: false, dismissed: false }

describe('directory prompt', () => {
  it('prompts after licence passes when no directory is set', () => {
    expect(shouldPromptForDirectory(base)).toBe(true)
  })

  it('does not prompt before licence, before the check, once set, or after dismissing', () => {
    expect(shouldPromptForDirectory({ ...base, licensed: false })).toBe(false)
    expect(shouldPromptForDirectory({ ...base, libraryChecked: false })).toBe(false)
    expect(shouldPromptForDirectory({ ...base, hasLibrary: true })).toBe(false)
    expect(shouldPromptForDirectory({ ...base, dismissed: true })).toBe(false)
  })

  it('labels an unset directory plainly', () => {
    expect(directoryStatusLabel(null)).toBe('Not set')
    expect(directoryStatusLabel(undefined)).toBe('Not set')
    expect(directoryStatusLabel('  ')).toBe('Not set')
    expect(directoryStatusLabel('/Users/bobby/Pictures/Stockroom')).toBe('/Users/bobby/Pictures/Stockroom')
  })
})
