import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, safeStorage, screen, shell, systemPreferences, type IpcMainInvokeEvent } from 'electron'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Server } from 'node:http'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { Library, catalogueToCsv } from './database'
import { WatchFolderManager, type WatchFolderConfig } from './watch'
import { describeImage, suggestTags } from './ai'
import { BRIDGE_PORT, startBridge, type BridgeSaveRequest } from './bridge'
import { extensionFolderPath } from './extension-folder'
import { exportAssets } from './export'
import { assertPermanentTrashAllowed, encryptSecret, validateAiEndpoint } from './settings-security'
import { GUMROAD_PRODUCT_URL, LicenceManager, REVALIDATE_INTERVAL_MS, machineIdFromUuid, parseMacMachineUuid, type StoredLicence } from './licence'
import { buildApplicationMenuTemplate } from './menu'
import { licenceTypes, type AssetUpdate, type BulkUpdate, type ImportProgress, type LicenceType, type ListQuery, type Usage } from '../shared/types'

protocol.registerSchemesAsPrivileged([{ scheme: 'stocky', privileges: { secure: true, standard: true, supportFetchAPI: true, stream: true } }])
let library: Library | null = null
let windowRef: BrowserWindow | null = null
let appQuitting = false
const importJobs = new Map<string, { cancelled: boolean }>()
const moveApprovals = new Map<string, { ids: number[]; destination: string; expiresAt: number }>()
const preferencesPath = (): string => join(app.getPath('userData'), 'stocky-preferences.json')
const secretPath = (): string => join(app.getPath('userData'), 'stockroom-ai-secret.bin')
const licencePath = (): string => join(app.getPath('userData'), 'stockroom-licence.bin')
const machineIdPath = (): string => join(app.getPath('userData'), 'stockroom-machine-id')
function currentMachineId(): string {
  if (process.platform === 'darwin') {
    try {
      const uuid = parseMacMachineUuid(execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 }))
      if (uuid) return machineIdFromUuid(uuid)
    } catch { /* fall through to the stored random id */ }
  }
  try {
    const existing = readFileSync(machineIdPath(), 'utf8').trim()
    if (/^[0-9a-f-]{36}$/i.test(existing)) return machineIdFromUuid(existing)
  } catch { /* create below */ }
  const created = randomUUID()
  writeFileSync(machineIdPath(), created, { encoding: 'utf8', mode: 0o600 })
  return machineIdFromUuid(created)
}
const licence = new LicenceManager({
  machineId: currentMachineId(),
  isPackaged: app.isPackaged,
  devSerial: process.env.STOCKROOM_DEV_SERIAL,
  storage: {
    load(): StoredLicence | null {
      try {
        if (!safeStorage.isEncryptionAvailable() || !existsSync(licencePath())) return null
        const value: unknown = JSON.parse(safeStorage.decryptString(readFileSync(licencePath())))
        if (!isRecord(value) || typeof value.serial !== 'string' || typeof value.machineId !== 'string'
          || typeof value.activatedAt !== 'string' || typeof value.lastValidatedAt !== 'string') return null
        return value as StoredLicence
      } catch { return null }
    },
    save(state: StoredLicence): void {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure licence storage is unavailable on this computer')
      writeFileSync(licencePath(), safeStorage.encryptString(JSON.stringify(state)), { mode: 0o600 })
    },
    clear(): void {
      try { unlinkSync(licencePath()) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not remove the stored licence') }
    },
  },
})
const requireLicence = (): void => { if (!licence.isLicensed()) throw new Error('Activate Stockroom with your serial to continue') }
type Preferences = { libraryRoot?: string; theme?: 'light' | 'dark' | 'system'; deleteOnTrash?: boolean; aiEnabled?: boolean; aiEndpoint?: string; aiModel?: string; aiAutoApplyTags?: boolean; bridgeEnabled?: boolean; bridgeToken?: string; watchFolders?: WatchFolderConfig[] }
function loadPreferences(): Preferences {
  try {
    const value: unknown = JSON.parse(readFileSync(preferencesPath(), 'utf8'))
    if (!isRecord(value)) throw new Error('Invalid preferences')
    return value as Preferences
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return {}
    throw new Error('Could not read Stockroom preferences')
  }
}
function saveLibraryRoot(root: string): void {
  writeFileSync(preferencesPath(), JSON.stringify({ ...loadPreferences(), libraryRoot: root }), { encoding: 'utf8', mode: 0o600 })
}
function loadLibraryRoot(): string | null {
  try {
    const value = loadPreferences()
    if (typeof value.libraryRoot !== 'string') return null
    const root = resolve(value.libraryRoot)
    return existsSync(root) ? root : null
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null
    throw new Error('Could not read Stockroom preferences')
  }
}
const requireLibrary = (): Library => { if (!library) throw new Error('Choose or create a library first'); return library }
const watchManager = new WatchFolderManager({
  getLibrary: () => library,
  isLicensed: () => licence.isLicensed(),
  onImported: () => { if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send('assets:changed') },
})
function loadWatchFolders(): WatchFolderConfig[] {
  const raw = loadPreferences().watchFolders
  if (!Array.isArray(raw)) return []
  return raw.filter((f): f is WatchFolderConfig => isRecord(f) && typeof f.path === 'string' && f.path.length > 0 && f.path.length <= 4096)
    .map(f => ({ path: resolve(f.path), enabled: f.enabled !== false })).slice(0, 50)
}
function saveWatchFolders(folders: WatchFolderConfig[]): void {
  writeFileSync(preferencesPath(), JSON.stringify({ ...loadPreferences(), watchFolders: folders }), { encoding: 'utf8', mode: 0o600 })
  watchManager.setFolders(folders)
}
// Chrome-extension bridge: loopback only, token-protected, off by default.
// The token is generated once, stored in preferences (0600) and shown in
// Settings for pasting into the extension's options page.
function bridgeToken(): string {
  const prefs = loadPreferences()
  if (typeof prefs.bridgeToken === 'string' && prefs.bridgeToken.length >= 32) return prefs.bridgeToken
  const token = randomBytes(24).toString('hex')
  writeFileSync(preferencesPath(), JSON.stringify({ ...prefs, bridgeToken: token }), { encoding: 'utf8', mode: 0o600 })
  return token
}
let bridgeServer: Server | null = null
async function syncBridge(): Promise<void> {
  const enabled = loadPreferences().bridgeEnabled === true
  if (enabled && !bridgeServer) {
    try {
      const started = await startBridge({
        getToken: () => bridgeToken(),
        isEnabled: () => loadPreferences().bridgeEnabled === true,
        onSave: saveFromBridge,
      })
      bridgeServer = started.server
    } catch (error) {
      console.error('Stockroom bridge could not start:', error instanceof Error ? error.message : error)
    }
  } else if (!enabled && bridgeServer) {
    const server = bridgeServer
    bridgeServer = null
    await new Promise<void>(resolvePromise => server.close(() => resolvePromise()))
  }
}
async function saveFromBridge(request: BridgeSaveRequest): Promise<{ message: string }> {
  requireLicence()
  const lib = requireLibrary()
  const hash = createHash('sha256').update(request.imageBytes).digest('hex')
  const existingId = lib.findIdByHash(hash)
  if (existingId !== null) {
    return { message: 'Already in your Stockroom library — nothing imported.' }
  }
  const stem = (request.title || 'web-image').replace(/[^a-z0-9 _-]+/gi, '').trim().slice(0, 80) || 'web-image'
  const dir = mkdtempSync(join(tmpdir(), 'stockroom-bridge-'))
  const tempPath = join(dir, `${stem}${request.extension}`)
  try {
    writeFileSync(tempPath, request.imageBytes)
    const result = await lib.importFiles([tempPath], randomUUID(), () => false, () => undefined)
    if (result.imported !== 1) {
      throw new Error(result.failures[0]?.reason ?? 'Stockroom could not import that image')
    }
    const id = lib.findIdByHash(hash)
    if (id !== null) {
      lib.update({
        id,
        ...(request.pageUrl ? { sourceUrl: request.pageUrl } : {}),
        ...(request.title ? { notes: `Saved from ${request.title}` } : {}),
      })
    }
    if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send('assets:changed')
    return { message: 'Saved to Stockroom.' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame
  if (!windowRef || event.sender !== windowRef.webContents || !frame || frame !== windowRef.webContents.mainFrame) throw new Error('Untrusted IPC sender')
  const url = frame.url
  const expected = process.env.ELECTRON_RENDERER_URL
  if (expected) {
    if (new URL(url).origin !== new URL(expected).origin) throw new Error('Untrusted IPC sender')
  } else if (!url.startsWith('file://') || !url.endsWith('/renderer/index.html')) throw new Error('Untrusted IPC sender')
}
const validId = (value: unknown): number => { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid asset identifier'); return value }
const validIds = (value: unknown): number[] => { if (!Array.isArray(value) || value.length > 1000) throw new Error('Invalid asset selection'); return value.map(validId) }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const validQuery = (value: unknown): ListQuery => {
  if (!isRecord(value)) throw new Error('Invalid search')
  const str = (key: string): string => typeof value[key] === 'string' ? (value[key] as string).slice(0, 300) : ''
  const size = (key: string): number | undefined => typeof value[key] === 'number' && Number.isFinite(value[key]) ? Math.max(0, Math.min(10_000_000_000, value[key] as number)) : undefined
  const id = (key: string): number | undefined => typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && (value[key] as number) > 0 ? value[key] as number : undefined
  const licenceType = licenceTypes.includes(value.licenceType as LicenceType) ? value.licenceType as LicenceType : ''
  return { search: str('search'), tag: str('tag'), type: str('type'), used: str('used'), favourite: value.favourite === true, folder: str('folder'), folderId: id('folderId'), smartFolderId: id('smartFolderId'), paletteColor: str('paletteColor'), paletteTolerance: size('paletteTolerance'), trash: value.trash === true, dateFrom: str('dateFrom'), dateTo: str('dateTo'), minSize: size('minSize'), maxSize: size('maxSize'), cursor: id('cursor'), limit: id('limit'), licenceType, licenceExpiry: value.licenceExpiry === 'expired' || value.licenceExpiry === 'expiring' ? value.licenceExpiry : '', licenceExpiringDays: size('licenceExpiringDays'), semantic: value.semantic === true, sort: value.sort === 'mostUsed' || value.sort === 'leastUsed' ? value.sort : 'newest', minUsageCount: size('minUsageCount') }
}

let creatingWindow: Promise<void> | null = null
/** Open Settings in the renderer, recreating/focusing the window if needed. */
async function openSettingsFromMenu(): Promise<void> {
  if (!windowRef || windowRef.isDestroyed()) {
    creatingWindow ??= makeWindow().finally(() => { creatingWindow = null })
    await creatingWindow
  }
  if (!windowRef || windowRef.isDestroyed()) return
  if (windowRef.isMinimized()) windowRef.restore()
  windowRef.show()
  windowRef.focus()
  windowRef.webContents.send('settings:open')
}
function installApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenuTemplate({
    isMac: process.platform === 'darwin',
    appName: app.getName() || 'Stockroom',
    onOpenSettings: () => { void openSettingsFromMenu() },
  })))
}

async function makeWindow(): Promise<void> {
  const isMac = process.platform === 'darwin'
  windowRef = new BrowserWindow({
    width: 1480, height: 940, minWidth: 820, minHeight: 600, title: 'Stockroom',
    // Native macOS chrome: traffic lights inset into the toolbar and a
    // vibrancy (translucent) sidebar, Finder/Photos style.
    ...(isMac ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
    } : { backgroundColor: '#ffffff' }),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  })
  if (isMac) {
    // Respect the macOS system accent colour in the renderer (--accent).
    const applyAccent = (): void => {
      try {
        const hex = systemPreferences.getAccentColor()
        if (/^[0-9a-fA-F]{6,8}$/.test(hex)) {
          void windowRef?.webContents.executeJavaScript(
            `document.documentElement.style.setProperty('--accent', '#${hex.slice(0, 6)}')`,
          ).catch(() => undefined)
        }
      } catch { /* accent colour unavailable; CSS fallback applies */ }
    }
    windowRef.webContents.on('did-finish-load', applyAccent)
    systemPreferences.on('accent-color-changed', applyAccent)
    nativeTheme.on('updated', applyAccent)
    // Native context menu for text fields / selections.
    windowRef.webContents.on('context-menu', (_event, params) => {
      const items: Electron.MenuItemConstructorOptions[] = []
      if (params.isEditable) {
        items.push(
          { role: 'cut', enabled: params.editFlags.canCut },
          { role: 'copy', enabled: params.editFlags.canCopy },
          { role: 'paste', enabled: params.editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll', enabled: params.editFlags.canSelectAll },
        )
      } else if (params.selectionText) {
        items.push({ role: 'copy' })
      }
      if (items.length > 0 && windowRef) Menu.buildFromTemplate(items).popup({ window: windowRef })
    })
  }
  windowRef.on('closed', () => { windowRef = null })
  windowRef.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url); return { action: 'deny' } })
  windowRef.webContents.on('will-navigate', (event, url) => { if (!url.startsWith('http://localhost:') && !url.startsWith('file://')) event.preventDefault() })
  installApplicationMenu()
  if (process.env.ELECTRON_RENDERER_URL) await windowRef.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await windowRef.loadFile(join(__dirname, '../renderer/index.html'))
}

