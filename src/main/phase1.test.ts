import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { Library, catalogueToCsv, colourDistance, paletteMatches } from './database'
import { WatchFolderManager } from './watch'
import type { ListQuery } from '../shared/types'

const temporary: string[] = []
function tempDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'stocky-phase1-'))
  temporary.push(path)
  return path
}
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

const query = (patch: Partial<ListQuery> = {}): ListQuery => ({ search: '', tag: '', type: '', used: '', folder: '', trash: false, ...patch })
const day = (offset: number): string => {
  const date = new Date(); date.setDate(date.getDate() + offset)
  return date.toLocaleDateString('en-CA')
}
async function makeImage(dir: string, name: string, colour: string): Promise<string> {
  const path = join(dir, name)
  await sharp({ create: { width: 16, height: 12, channels: 3, background: colour } }).png().toFile(path)
  return path
}
async function libraryWithImages(colours: string[]): Promise<{ library: Library; root: string; ids: number[] }> {
  const source = tempDirectory(); const root = tempDirectory()
  const files: string[] = []
  for (const [index, colour] of colours.entries()) files.push(await makeImage(source, `img${index}.png`, colour))
  const library = new Library(root)
  await library.importFiles(files, crypto.randomUUID(), () => false, () => undefined)
  const ids = library.list(query()).assets.map(a => a.id).sort((a, b) => a - b)
  return { library, root, ids }
}

