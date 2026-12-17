import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { buildApplicationMenuTemplate } from './menu'

function findItem(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions | undefined {
  for (const menu of template) {
    const submenu = Array.isArray(menu.submenu) ? menu.submenu : []
    const hit = submenu.find(item => item.label === label)
    if (hit) return hit
  }
  return undefined
}

function roles(template: MenuItemConstructorOptions[]): string[] {
  return template.flatMap(menu => (Array.isArray(menu.submenu) ? menu.submenu : []))
    .map(item => item.role).filter((role): role is NonNullable<typeof role> => Boolean(role))
}

describe('application menu', () => {
  it('puts Settings… with Cmd+, in the macOS app menu', () => {
    const onOpenSettings = vi.fn()
    const template = buildApplicationMenuTemplate({ isMac: true, onOpenSettings })
    expect(template[0]?.label).toBe('Stockroom')
    const settings = findItem(template, 'Settings…')
    expect(settings?.accelerator).toBe('CmdOrCtrl+,')
    settings?.click?.(undefined as never, undefined as never, undefined as never)
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('keeps standard Edit/View/Window roles on macOS', () => {
    const template = buildApplicationMenuTemplate({ isMac: true, onOpenSettings: () => undefined })
    expect(template.map(menu => menu.label)).toEqual(['Stockroom', 'Edit', 'View', 'Window'])
    const all = roles(template)
    for (const role of ['about', 'quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll',
      'reload', 'forceReload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut',
      'togglefullscreen', 'minimize', 'zoom', 'front', 'close', 'hide']) {
      expect(all).toContain(role)
    }
  })

  it('puts Settings… in the File menu off macOS', () => {
    const template = buildApplicationMenuTemplate({ isMac: false, onOpenSettings: () => undefined })
    expect(template.map(menu => menu.label)).toEqual(['File', 'Edit', 'View', 'Window'])
    expect(findItem(template, 'Settings…')?.accelerator).toBe('CmdOrCtrl+,')
  })
})
