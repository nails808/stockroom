import { describe, expect, it } from 'vitest'
import { extensionFolderPath } from './extension-folder'

describe('bundled extension folder path', () => {
  it('uses Resources/extension in the packaged app', () => {
    expect(extensionFolderPath(true, '/Applications/Stockroom.app/Contents/Resources', '/ignored'))
      .toBe('/Applications/Stockroom.app/Contents/Resources/extension')
  })
  it('uses the project extension/ folder in dev', () => {
    expect(extensionFolderPath(false, '/ignored', '/Users/bobby/stocky'))
      .toBe('/Users/bobby/stocky/extension')
  })
})