describe('schema v5 licence tracking', () => {
  it('migrates a v4 catalogue to v5 with licence defaults and refuses newer schemas', () => {
    const root = tempDirectory()
    mkdirSync(join(root, '.stocky'))
    const db = new Database(join(root, '.stocky', 'library.sqlite'))
    db.exec(`CREATE TABLE assets (id INTEGER PRIMARY KEY,name TEXT NOT NULL,relative_path TEXT NOT NULL UNIQUE,mime_type TEXT NOT NULL,size INTEGER NOT NULL,width INTEGER,height INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,rating INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',hash TEXT NOT NULL,trashed_at TEXT,favourite INTEGER NOT NULL DEFAULT 0,duration REAL);
      CREATE TABLE usages (id INTEGER PRIMARY KEY,asset_id INTEGER NOT NULL,client TEXT NOT NULL,project TEXT NOT NULL,used_at TEXT NOT NULL,note TEXT NOT NULL DEFAULT '');
      INSERT INTO assets(id,name,relative_path,mime_type,size,hash) VALUES(3,'old.png','old.png','image/png',12,'abc');
      PRAGMA user_version=4;`)
    db.close()
    const library = new Library(root)
    try {
      const asset = library.list(query()).assets[0]
      expect(asset?.licenceType).toBe('')
      expect(asset?.licenceProvider).toBe('')
      expect(asset?.licenceExpiry).toBeNull()
      expect(asset?.usageCount).toBe(0)
      const check = new Database(join(root, '.stocky', 'library.sqlite'), { readonly: true })
      expect(Number(check.pragma('user_version', { simple: true }))).toBe(6)
      check.close()
    } finally { library.close() }
    const newer = tempDirectory()
    mkdirSync(join(newer, '.stocky'))
    const db2 = new Database(join(newer, '.stocky', 'library.sqlite'))
    db2.exec('PRAGMA user_version=7;'); db2.close()
    expect(() => new Library(newer)).toThrow(/newer version/)
  })

  it('stores licence fields, validates them, and filters by type/expiry', async () => {
    const { library, ids } = await libraryWithImages(['#aa0000', '#00aa00', '#0000aa'])
    try {
      const [expired, soon, later] = ids as [number, number, number]
      library.update({ id: expired, licenceProvider: 'Getty', licenceType: 'editorial', licenceExpiry: day(-1), licenceProof: 'INV-1', licenceProofPath: '/tmp/licence.pdf' })
      library.update({ id: soon, licenceProvider: 'Unsplash', licenceType: 'free', licenceExpiry: day(10) })
      library.update({ id: later, licenceType: 'premium', licenceExpiry: day(90) })
      const stored = library.list(query({ search: 'img0' })).assets[0]
      expect(stored?.licenceProvider).toBe('Getty')
      expect(stored?.licenceProof).toBe('INV-1')
      expect(stored?.licenceProofPath).toBe('/tmp/licence.pdf')
      expect(library.list(query({ licenceType: 'editorial' })).assets.map(a => a.id)).toEqual([expired])
      expect(library.list(query({ licenceExpiry: 'expired' })).assets.map(a => a.id)).toEqual([expired])
      expect(library.list(query({ licenceExpiry: 'expiring', licenceExpiringDays: 30 })).assets.map(a => a.id)).toEqual([soon])
      expect(library.list(query({ licenceExpiry: 'expiring', licenceExpiringDays: 120 })).assets.map(a => a.id).sort()).toEqual([soon, later].sort())
      expect(library.licenceSummary()).toEqual({ expired: 1, expiringSoon: 1, editorialCommercial: 0 })
      expect(() => library.update({ id: soon, licenceExpiry: '2026-02-30' })).toThrow(/YYYY-MM-DD/)
      expect(() => library.update({ id: soon, licenceType: 'bogus' as never })).toThrow(/Licence type/)
      library.update({ id: soon, licenceExpiry: null })
      expect(library.list(query({ search: 'img1' })).assets[0]?.licenceExpiry).toBeNull()
    } finally { library.close() }
  })

  it('supports licence and usage-count smart-folder rules', async () => {
    const { library, ids } = await libraryWithImages(['#aa0000', '#00aa00'])
    try {
      const [a, b] = ids as [number, number]
      library.update({ id: a, licenceType: 'editorial', licenceProvider: 'Wire Photos', licenceExpiry: day(-2) })
      library.update({ id: b, licenceType: 'free', licenceExpiry: day(5) })
      library.addUsage({ assetId: b, client: 'C', project: 'P', usedAt: day(0), note: '', commercial: false })
      library.addUsage({ assetId: b, client: 'C', project: 'Q', usedAt: day(0), note: '', commercial: false })
      const smart = (filter: unknown): number[] => {
        const folder = library.createFolder({ name: `s${Math.random()}`, filter: JSON.stringify(filter) })
        return library.list(query({ smartFolderId: folder.id })).assets.map(x => x.id)
      }
      expect(smart({ op: 'AND', children: [{ field: 'licenceType', operator: 'equals', value: 'editorial' }] })).toEqual([a])
      expect(smart({ op: 'AND', children: [{ field: 'licenceProvider', operator: 'contains', value: 'Wire' }] })).toEqual([a])
      expect(smart({ op: 'AND', children: [{ field: 'licenceExpired', operator: 'is', value: true }] })).toEqual([a])
      expect(smart({ op: 'AND', children: [{ field: 'licenceExpiringDays', operator: 'lte', value: 30 }] })).toEqual([b])
      expect(smart({ op: 'AND', children: [{ field: 'usageCount', operator: 'gte', value: 2 }] })).toEqual([b])
      expect(() => library.createFolder({ name: 'bad', filter: JSON.stringify({ op: 'AND', children: [{ field: 'licenceType', operator: 'equals', value: 'bogus' }] }) })).toThrow()
    } finally { library.close() }
  })
})

describe('usage warnings and frequently-used assets', () => {
  it('warns on editorial/expired commercial use without blocking, and sorts by usage', async () => {
    const { library, ids } = await libraryWithImages(['#aa0000', '#00aa00', '#0000aa'])
    try {
      const [editorial, expired, plain] = ids as [number, number, number]
      library.update({ id: editorial, licenceType: 'editorial' })
      library.update({ id: expired, licenceType: 'premium', licenceExpiry: day(-1) })
      expect(library.addUsage({ assetId: editorial, client: 'Ad', project: 'Campaign', usedAt: day(0), note: '', commercial: true }).warning).toMatch(/editorial-only/)
      expect(library.addUsage({ assetId: editorial, client: 'News', project: 'Story', usedAt: day(0), note: '', commercial: false }).warning).toBeNull()
      expect(library.addUsage({ assetId: expired, client: 'Ad', project: 'Campaign', usedAt: day(0), note: '', commercial: true }).warning).toMatch(/expired/)
      expect(library.addUsage({ assetId: plain, client: 'Ad', project: 'Campaign', usedAt: day(0), note: '', commercial: true }).warning).toBeNull()
      expect(library.licenceSummary().editorialCommercial).toBe(1)
      const usage = library.usages(editorial).find(u => u.commercial)
      expect(usage?.commercial).toBe(true)
      if (!usage) throw new Error('usage missing')
      expect(library.updateUsage({ ...usage, commercial: false }).warning).toBeNull()
      expect(library.licenceSummary().editorialCommercial).toBe(0)
      const mostUsed = library.list(query({ sort: 'mostUsed' })).assets
      expect(mostUsed[0]?.id).toBe(editorial)
      expect(mostUsed[0]?.usageCount).toBe(2)
      expect(library.list(query({ minUsageCount: 2 })).assets.map(a => a.id)).toEqual([editorial])
    } finally { library.close() }
  })
})

