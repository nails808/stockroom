import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (): void => undefined },
  webUtils: {
    getPathForFile: (file: File): string => file.name === 'unavailable' ? '' : `/fixture/${file.name}`,
  },
}))

import { pathsFromFiles } from './index'

describe('dropped file path extraction', () => {
  it('uses Electron webUtils paths and removes unavailable paths', () => {
    const files = ['first.png', 'unavailable', 'nested.webp'].map(name => ({ name }) as File)
    expect(pathsFromFiles(files)).toEqual(['/fixture/first.png', '/fixture/nested.webp'])
  })
})
