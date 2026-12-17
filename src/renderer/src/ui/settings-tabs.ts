/** Settings dialog tabs, in display order (unit-tested). */
export type SettingsTab = 'directory' | 'theme' | 'ai' | 'browser' | 'watch' | 'backup' | 'licence'

export const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'directory', label: 'Directory' },
  { id: 'theme', label: 'Theme' },
  { id: 'ai', label: 'AI' },
  { id: 'browser', label: 'Browser' },
  { id: 'watch', label: 'Watch' },
  { id: 'backup', label: 'Backup' },
  { id: 'licence', label: 'Licence' },
]

/**
 * Next tab for arrow/Home/End keys in the tab bar (wraps, per the ARIA
 * tabs pattern). Returns null for keys that do not move between tabs.
 */
export function nextSettingsTab(current: SettingsTab, key: string): SettingsTab | null {
  const index = SETTINGS_TABS.findIndex(tab => tab.id === current)
  if (index < 0) return null
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return SETTINGS_TABS[(index + 1) % SETTINGS_TABS.length]?.id ?? null
    case 'ArrowLeft':
    case 'ArrowUp':
      return SETTINGS_TABS[(index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length]?.id ?? null
    case 'Home':
      return SETTINGS_TABS[0]?.id ?? null
    case 'End':
      return SETTINGS_TABS[SETTINGS_TABS.length - 1]?.id ?? null
    default:
      return null
  }
}