describe('bulk operations', () => {
  it('bulk tags, rates, favourites and adds to a collection in one transaction', async () => {
    const { library, ids } = await libraryWithImages(['#aa0000', '#00aa00', '#0000aa'])
    try {
      const folder = library.createFolder({ name: 'Campaign' })
      expect(library.bulkUpdate({ ids: [...ids, 99999], addTags: ['hero', ' hero '], rating: 4, favourite: true, folderId: folder.id })).toEqual({ updated: 3 })
      const all = library.list(query({ tag: 'hero', favourite: true, folderId: folder.id })).assets
      expect(all).toHaveLength(3)
      expect(all.every(a => a.rating === 4)).toBe(true)
      library.bulkUpdate({ ids: ids.slice(0, 2), removeTags: ['hero'], favourite: false })
      expect(library.list(query({ tag: 'hero' })).assets).toHaveLength(1)
      expect(library.list(query({ favourite: true })).assets).toHaveLength(1)
      expect(() => library.bulkUpdate({ ids, rating: 9 })).toThrow(/Rating/)
      const smart = library.createFolder({ name: 'Smart', filter: JSON.stringify({ op: 'AND', children: [{ field: 'name', operator: 'contains', value: 'img' }] }) })
      expect(() => library.bulkUpdate({ ids, folderId: smart.id })).toThrow(/smart/)
    } finally { library.close() }
  })
})

describe('colour tolerance matching', () => {
  it('matches similar colours within a Lab tolerance and exact colours at zero', async () => {
    expect(colourDistance('#ff0000', '#ff0000')).toBe(0)
    expect(colourDistance('#ff0000', '#e02020')).toBeLessThan(colourDistance('#ff0000', '#0000ff'))
    expect(paletteMatches(['#e02020'], '#ff0000', 0)).toBe(false)
    expect(paletteMatches(['#e02020'], '#ff0000', 30)).toBe(true)
    expect(paletteMatches(['#0000ff'], '#ff0000', 30)).toBe(false)
    const { library, ids } = await libraryWithImages(['#e02020', '#2020e0'])
    try {
      for (const id of ids) await library.palette(id)
      const exact = library.list(query({ paletteColor: '#ff0000', paletteTolerance: 0 })).assets
      const similar = library.list(query({ paletteColor: '#ff0000', paletteTolerance: 40 })).assets
      expect(similar.map(a => a.name)).toEqual(['img0.png'])
      expect(exact.length).toBeLessThanOrEqual(1)
    } finally { library.close() }
  })
})

