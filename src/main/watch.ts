import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { hashFile, isSupportedFileName, type Library } from './database'
import type { ImportResult, WatchFolder } from '../shared/types'

export type WatchFolderConfig = { path: string; enabled: boolean }
type Options = {
  getLibrary: () => Library | null
  isLicensed: () => boolean
  onImported: (result: ImportResult) => void
  debounceMs?: number
}
const maxScanEntries = 20_000

/**
 * Watches user-chosen folders and auto-imports new supported image/video
 * files through the normal Library.importFiles pipeline. Files whose
 * SHA-256 hash already exists in the catalogue are skipped (dedupe), as are
 * files inside the library itself (which would otherwise loop). Missing
 * folders are tolerated: they report exists=false and are retried on a
 * slow poll, on config change, and on restart.
 */
export class WatchFolderManager {
  private folders: WatchFolderConfig[] = []
  private watchers = new Map<string, FSWatcher>()
  private pending = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private importing = false
  constructor(private readonly options: Options) {}
  list(): WatchFolder[] {
    return this.folders.map(folder => ({ ...folder, exists: existsSync(folder.path) }))
  }
  /** Replace config, (re)start watchers, and scan enabled folders for files not yet catalogued. */
  setFolders(folders: WatchFolderConfig[], scan = true): void {
    this.folders = folders.map(folder => ({ path: resolve(folder.path), enabled: folder.enabled }))
    this.restartWatchers()
    if (scan) for (const folder of this.folders) if (folder.enabled) void this.scanFolder(folder.path)
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.restartWatchers(), 30_000)
      this.pollTimer.unref?.()
    }
  }
  close(): void {
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    if (this.timer) clearTimeout(this.timer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }
  private restartWatchers(): void {
    const wanted = new Set(this.folders.filter(f => f.enabled && existsSync(f.path)).map(f => f.path))
    for (const [path, watcher] of this.watchers) {
      if (!wanted.has(path)) { watcher.close(); this.watchers.delete(path) }
    }
    for (const path of wanted) {
      if (this.watchers.has(path)) continue
      try {
        const watcher = watch(path, { recursive: true }, (_event, filename) => {
          if (filename) this.queuePath(join(path, filename.toString()))
          else void this.scanFolder(path)
        })
        watcher.on('error', () => { watcher.close(); this.watchers.delete(path) })
        this.watchers.set(path, watcher)
      } catch { /* folder vanished or cannot be watched; poll retries */ }
    }
  }
  /** Queue one changed path (also the entry point tests use instead of real fs events). */
  queuePath(path: string): void {
    if (!isSupportedFileName(path)) return
    this.pending.add(resolve(path))
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.flush() }, this.options.debounceMs ?? 750)
    this.timer.unref?.()
  }
  async flush(): Promise<void> {
    this.timer = null
    if (this.importing) return
    const paths = [...this.pending]
    this.pending.clear()
    if (paths.length) await this.importNew(paths)
    if (this.pending.size) await this.flush()
  }
  /** Recursively collect supported files under a folder and import the uncatalogued ones. */
  async scanFolder(folder: string): Promise<ImportResult | null> {
    if (!existsSync(folder)) return null
    const found: string[] = []
    let visited = 0
    const walk = (dir: string): void => {
      if (visited > maxScanEntries) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        visited++
        if (visited > maxScanEntries) return
        if (entry.name === '.stocky' || entry.isSymbolicLink()) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.isFile() && isSupportedFileName(entry.name)) found.push(path)
      }
    }
    walk(folder)
    return this.importNew(found)
  }
  private async importNew(paths: string[]): Promise<ImportResult | null> {
    const library = this.options.getLibrary()
    if (!library || !this.options.isLicensed()) return null
    if (this.importing) { paths.forEach(path => this.pending.add(path)); return null }
    this.importing = true
    try {
      const fresh: string[] = []
      const seenHashes = new Set<string>()
      for (const path of paths) {
        try {
          const info = lstatSync(path)
          if (!info.isFile() || info.isSymbolicLink()) continue
        } catch { continue }
        if (path === library.root || path.startsWith(`${library.root}${sep}`)) continue
        if (!isSupportedFileName(path)) continue
        let hash: string
        try { hash = await hashFile(path) } catch { continue }
        if (seenHashes.has(hash) || library.hasHash(hash)) continue
        seenHashes.add(hash)
        fresh.push(path)
      }
      if (!fresh.length) return null
      const result = await library.importFiles(fresh, randomUUID(), () => false, () => undefined)
      if (result.imported > 0) this.options.onImported(result)
      return result
    } finally {
      this.importing = false
      if (this.pending.size && !this.timer) {
        this.timer = setTimeout(() => { this.timer = null; void this.flush() }, this.options.debounceMs ?? 750)
        this.timer.unref?.()
      }
    }
  }
}
