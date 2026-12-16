import { join } from 'node:path'

/**
 * Where the bundled "Save to Stockroom" browser extension lives.
 * Packaged: electron-builder extraResources copies extension/ into the app
 * bundle's Resources folder (Stockroom.app/Contents/Resources/extension).
 * Dev: the extension/ folder in the project root.
 */
export function extensionFolderPath(isPackaged: boolean, resourcesPath: string, appPath: string): string {
  return isPackaged ? join(resourcesPath, 'extension') : join(appPath, 'extension')
}