async function showSplashThenMain(): Promise<void> {
  const artworkPath = app.isPackaged
    ? join(process.resourcesPath, 'resources', 'splash.webp')
    : join(app.getAppPath(), 'resources', 'splash.webp')
  const artwork = readFileSync(artworkPath).toString('base64')
  const version = app.getVersion()
  const { width: workAreaWidth, height: workAreaHeight } = screen.getPrimaryDisplay().workAreaSize
  const scale = Math.min(1, workAreaWidth / 900, workAreaHeight / 760)
  const splashWidth = Math.floor(900 * scale)
  const splashHeight = Math.floor(760 * scale)
  const versionStripHeight = Math.floor(85 * scale)
  const splashHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}
body{display:flex;flex-direction:column;background:#F5EFE2;font-family:system-ui,-apple-system,sans-serif;color:#2D004C}
img{display:block;width:100%;height:calc(100% - ${versionStripHeight}px);object-fit:cover}
footer{height:${versionStripHeight}px;flex:none;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:500}
</style></head><body><img src="data:image/webp;base64,${artwork}" alt="">
<footer>Version ${version}</footer></body></html>`
  const splash = new BrowserWindow({
    width: splashWidth,
    height: splashHeight,
    resizable: false,
    frame: false,
    center: true,
    show: false,
    backgroundColor: '#F5EFE2',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  })
  let mayClose = false
  let displayTimer: ReturnType<typeof setTimeout> | undefined
  let safetyTimer: ReturnType<typeof setTimeout> | undefined
  let resolveSplash: (() => void) | undefined
  let splashShown = false
  const splashFinished = new Promise<void>(resolvePromise => { resolveSplash = resolvePromise })
  const finishSplash = (): void => {
    if (!resolveSplash) return
    if (displayTimer) clearTimeout(displayTimer)
    if (safetyTimer) clearTimeout(safetyTimer)
    resolveSplash()
    resolveSplash = undefined
  }
  const showSplash = (): void => {
    if (resolveSplash === undefined || splash.isDestroyed() || appQuitting) {
      finishSplash()
      return
    }
    if (splashShown) return
    splashShown = true
    if (safetyTimer) clearTimeout(safetyTimer)
    if (!splash.isVisible()) splash.show()
    safetyTimer = undefined
    displayTimer = setTimeout(() => {
      mayClose = true
      if (!splash.isDestroyed()) splash.close()
      finishSplash()
    }, 5000)
  }
  splash.on('close', event => {
    if (!mayClose && !appQuitting) event.preventDefault()
  })
  splash.once('closed', finishSplash)
  splash.once('ready-to-show', showSplash)
  safetyTimer = setTimeout(showSplash, 10_000)
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml)}`).catch(error => {
    console.error('Could not load the Stockroom splash artwork:', error)
    showSplash()
  })
  await splashFinished
  if (!appQuitting) await makeWindow()
}

