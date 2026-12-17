import { describe, expect, it } from 'vitest'
import { SETTINGS_TABS, nextSettingsTab } from './settings-tabs'

describe('settings tabs', () => {
  it('lists the seven tabs in order, Directory first', () => {
    expect(SETTINGS_TABS.map(tab => tab.label)).toEqual(['Directory', 'Theme', 'AI', 'Browser', 'Watch', 'Backup', 'Licence'])
  })

  it('moves with arrow keys and wraps', () => {
    expect(nextSettingsTab('directory', 'ArrowRight')).toBe('theme')
    expect(nextSettingsTab('licence', 'ArrowRight')).toBe('directory')
    expect(nextSettingsTab('directory', 'ArrowLeft')).toBe('licence')
    expect(nextSettingsTab('browser', 'ArrowDown')).toBe('watch')
    expect(nextSettingsTab('browser', 'ArrowUp')).toBe('ai')
  })

  it('supports Home/End and ignores other keys', () => {
    expect(nextSettingsTab('watch', 'Home')).toBe('directory')
    expect(nextSettingsTab('watch', 'End')).toBe('licence')
    expect(nextSettingsTab('watch', 'Tab')).toBeNull()
    expect(nextSettingsTab('watch', 'a')).toBeNull()
  })
})