describe('watch folders', () => {
  it('imports new files, dedupes by hash, skips unsupported and library-internal files, tolerates missing folders', async () => {
    const root = tempDirectory(); const watched = tempDirectory()
    const library = new Library(root)
    const imported: number[] = []
    const manager = new WatchFolderManager({
      getLibrary: () => library, isLicensed: () => true,
      onImported: result => imported.push(result.imported), debounceMs: 5,
    })
    try {
      const first = await makeImage(watched, 'new.png', '#123456')
      writeFileSync(join(watched, 'notes.txt'), 'not an image')
      manager.setFolders([{ path: watched, enabled: true }, { path: join(watched, 'missing'), enabled: true }], false)
      expect(manager.list().find(f => f.path.endsWith('missing'))?.exists).toBe(false)
      const scan = await manager.scanFolder(watched)
      expect(scan?.imported).toBe(1)
      expect(library.count()).toBe(1)
      // Same content again (copy under a new name) is deduped by hash.
      const copy = await makeImage(watched, 'copy.png', '#123456')
      manager.queuePath(copy)
      await manager.flush()
      expect(library.count()).toBe(1)
      // A genuinely new file arriving via a queued fs event imports.
      const second = await makeImage(watched, 'second.png', '#654321')
      manager.queuePath(second)
      manager.queuePath(join(watched, 'notes.txt'))
      await manager.flush()
      expect(library.count()).toBe(2)
      expect(imported.length).toBeGreaterThan(0)
      // Files inside the library itself are never re-imported.
      const inside = library.list(query()).assets[0]
      if (!inside) throw new Error('asset missing')
      manager.queuePath(join(root, inside.relativePath))
      await manager.flush()
      expect(library.count()).toBe(2)
      expect(existsSync(first)).toBe(true)
    } finally { manager.close(); library.close() }
  })

  it('does not import while unlicensed', async () => {
    const root = tempDirectory(); const watched = tempDirectory()
    const library = new Library(root)
    const manager = new WatchFolderManager({ getLibrary: () => library, isLicensed: () => false, onImported: () => undefined, debounceMs: 5 })
    try {
      await makeImage(watched, 'new.png', '#123456')
      expect(await manager.scanFolder(watched)).toBeNull()
      expect(library.count()).toBe(0)
    } finally { manager.close(); library.close() }
  })
})

describe('catalogue backup export/import', () => {
  it('round-trips metadata by hash, merges additively, and dry-run writes nothing', async () => {
    const { library, ids } = await libraryWithImages(['#aa0000', '#00aa00'])
    try {
      const [a] = ids as [number, number]
      library.update({ id: a, rating: 5, tags: ['hero'], licenceProvider: 'Getty', licenceType: 'editorial', licenceExpiry: day(20), licenceProof: 'INV-9' })
      library.addUsage({ assetId: a, client: 'News', project: 'Story', usedAt: day(0), note: '', commercial: false })
      const folder = library.createFolder({ name: 'Picks' })
      library.assignFolder(a, folder.id)
      const exported = library.exportCatalogue()
      expect(exported.assets).toHaveLength(2)
      expect(exported.assets.find(x => x.id === a)?.licenceProof).toBe('INV-9')
      const csv = catalogueToCsv(exported)
      expect(csv.split('\n')[0]).toContain('licenceType')
      expect(csv).toContain('editorial')
      // Wipe local metadata, then preview + merge it back.
      library.update({ id: a, rating: 0, tags: [], licenceProvider: '', licenceType: '', licenceExpiry: null, licenceProof: '' })
      expect(library.importCatalogue(exported, true)).toEqual({ dryRun: true, matched: 2, updated: 0, unmatched: 0, skipped: 0 })
      expect(library.list(query({ search: 'img0' })).assets[0]?.rating).toBe(0)
      expect(library.importCatalogue(exported, false)).toEqual({ dryRun: false, matched: 2, updated: 2, unmatched: 0, skipped: 0 })
      const restored = library.list(query({ search: 'img0' })).assets[0]
      expect(restored?.rating).toBe(5)
      expect(restored?.tags).toContain('hero')
      expect(restored?.licenceType).toBe('editorial')
      // Re-importing does not duplicate usages.
      library.importCatalogue(exported, false)
      expect(library.usages(a)).toHaveLength(1)
      // Unmatched assets are reported, never created; garbage is refused.
      const foreign = { ...exported, assets: exported.assets.map(x => ({ ...x, hash: 'f'.repeat(64), relativePath: 'elsewhere.png' })) }
      expect(library.importCatalogue(foreign, false).unmatched).toBe(2)
      expect(library.count()).toBe(2)
      expect(() => library.importCatalogue({ app: 'other' }, false)).toThrow(/not a Stockroom/)
      expect(() => library.importCatalogue('nope', true)).toThrow(/not a Stockroom/)
    } finally { library.close() }
  })
})