app.whenReady().then(async () => {
  protocol.handle('stocky', async request => {
    try {
      const url = new URL(request.url)
      if (url.hostname === 'thumb') {
        const id = validId(Number(url.pathname.slice(1)))
        const path = requireLibrary().thumbnailPath(id)
        return net.fetch(pathToFileURL(path).toString())
      }
      if (url.hostname === 'original') {
        // Serve originals ourselves so HTML5 video gets HTTP Range support
        // (seeking, metadata preload) instead of whole-file downloads.
        const file = requireLibrary().assetFile(validId(Number(url.pathname.slice(1))))
        const range = request.headers.get('range')
        const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
        if (match && (match[1] || match[2])) {
          const start = match[1] ? Number(match[1]) : Math.max(0, file.size - Number(match[2]))
          const end = match[1] && match[2] ? Math.min(file.size - 1, Number(match[2])) : file.size - 1
          if (start > end || start >= file.size) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.size}` } })
          }
          return new Response(Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream, {
            status: 206,
            headers: {
              'Content-Type': file.mimeType, 'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${file.size}`, 'Accept-Ranges': 'bytes',
            },
          })
        }
        return new Response(Readable.toWeb(createReadStream(file.path)) as ReadableStream, {
          headers: { 'Content-Type': file.mimeType, 'Content-Length': String(file.size), 'Accept-Ranges': 'bytes' },
        })
      }
      return new Response('Not found', { status: 404 })
    } catch { return new Response('Asset unavailable', { status: 404 }) }
  })
  ipcMain.handle('licence:status', event => { assertTrustedSender(event); return licence.status() })
  ipcMain.handle('licence:activate', async (event, serial: unknown) => {
    assertTrustedSender(event)
    if (typeof serial !== 'string' || serial.length > 200) throw new Error('Enter the serial from your Gumroad purchase email.')
    return licence.activate(serial)
  })
  ipcMain.handle('licence:deactivate', async event => { assertTrustedSender(event); return licence.deactivate() })
  ipcMain.handle('licence:open-purchase', async event => { assertTrustedSender(event); await shell.openExternal(GUMROAD_PRODUCT_URL) })
  licence.onChange(status => {
    if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send('licence:changed', status)
    if (status.state === 'active' || status.state === 'offline-grace') watchManager.setFolders(loadWatchFolders())
  })
  void licence.refresh()
  setInterval(() => { void licence.refresh() }, REVALIDATE_INTERVAL_MS).unref()
  ipcMain.handle('library:choose', async event => {
    assertTrustedSender(event); requireLicence()
    const result = await dialog.showOpenDialog(windowRef!, { title: 'Choose your asset directory', properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    const root = resolve(result.filePaths[0])
    // Validate before persisting or closing the current library: the folder
    // must exist and be writable (catalogue + thumbnails live inside it).
    // Nothing is moved or deleted when the directory changes.
    let isDirectory = false
    try { isDirectory = statSync(root).isDirectory() } catch { isDirectory = false }
    if (!isDirectory) throw new Error('That folder could not be found. Choose an existing folder for your assets.')
    try { accessSync(root, constants.W_OK) }
    catch { throw new Error('Stockroom cannot write to that folder. Choose a folder you can write to.') }
    if (library && library.root === root) return { root: library.root, count: library.count() }
    let next: Library
    try { next = new Library(root) }
    catch (error) { throw new Error(error instanceof Error ? error.message : 'That folder could not be opened as a Stockroom directory.') }
    saveLibraryRoot(next.root)
    library?.close(); library = next
    watchManager.setFolders(loadWatchFolders())
    return { root: library.root, count: library.count() }
  })
  ipcMain.handle('library:current', event => { assertTrustedSender(event); requireLicence(); return library ? { root: library.root, count: library.count() } : null })
  ipcMain.handle('assets:list', (event, input: unknown) => { assertTrustedSender(event); requireLicence(); return requireLibrary().list(validQuery(input)) })
  ipcMain.handle('assets:palette', async (event, id: unknown) => { assertTrustedSender(event); requireLicence(); return requireLibrary().palette(validId(id)) })
  ipcMain.handle('assets:describe', async (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || input.consent !== true) throw new Error('Explicit consent is required before sharing an image')
    const id = validId(input.id)
    if (requireLibrary().assetFile(id).mimeType.startsWith('video/')) throw new Error('AI descriptions are available for images, not videos')
    const settings = loadPreferences()
    if (settings.aiEnabled !== true) throw new Error('AI is disabled in settings')
    if (!safeStorage.isEncryptionAvailable() || !existsSync(secretPath())) throw new Error('Secure AI credentials are unavailable')
    let secret: string
    try { secret = safeStorage.decryptString(readFileSync(secretPath())) } catch { throw new Error('Stored AI credential could not be decrypted') }
    const description = await describeImage({ enabled: true, endpoint: settings.aiEndpoint ?? '', model: settings.aiModel ?? '', secret }, requireLibrary().imagePath(id), true)
    // Persist so description search and alt-text export can use it.
    requireLibrary().update({ id, aiDescription: description })
    return description
  })
  ipcMain.handle('assets:suggest-tags', async (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || input.consent !== true) throw new Error('Explicit consent is required before sharing an image')
    const id = validId(input.id)
    if (requireLibrary().assetFile(id).mimeType.startsWith('video/')) throw new Error('AI tag suggestions are available for images, not videos')
    const settings = loadPreferences()
    if (settings.aiEnabled !== true) throw new Error('AI is disabled in settings')
    if (!safeStorage.isEncryptionAvailable() || !existsSync(secretPath())) throw new Error('Secure AI credentials are unavailable')
    let secret: string
    try { secret = safeStorage.decryptString(readFileSync(secretPath())) } catch { throw new Error('Stored AI credential could not be decrypted') }
    return suggestTags({ enabled: true, endpoint: settings.aiEndpoint ?? '', model: settings.aiModel ?? '', secret }, requireLibrary().imagePath(id), true)
  })
  ipcMain.handle('assets:export', async (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid export request')
    const ids = validIds(input.ids)
    if (!ids.length) throw new Error('Select at least one asset to export')
    const format = input.format === 'png' || input.format === 'webp' ? input.format : 'jpeg'
    const altTextMode = input.altTextMode === 'sidecar' || input.altTextMode === 'filename' || input.altTextMode === 'both' ? input.altTextMode : 'none'
    const maxDimension = typeof input.maxDimension === 'number' && Number.isFinite(input.maxDimension) ? Math.max(0, Math.min(20_000, Math.floor(input.maxDimension))) : 0
    const quality = typeof input.quality === 'number' && Number.isFinite(input.quality) ? Math.max(1, Math.min(100, Math.round(input.quality))) : 82
    const items = requireLibrary().exportItems(ids)
    if (!items.length) throw new Error('None of the selected assets can be exported')
    const result = await dialog.showOpenDialog(windowRef!, {
      title: `Export ${items.length} asset${items.length === 1 ? '' : 's'} to folder`,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    return exportAssets(items, resolve(result.filePaths[0]), { format, maxDimension, quality, altTextMode }, progress => {
      if (!event.sender.isDestroyed()) event.sender.send('assets:export:progress', progress)
    })
  })
  ipcMain.handle('assets:move', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || typeof input.destination !== 'string' || input.destination.length > 2048 || !Array.isArray(input.ids)) throw new Error('Invalid move request')
    const ids = validIds(input.ids).sort((a, b) => a - b)
    const previewOnly = input.previewOnly === true
    if (previewOnly) {
      const result = requireLibrary().moveAssets(ids, input.destination, true)
      if (result.failed === 0 && result.collisions.length === 0) {
        const now = Date.now()
        for (const [key, value] of moveApprovals) if (value.expiresAt < now) moveApprovals.delete(key)
        while (moveApprovals.size >= 500) {
          const first = moveApprovals.keys().next().value
          if (first === undefined) break
          moveApprovals.delete(first)
        }
        const approvalToken = randomUUID()
        moveApprovals.set(approvalToken, { ids, destination: input.destination, expiresAt: now + 120_000 })
        return { ...result, approvalToken }
      }
      return result
    }
    const token = input.approvalToken
    if (typeof token !== 'string') throw new Error('Preview and approve the move before executing it')
    const approval = moveApprovals.get(token)
    moveApprovals.delete(token)
    if (!approval || approval.expiresAt < Date.now() || approval.destination !== input.destination || approval.ids.join(',') !== ids.join(',')) {
      throw new Error('Move approval expired or does not match this selection')
    }
    return requireLibrary().moveAssets(ids, input.destination, false)
  })
  ipcMain.handle('folders:list', event => { assertTrustedSender(event); requireLicence(); return requireLibrary().folders() })
  ipcMain.handle('folders:create', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || typeof input.name !== 'string') throw new Error('Invalid folder')
    return requireLibrary().createFolder({ name: input.name, ...(typeof input.parentId === 'number' ? { parentId: validId(input.parentId) } : {}), ...(typeof input.filter === 'string' ? { filter: input.filter } : {}) })
  })
  ipcMain.handle('folders:update-smart', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || typeof input.name !== 'string' || typeof input.filter !== 'string') throw new Error('Invalid smart folder')
    requireLibrary().updateSmartFolder(validId(input.id), input.name, input.filter)
  })
  ipcMain.handle('folders:assign', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid folder assignment')
    requireLibrary().assignFolder(validId(input.assetId), validId(input.folderId))
  })
  ipcMain.handle('folders:unassign', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid folder assignment')
    requireLibrary().unassignFolder(validId(input.assetId), validId(input.folderId))
  })
  ipcMain.handle('folders:asset', (event, id: unknown) => { assertTrustedSender(event); requireLicence(); return requireLibrary().assetFolders(validId(id)) })
  ipcMain.handle('folders:remove', (event, id: unknown) => { assertTrustedSender(event); requireLicence(); requireLibrary().removeFolder(validId(id)) })
  ipcMain.handle('settings:get', event => {
    assertTrustedSender(event)
    const settings = loadPreferences()
    return { theme: settings.theme ?? 'system', deleteOnTrash: settings.deleteOnTrash === true, aiEnabled: settings.aiEnabled === true,
      aiEndpoint: settings.aiEndpoint ?? '', aiModel: settings.aiModel ?? '', hasAiSecret: existsSync(secretPath()),
      aiAutoApplyTags: settings.aiAutoApplyTags === true, bridgeEnabled: settings.bridgeEnabled === true,
      bridgeToken: bridgeToken(), bridgePort: BRIDGE_PORT }
  })
  ipcMain.handle('settings:update', (event, input: unknown) => {
    assertTrustedSender(event)
    if (!isRecord(input)) throw new Error('Invalid settings')
    const old = loadPreferences()
    const next: Preferences = { ...old }
    if (input.theme === 'light' || input.theme === 'dark' || input.theme === 'system') next.theme = input.theme
    if (typeof input.deleteOnTrash === 'boolean') next.deleteOnTrash = input.deleteOnTrash
    if (typeof input.aiEnabled === 'boolean') next.aiEnabled = input.aiEnabled
    if (typeof input.aiEndpoint === 'string') {
      const endpoint = input.aiEndpoint.trim()
      if (endpoint) {
        validateAiEndpoint(endpoint)
      }
      next.aiEndpoint = endpoint.slice(0, 2048)
    }
    if (typeof input.aiModel === 'string') next.aiModel = input.aiModel.trim().slice(0, 160)
    if (typeof input.aiAutoApplyTags === 'boolean') next.aiAutoApplyTags = input.aiAutoApplyTags
    if (typeof input.bridgeEnabled === 'boolean') next.bridgeEnabled = input.bridgeEnabled
    if (next.aiEnabled && (!next.aiEndpoint || !next.aiModel || !existsSync(secretPath()) || !safeStorage.isEncryptionAvailable())) throw new Error('Set an endpoint, model and securely stored secret before enabling AI')
    writeFileSync(preferencesPath(), JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
    void syncBridge()
  })
  ipcMain.handle('settings:bridge-token', event => {
    assertTrustedSender(event)
    const token = randomBytes(24).toString('hex')
    writeFileSync(preferencesPath(), JSON.stringify({ ...loadPreferences(), bridgeToken: token }), { encoding: 'utf8', mode: 0o600 })
    return token
  })
  ipcMain.handle('settings:open-extension-folder', async event => {
    assertTrustedSender(event)
    const folder = extensionFolderPath(app.isPackaged, process.resourcesPath, app.getAppPath())
    if (!existsSync(join(folder, 'manifest.json'))) throw new Error('The bundled extension folder could not be found')
    const error = await shell.openPath(folder)
    if (error) throw new Error(error)
    return folder
  })
  ipcMain.handle('settings:set-secret-file', async event => {
    assertTrustedSender(event)
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable; the key was not saved')
    const result = await dialog.showOpenDialog(windowRef!, { title: 'Select a text file containing an API secret', properties: ['openFile'] })
    if (result.canceled || !result.filePaths[0]) return false
    if (statSync(result.filePaths[0]).size > 16_384) throw new Error('Secret file must be at most 16 KB')
    const secret = readFileSync(result.filePaths[0], 'utf8')
    writeFileSync(secretPath(), encryptSecret(secret, safeStorage), { mode: 0o600 })
    return true
  })
  ipcMain.handle('settings:clear-secret', event => {
    assertTrustedSender(event)
    try { unlinkSync(secretPath()) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not remove the stored AI credential') }
    const preferences = loadPreferences()
    if (preferences.aiEnabled) {
      preferences.aiEnabled = false
      writeFileSync(preferencesPath(), JSON.stringify(preferences), { encoding: 'utf8', mode: 0o600 })
    }
  })
  ipcMain.handle('assets:import', async (event, input: unknown, rawJobId: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (typeof rawJobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(rawJobId) || importJobs.has(rawJobId)) throw new Error('Invalid import job')
    const job = { cancelled: false }
    importJobs.set(rawJobId, job)
    let paths: string[]
    try {
      if (Array.isArray(input)) {
        if (input.length === 0) throw new Error('No files were selected. Choose image or video files or drop files from Finder.')
        if (input.length > 100_000) throw new Error('An import can contain at most 100,000 selected paths.')
        if (!input.every(p => typeof p === 'string' && p.length > 0 && p.length <= 4096)) throw new Error('Invalid import paths')
        paths = input as string[]
      } else {
        const mode = await dialog.showMessageBox(windowRef!, {
          type: 'question',
          title: 'Import assets',
          message: 'What would you like to import?',
          buttons: ['Image / video files', 'A folder', 'Cancel'],
          cancelId: 2,
          defaultId: 0,
          noLink: true,
        })
        if (mode.response === 2) return { imported: 0, skipped: 0, cancelled: false, failureCount: 0, failures: [] }
        const result = mode.response === 1
          ? await dialog.showOpenDialog(windowRef!, { title: 'Choose a folder to import', properties: ['openDirectory'] })
          : await dialog.showOpenDialog(windowRef!, {
            title: 'Choose image or video files to import',
            properties: ['openFile', 'multiSelections'],
            filters: [
              { name: 'Images and videos', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'] },
              { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] },
              { name: 'Videos', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'] },
            ],
          })
        if (result.canceled) return { imported: 0, skipped: 0, cancelled: false, failureCount: 0, failures: [] }
        paths = result.filePaths
        if (paths.length === 0) throw new Error('No files were selected. Choose image or video files or a folder to import.')
      }
      return await requireLibrary().importFiles(paths, rawJobId, () => job.cancelled, (progress: ImportProgress) => {
        if (!event.sender.isDestroyed()) event.sender.send('assets:import:progress', progress)
      })
    } finally {
      importJobs.delete(rawJobId)
    }
  })
  ipcMain.handle('assets:import:cancel', (event, jobId: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (typeof jobId !== 'string') throw new Error('Invalid import job')
    const job = importJobs.get(jobId)
    if (job) job.cancelled = true
  })
  ipcMain.handle('assets:update', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid asset update')
    const update: AssetUpdate = { id: validId(input.id) }
    if (typeof input.rating === 'number') update.rating = input.rating
    if (typeof input.favourite === 'boolean') update.favourite = input.favourite
    if (typeof input.notes === 'string') update.notes = input.notes
    if (typeof input.sourceUrl === 'string') update.sourceUrl = input.sourceUrl
    if (Array.isArray(input.tags) && input.tags.every(t => typeof t === 'string')) update.tags = input.tags as string[]
    if (typeof input.licenceProvider === 'string') update.licenceProvider = input.licenceProvider
    if (input.licenceType === '' || licenceTypes.includes(input.licenceType as LicenceType)) update.licenceType = input.licenceType as LicenceType | ''
    if (input.licenceExpiry === null || typeof input.licenceExpiry === 'string') update.licenceExpiry = input.licenceExpiry
    if (typeof input.licenceProof === 'string') update.licenceProof = input.licenceProof
    if (typeof input.licenceProofPath === 'string') update.licenceProofPath = input.licenceProofPath
    requireLibrary().update(update)
  })
  ipcMain.handle('assets:set-video-metadata', async (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid video metadata')
    const num = (key: string): number | null => typeof input[key] === 'number' && Number.isFinite(input[key]) ? input[key] as number : null
    await requireLibrary().setVideoMetadata({
      id: validId(input.id), width: num('width'), height: num('height'), duration: num('duration'),
      ...(typeof input.posterJpegBase64 === 'string' ? { posterJpegBase64: input.posterJpegBase64 } : {}),
    })
  })
  ipcMain.handle('assets:trash', (event, ids: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (loadPreferences().deleteOnTrash === true) throw new Error('Delete-on-trash is enabled; confirm permanent deletion before proceeding')
    requireLibrary().trash(validIds(ids))
  })
  ipcMain.handle('assets:trash-permanent', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid permanent delete request')
    assertPermanentTrashAllowed(loadPreferences().deleteOnTrash === true, input.confirmed === true)
    requireLibrary().trashPermanently(validIds(input.ids), true)
  })
  ipcMain.handle('assets:restore', (event, ids: unknown) => { assertTrustedSender(event); requireLicence(); requireLibrary().restore(validIds(ids)) })
  ipcMain.handle('assets:purge', (event, ids: unknown) => { assertTrustedSender(event); requireLicence(); requireLibrary().purge(validIds(ids)) })
  ipcMain.handle('assets:duplicates', event => { assertTrustedSender(event); requireLicence(); return requireLibrary().duplicates() })
  ipcMain.handle('assets:usages', (event, id: unknown) => { assertTrustedSender(event); requireLicence(); return requireLibrary().usages(validId(id)) })
  ipcMain.handle('assets:addUsage', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid usage entry')
    const text = (key: string, max: number): string => { const value = input[key]; if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${key}`); return value }
    const entry: Omit<Usage, 'id'> & { assetId: number } = { assetId: validId(input.assetId), client: text('client', 120), project: text('project', 120), usedAt: text('usedAt', 40), note: text('note', 2000), commercial: input.commercial === true }
    if (Number.isNaN(Date.parse(entry.usedAt))) throw new Error('Invalid date')
    return requireLibrary().addUsage(entry)
  })
  ipcMain.handle('assets:deleteUsage', (event, id: unknown) => { assertTrustedSender(event); requireLicence(); requireLibrary().deleteUsage(validId(id)) })
  ipcMain.handle('assets:updateUsage', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid usage entry')
    const text = (key: string, max: number): string => { const value = input[key]; if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${key}`); return value }
    const entry: Usage = { id: validId(input.id), client: text('client', 120), project: text('project', 120), usedAt: text('usedAt', 40), note: text('note', 2000), commercial: input.commercial === true }
    return requireLibrary().updateUsage(entry)
  })
  ipcMain.handle('assets:bulk-update', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input)) throw new Error('Invalid bulk update')
    const tags = (key: string): string[] | undefined =>
      Array.isArray(input[key]) && (input[key] as unknown[]).length <= 100 && (input[key] as unknown[]).every(t => typeof t === 'string') ? input[key] as string[] : undefined
    const bulk: BulkUpdate = { ids: validIds(input.ids) }
    const addTags = tags('addTags'); if (addTags) bulk.addTags = addTags
    const removeTags = tags('removeTags'); if (removeTags) bulk.removeTags = removeTags
    if (typeof input.rating === 'number') bulk.rating = input.rating
    if (typeof input.favourite === 'boolean') bulk.favourite = input.favourite
    if (input.folderId !== undefined) bulk.folderId = validId(input.folderId)
    return requireLibrary().bulkUpdate(bulk)
  })
  ipcMain.handle('assets:licence-summary', event => { assertTrustedSender(event); requireLicence(); return requireLibrary().licenceSummary() })
  ipcMain.handle('watch:list', event => { assertTrustedSender(event); requireLicence(); return watchManager.list() })
  ipcMain.handle('watch:add', async event => {
    assertTrustedSender(event); requireLicence()
    const result = await dialog.showOpenDialog(windowRef!, { title: 'Choose a folder to watch for new assets', properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    const path = resolve(result.filePaths[0])
    const folders = loadWatchFolders()
    if (!folders.some(folder => folder.path === path)) folders.push({ path, enabled: true })
    saveWatchFolders(folders)
    return watchManager.list()
  })
  ipcMain.handle('watch:remove', (event, path: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (typeof path !== 'string') throw new Error('Invalid watch folder')
    saveWatchFolders(loadWatchFolders().filter(folder => folder.path !== resolve(path)))
    return watchManager.list()
  })
  ipcMain.handle('watch:set-enabled', (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (!isRecord(input) || typeof input.path !== 'string' || typeof input.enabled !== 'boolean') throw new Error('Invalid watch folder')
    const path = resolve(input.path)
    saveWatchFolders(loadWatchFolders().map(folder => folder.path === path ? { ...folder, enabled: input.enabled as boolean } : folder))
    return watchManager.list()
  })
  ipcMain.handle('backup:export', async (event, format: unknown) => {
    assertTrustedSender(event); requireLicence()
    if (format !== 'json' && format !== 'csv') throw new Error('Export format must be JSON or CSV')
    const catalogue = requireLibrary().exportCatalogue()
    const result = await dialog.showSaveDialog(windowRef!, {
      title: 'Export catalogue metadata',
      defaultPath: `stockroom-catalogue.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    })
    if (result.canceled || !result.filePath) return null
    writeFileSync(result.filePath, format === 'json' ? JSON.stringify(catalogue, null, 2) : catalogueToCsv(catalogue), 'utf8')
    return result.filePath
  })
  ipcMain.handle('backup:import', async (event, input: unknown) => {
    assertTrustedSender(event); requireLicence()
    const dryRun = isRecord(input) && input.dryRun === true
    const result = await dialog.showOpenDialog(windowRef!, {
      title: dryRun ? 'Choose a catalogue export to preview' : 'Choose a catalogue export to merge in',
      properties: ['openFile'], filters: [{ name: 'Stockroom catalogue JSON', extensions: ['json'] }],
    })
    if (result.canceled || !result.filePaths[0]) return null
    if (statSync(result.filePaths[0]).size > 64 * 1024 * 1024) throw new Error('Catalogue export is larger than 64 MB')
    let data: unknown
    try { data = JSON.parse(readFileSync(result.filePaths[0], 'utf8')) } catch { throw new Error('That file is not valid JSON') }
    return requireLibrary().importCatalogue(data, dryRun)
  })
  try {
    const savedRoot = loadLibraryRoot()
    if (savedRoot) library = new Library(savedRoot)
    watchManager.setFolders(loadWatchFolders())
    void syncBridge()
  } catch (error) {
    dialog.showErrorBox('Stockroom library could not be opened', error instanceof Error ? error.message : 'Review your library folder and try again.')
  }
  await showSplashThenMain()
})
app.on('window-all-closed', () => {
  // On macOS the app (and its menu) stays alive with no window; keep the
  // library/watchers running so Settings from the menu can reopen cleanly.
  if (process.platform === 'darwin') return
  watchManager.close(); bridgeServer?.close(); bridgeServer = null; library?.close(); library = null; app.quit()
})
app.on('before-quit', () => {
  appQuitting = true
})
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void makeWindow() })
