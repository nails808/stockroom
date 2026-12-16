import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { Library, sniffVideoContainer, videoContainerMatches } from './database'

const temporary: string[] = []
function tempDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'stocky-test-'))
  temporary.push(path)
  return path
}
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

function importFiles(library: Library, inputs: string[]): Promise<{ imported: number; skipped: number }> {
  return library.importFiles(inputs, crypto.randomUUID(), () => false, () => undefined).then(({ imported, skipped }) => ({ imported, skipped }))
}

describe('local library', () => {
  it('imports images, indexes tags and usage, and supports reversible trash', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const image = join(source, 'tile.png')
    await sharp({ create: { width: 12, height: 8, channels: 3, background: '#8aac54' } }).png().toFile(image)
    const library = new Library(root)
    try {
      expect(await importFiles(library, [image])).toEqual({ imported: 1, skipped: 0 })
      const listed = library.list({ search: 'tile', tag: '', type: 'image/png', used: '', folder: '', trash: false }).assets
      expect(listed).toHaveLength(1)
      expect(listed[0]?.width).toBe(12)
      const asset = listed[0]
      if (!asset) throw new Error('Expected imported asset')
      library.update({ id: asset.id, rating: 4, notes: 'A useful tile', tags: ['web', 'banner'] })
      expect(library.list({ search: 'useful', tag: 'web', type: '', used: '', folder: '', trash: false }).assets[0]?.rating).toBe(4)
      library.addUsage({ assetId: asset.id, client: 'Client', project: 'Launch', usedAt: '2026-12-16', note: '', commercial: false })
      expect(library.list({ search: '', tag: '', type: '', used: 'used', folder: '', trash: false }).assets).toHaveLength(1)
      const usage = library.usages(asset.id)[0]
      if (!usage) throw new Error('Expected usage record')
      library.updateUsage({ ...usage, client: 'Updated client', project: 'Updated project', usedAt: '2026-12-17', note: 'Updated' })
      expect(library.usages(asset.id)[0]?.client).toBe('Updated client')
      library.trash([asset.id])
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets).toHaveLength(0)
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: true }).assets).toHaveLength(1)
      library.restore([asset.id])
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets).toHaveLength(1)
      const original = join(root, asset.relativePath)
      library.trash([asset.id])
      library.purge([asset.id])
      expect(existsSync(original)).toBe(false)
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: true }).assets).toHaveLength(0)
    } finally { library.close() }
  })

  it('preserves nested folder structure and distinguishes same-name files', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    mkdirSync(join(source, 'one', 'nested'), { recursive: true })
    mkdirSync(join(source, 'two'), { recursive: true })
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#111111' } }).png().toBuffer()
    writeFileSync(join(source, 'one', 'nested', 'same.png'), png)
    writeFileSync(join(source, 'two', 'same.png'), png)
    const library = new Library(root)
    try {
      expect(await importFiles(library, [join(source, 'one'), join(source, 'two')])).toEqual({ imported: 2, skipped: 0 })
      const paths = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets.map(asset => asset.relativePath)
      expect(paths).toContain('one/nested/same.png')
      expect(paths).toContain('two/same.png')
      expect(library.duplicates()).toHaveLength(1)
    } finally { library.close() }
  })

  it('does not import symlinked files or directories', async () => {
    const source = tempDirectory()
    const outside = tempDirectory()
    const root = tempDirectory()
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).png().toBuffer()
    writeFileSync(join(outside, 'escape.png'), png)
    symlinkSync(join(outside, 'escape.png'), join(source, 'linked.png'))
    symlinkSync(outside, join(source, 'linked-folder'))
    const library = new Library(root)
    try {
      expect(await importFiles(library, [source])).toEqual({ imported: 0, skipped: 2 })
      expect(library.count()).toBe(0)
    } finally { library.close() }
  })

  it('rejects asset and thumbnail symlinks resolving outside the library', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const outside = tempDirectory()
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).png().toBuffer()
    mkdirSync(join(source, 'nested'))
    writeFileSync(join(source, 'nested', 'asset.png'), png)
    const library = new Library(root)
    try {
      expect(await importFiles(library, [join(source, 'nested')])).toEqual({ imported: 1, skipped: 0 })
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      if (!asset) throw new Error('Expected imported asset')
      const external = join(outside, 'external.png')
      writeFileSync(external, png)
      rmSync(join(root, 'nested'), { recursive: true })
      symlinkSync(outside, join(root, 'nested'))
      expect(() => library.imagePath(asset.id)).toThrow(/Invalid asset path/)

      const thumb = join(root, '.stocky', 'thumbs', `${asset.id}.jpg`)
      rmSync(thumb)
      symlinkSync(external, thumb)
      expect(() => library.thumbnailPath(asset.id)).toThrow(/Invalid thumbnail path/)
    } finally { library.close() }
  })

  it('preserves an existing collision and removes only its own failed copy', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const corrupt = join(source, 'broken.png')
    writeFileSync(corrupt, 'not a valid image')
    const original = join(root, 'broken.png')
    writeFileSync(original, 'pre-existing data')
    const library = new Library(root)
    try {
      expect(await importFiles(library, [corrupt])).toEqual({ imported: 0, skipped: 1 })
      expect(existsSync(join(root, 'broken (1).png'))).toBe(false)
      expect(await import('node:fs/promises').then(fs => fs.readFile(original, 'utf8'))).toBe('pre-existing data')
    } finally { library.close() }
  })

  it('imports real JPEG, PNG, WebP and GIF files with metadata and thumbnails', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const jpeg = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#654321' } }).jpeg().toBuffer()
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#123456' } }).png().toBuffer()
    const webp = await sharp({ create: { width: 5, height: 4, channels: 3, background: '#abcdef' } }).webp().toBuffer()
    writeFileSync(join(source, 'photo.jpg'), jpeg)
    writeFileSync(join(source, 'graphic.png'), png)
    writeFileSync(join(source, 'graphic.webp'), webp)
    writeFileSync(join(source, 'animation.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'))
    const library = new Library(root)
    try {
      const result = await library.importFiles([source], crypto.randomUUID(), () => false, () => undefined)
      expect(result).toMatchObject({ imported: 4, skipped: 0, failureCount: 0, failures: [] })
      const assets = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, limit: 10 }).assets
      expect(assets.map(asset => asset.mimeType).sort()).toEqual(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
      expect(assets.map(asset => [asset.width, asset.height])).toContainEqual([3, 2])
      for (const asset of assets) {
        expect(existsSync(join(root, asset.relativePath))).toBe(true)
        expect(existsSync(join(root, '.stocky', 'thumbs', `${asset.id}.jpg`))).toBe(true)
      }
    } finally { library.close() }
  })

  it('returns a useful invalid-image reason instead of silently skipping a corrupt file', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const corrupt = join(source, 'damaged.png')
    writeFileSync(corrupt, 'not image data')
    const library = new Library(root)
    try {
      const result = await library.importFiles([corrupt], crypto.randomUUID(), () => false, () => undefined)
      expect(result).toMatchObject({ imported: 0, skipped: 1, failureCount: 1 })
      expect(result.failures[0]).toMatchObject({ file: 'damaged.png', category: 'invalid-image' })
      expect(result.failures[0]?.reason).toMatch(/not a readable JPEG, PNG, WebP or GIF/)
      expect(library.count()).toBe(0)
      expect(existsSync(join(root, 'damaged.png'))).toBe(false)
    } finally { library.close() }
  })

  it('supports stable keyset pages beyond 500 records', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#908070' } }).png().toBuffer()
    const inputs: string[] = []
    for (let index = 0; index < 501; index++) {
      const file = join(source, `image-${index}.png`)
      writeFileSync(file, image)
      inputs.push(file)
    }
    const library = new Library(root)
    try {
      expect(await importFiles(library, inputs)).toEqual({ imported: 501, skipped: 0 })
      const first = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, limit: 200 })
      const second = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, limit: 200, cursor: first.nextCursor ?? undefined })
      const third = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, limit: 200, cursor: second.nextCursor ?? undefined })
      expect([first.assets.length, second.assets.length, third.assets.length]).toEqual([200, 200, 101])
      expect(new Set([...first.assets, ...second.assets, ...third.assets].map(asset => asset.id)).size).toBe(501)
    } finally { library.close() }
  })

  it('migrates folder membership and caches extracted colour palettes', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    mkdirSync(join(source, 'art'))
    const file = join(source, 'art', 'colour.png')
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#e04020' } }).png().toFile(file)
    const library = new Library(root)
    try {
      await importFiles(library, [join(source, 'art')])
      const folder = library.folders().find(item => item.name === 'art')
      expect(folder).toBeDefined()
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: 'art', trash: false }).assets[0]
      expect(asset).toBeDefined()
      if (!asset || !folder) throw new Error('Expected migrated folder and asset')
      expect((await library.palette(asset.id)).colours.length).toBeGreaterThan(0)
      expect(await library.palette(asset.id)).toEqual(await library.palette(asset.id))
      const leadColour = (await library.palette(asset.id)).colours[0]
      if (!leadColour) throw new Error('Expected palette colour')
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', paletteColor: leadColour, trash: false }).assets.map(item => item.id)).toContain(asset.id)
      const smart = library.createFolder({ name: 'Warm', filter: JSON.stringify({ op: 'AND', children: [{ field: 'rating', operator: 'gte', value: 3 }] }) })
      expect(smart.smart).toBe(true)
      expect(() => library.assignFolder(asset.id, smart.id)).toThrow(/smart folders/)
    } finally { library.close() }
  })

  it('evaluates nested AND/OR smart folder rules with bound values', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const file = join(source, 'blue.png')
    await sharp({ create: { width: 10, height: 10, channels: 3, background: '#2345ab' } }).png().toFile(file)
    const library = new Library(root)
    try {
      await importFiles(library, [file])
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      if (!asset) throw new Error('Expected imported asset')
      library.update({ id: asset.id, tags: ['blue'], rating: 4 })
      const filter = { op: 'AND', children: [{ op: 'OR', children: [{ field: 'tag', operator: 'equals', value: 'blue' }, { field: 'name', operator: 'contains', value: 'absent' }] }, { field: 'rating', operator: 'gte', value: 3 }] }
      const folder = library.createFolder({ name: 'Smart match', filter: JSON.stringify(filter) })
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, smartFolderId: folder.id }).assets.map(item => item.id)).toEqual([asset.id])
      const noMatch = library.createFolder({ name: 'No match', filter: JSON.stringify({ op: 'AND', children: [{ field: 'rating', operator: 'gte', value: 5 }] }) })
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, smartFolderId: noMatch.id }).assets).toHaveLength(0)
      const unused = library.createFolder({ name: 'Unused assets', filter: JSON.stringify({ op: 'AND', children: [{ field: 'used', operator: 'is', value: false }] }) })
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false, smartFolderId: unused.id }).assets).toHaveLength(1)
    } finally { library.close() }
  })

  it('supports nested virtual-folder membership and safe move previews', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    mkdirSync(join(source, 'Projects', 'Autumn'), { recursive: true })
    const file = join(source, 'Projects', 'Autumn', 'leaf.png')
    await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).png().toFile(file)
    const library = new Library(root)
    try {
      await importFiles(library, [join(source, 'Projects')])
      const tree = library.folders()
      const project = tree.find(folder => folder.name === 'Projects')
      const autumn = tree.find(folder => folder.name === 'Autumn')
      if (!project || !autumn) throw new Error('Expected nested folder structure')
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: '', folderId: autumn.id, trash: false }).assets[0]
      if (!asset) throw new Error('Expected nested folder membership')
      const extra = library.createFolder({ name: 'Collection' })
      library.assignFolder(asset.id, extra.id)
      expect(library.assetFolders(asset.id)).toContain(extra.id)
      library.unassignFolder(asset.id, extra.id)
      expect(library.assetFolders(asset.id)).not.toContain(extra.id)
      mkdirSync(join(root, 'Moved'))
      writeFileSync(join(root, 'Moved', 'leaf.png'), 'collision')
      const collision = library.moveAssets([asset.id], 'Moved', true)
      expect(collision.failed).toBe(1)
      expect(collision.collisions).toContain('Moved/leaf.png')
      rmSync(join(root, 'Moved', 'leaf.png'))
      const preview = library.moveAssets([asset.id], 'Moved', true)
      expect(preview.moved).toBe(0)
      expect(preview.preview[0]).toContain('leaf.png → Moved/leaf.png')
      expect(library.moveAssets([asset.id], 'Moved', false).moved).toBe(1)
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]?.relativePath).toBe('Moved/leaf.png')
      const movedFolder = library.folders().find(folder => folder.name === 'Moved')
      expect(movedFolder).toBeDefined()
      if (!movedFolder) throw new Error('Expected moved folder to be indexed')
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', folderId: movedFolder.id, trash: false }).assets[0]?.id).toBe(asset.id)
    } finally { library.close() }
  })

  it('migrates an existing schema-v1 asset catalogue without losing records', () => {
    const root = tempDirectory()
    mkdirSync(join(root, '.stocky'))
    const db = new Database(join(root, '.stocky', 'library.sqlite'))
    db.exec(`CREATE TABLE assets (id INTEGER PRIMARY KEY,name TEXT NOT NULL,relative_path TEXT NOT NULL UNIQUE,mime_type TEXT NOT NULL,size INTEGER NOT NULL,width INTEGER,height INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,rating INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',hash TEXT NOT NULL,trashed_at TEXT);
      CREATE TABLE tags(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE);
      CREATE TABLE asset_tags(asset_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,PRIMARY KEY(asset_id,tag_id));
      CREATE TABLE usages(id INTEGER PRIMARY KEY,asset_id INTEGER NOT NULL,client TEXT NOT NULL,project TEXT NOT NULL,used_at TEXT NOT NULL,note TEXT NOT NULL DEFAULT '');
      INSERT INTO assets(id,name,relative_path,mime_type,size,hash) VALUES(7,'legacy.png','legacy/legacy.png','image/png',12,'hash');
      INSERT INTO tags(id,name) VALUES(3,'legacy-tag');
      INSERT INTO asset_tags(asset_id,tag_id) VALUES(7,3);
      INSERT INTO usages(id,asset_id,client,project,used_at,note) VALUES(5,7,'Old client','Old project','2025-02-03','Legacy note');
      PRAGMA user_version=1;`)
    db.close()
    const library = new Library(root)
    try {
      const folder = library.folders().find(item => item.name === 'legacy')
      expect(folder).toBeDefined()
      if (!folder) throw new Error('Expected migrated folder')
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', folderId: folder.id, trash: false }).assets[0]?.id).toBe(7)
      const migrated = library.list({ search: '', tag: 'legacy-tag', type: '', used: 'used', folder: '', trash: false }).assets[0]
      expect(migrated?.tags).toEqual(['legacy-tag'])
      expect(library.usages(7)[0]?.note).toBe('Legacy note')
    } finally { library.close() }
  })

  it('streams imports, reports progress, and stops cleanly when cancelled', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#aa3311' } }).png().toBuffer()
    const files: string[] = []
    for (let index = 0; index < 12; index++) {
      const path = join(source, `file-${index}.png`)
      writeFileSync(path, image)
      files.push(path)
    }
    const library = new Library(root)
    try {
      let cancelled = false
      const progress: number[] = []
      const result = await library.importFiles(files, crypto.randomUUID(), () => cancelled, state => {
        progress.push(state.imported)
        cancelled = state.imported >= 3
      })
      expect(result).toMatchObject({ imported: 3, skipped: 0, cancelled: true, failureCount: 0, failures: [] })
      expect(progress).toContain(3)
      expect(library.count()).toBe(3)
    } finally { library.close() }
  })

  it('imports a flat batch of at least 20,000 explicitly selected files', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#334455' } }).png().toBuffer()
    const fileCount = 20_001
    const files: string[] = new Array(fileCount)
    for (let index = 0; index < fileCount; index++) {
      const path = join(source, `file-${index.toString().padStart(5, '0')}.png`)
      writeFileSync(path, image)
      files[index] = path
    }
    const library = new Library(root)
    try {
      const result = await library.importFiles(files, crypto.randomUUID(), () => false, () => undefined)
      expect(result).toMatchObject({ imported: fileCount, skipped: 0, failureCount: 0, failures: [] })
      expect(library.count()).toBe(fileCount)
    } finally { library.close() }
  }, 120_000)

  it('imports at least 20,000 files from a selected folder without counting directories against the batch', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const batch = join(source, 'batch')
    mkdirSync(batch)
    const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#334455' } }).png().toBuffer()
    for (let index = 0; index < 20_000; index++) {
      writeFileSync(join(batch, `file-${index.toString().padStart(5, '0')}.png`), image)
    }
    const library = new Library(root)
    try {
      const result = await library.importFiles([batch], crypto.randomUUID(), () => false, () => undefined)
      expect(result).toMatchObject({ imported: 20_000, skipped: 0, failureCount: 0, failures: [] })
      expect(library.count()).toBe(20_000)
    } finally { library.close() }
  }, 120_000)

  it('reports unsupported selected files and bounds retained failure details', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const files: string[] = []
    for (let index = 0; index < 120; index++) {
      const file = join(source, `document-${index}.txt`)
      writeFileSync(file, 'text')
      files.push(file)
    }
    const library = new Library(root)
    try {
      const result = await library.importFiles(files, crypto.randomUUID(), () => false, () => undefined)
      expect(result).toMatchObject({ imported: 0, skipped: 120, failureCount: 120 })
      expect(result.failures).toHaveLength(100)
      expect(result.failures[0]).toMatchObject({ file: 'document-0.txt', category: 'unsupported' })
      expect(result.failures[0]?.reason).toMatch(/Choose a JPEG, PNG, WebP, GIF, MP4, MOV, WebM, MKV or AVI/)
    } finally { library.close() }
  })

  it('requires explicit permanent-delete confirmation and rolls back staged files on database failure', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const path = join(source, 'keep.png')
    await sharp({ create: { width: 2, height: 2, channels: 3, background: '#aabbcc' } }).png().toFile(path)
    const library = new Library(root)
    try {
      await importFiles(library, [path])
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      if (!asset) throw new Error('Expected asset')
      const original = join(root, asset.relativePath)
      expect(() => library.trashPermanently([asset.id], false)).toThrow(/confirmation/)
      const db = (library as unknown as { db: Database.Database }).db
      db.exec(`CREATE TRIGGER prevent_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'injected delete failure'); END`)
      expect(() => library.trashPermanently([asset.id], true)).toThrow()
      expect(existsSync(original)).toBe(true)
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets).toHaveLength(1)
      db.exec('DROP TRIGGER prevent_asset_delete')
      library.trashPermanently([asset.id], true)
      expect(existsSync(original)).toBe(false)
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets).toHaveLength(0)
    } finally { library.close() }
  })

  it('supports favourites filtering, smart-folder rules and toggling', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    const image = join(source, 'fav.png')
    const other = join(source, 'plain.png')
    await sharp({ create: { width: 6, height: 6, channels: 3, background: '#aa3366' } }).png().toFile(image)
    await sharp({ create: { width: 6, height: 6, channels: 3, background: '#3366aa' } }).png().toFile(other)
    const library = new Library(root)
    try {
      await importFiles(library, [image, other])
      const asset = library.list({ search: 'fav', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      if (!asset) throw new Error('Expected asset')
      expect(asset.favourite).toBe(false)
      expect(asset.duration).toBeNull()
      library.update({ id: asset.id, favourite: true })
      const favourites = library.list({ search: '', tag: '', type: '', used: '', favourite: true, folder: '', trash: false }).assets
      expect(favourites.map(item => item.id)).toEqual([asset.id])
      expect(favourites[0]?.favourite).toBe(true)
      const smart = library.createFolder({ name: 'Favs', filter: JSON.stringify({ op: 'AND', children: [{ field: 'favourite', operator: 'is', value: true }] }) })
      expect(library.list({ search: '', tag: '', type: '', used: '', folder: '', smartFolderId: smart.id, trash: false }).assets).toHaveLength(1)
      library.update({ id: asset.id, favourite: false })
      expect(library.list({ search: '', tag: '', type: '', used: '', favourite: true, folder: '', trash: false }).assets).toHaveLength(0)
    } finally { library.close() }
  })

  it('imports videos, records renderer-captured metadata and poster, and filters by kind', async () => {
    const source = tempDirectory()
    const root = tempDirectory()
    // Minimal MP4-family header (ftyp box) — container validation only.
    const clip = join(source, 'clip.mp4')
    const header = Buffer.alloc(32)
    header.writeUInt32BE(24, 0); header.write('ftypisom', 4, 'ascii')
    writeFileSync(clip, header)
    const fake = join(source, 'fake.mp4')
    writeFileSync(fake, Buffer.from('not a video at all........'))
    const image = join(source, 'still.png')
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#226644' } }).png().toFile(image)
    const library = new Library(root)
    try {
      const result = await library.importFiles([clip, fake, image], crypto.randomUUID(), () => false, () => undefined)
      expect(result.imported).toBe(2)
      expect(result.failures[0]?.category).toBe('invalid-video')
      const videos = library.list({ search: '', tag: '', type: 'video', used: '', folder: '', trash: false }).assets
      expect(videos).toHaveLength(1)
      expect(videos[0]?.mimeType).toBe('video/mp4')
      expect(videos[0]?.duration).toBeNull()
      expect(library.list({ search: '', tag: '', type: 'image', used: '', folder: '', trash: false }).assets).toHaveLength(1)
      const video = videos[0]
      if (!video) throw new Error('Expected video asset')
      // No poster yet: palette is empty, not an error.
      expect((await library.palette(video.id)).colours).toEqual([])
      const poster = await sharp({ create: { width: 64, height: 36, channels: 3, background: '#cc2222' } }).jpeg().toBuffer()
      await library.setVideoMetadata({ id: video.id, width: 1920, height: 1080, duration: 12.5, posterJpegBase64: poster.toString('base64') })
      const updated = library.list({ search: 'clip', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      expect(updated?.width).toBe(1920)
      expect(updated?.duration).toBe(12.5)
      expect(existsSync(library.thumbnailPath(video.id))).toBe(true)
      expect((await library.palette(video.id)).colours.length).toBeGreaterThan(0)
      library.update({ id: video.id, favourite: true, tags: ['hero'] })
      expect(library.list({ search: '', tag: 'hero', type: 'video', used: '', favourite: true, folder: '', trash: false }).assets).toHaveLength(1)
      await expect(library.setVideoMetadata({ id: video.id, width: -1, height: null, duration: null })).resolves.toBeUndefined()
    } finally { library.close() }
  })

  it('sniffs video containers by magic bytes', () => {
    const mp4 = Buffer.alloc(16); mp4.write('ftyp', 4, 'ascii')
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])
    const avi = Buffer.alloc(16); avi.write('RIFF', 0, 'ascii'); avi.write('AVI ', 8, 'ascii')
    expect(sniffVideoContainer(mp4)).toBe('mp4')
    expect(sniffVideoContainer(webm)).toBe('webm')
    expect(sniffVideoContainer(avi)).toBe('avi')
    expect(sniffVideoContainer(Buffer.from('hello world.....'))).toBeNull()
    expect(videoContainerMatches('.mov', mp4)).toBe(true)
    expect(videoContainerMatches('.mkv', webm)).toBe(true)
    expect(videoContainerMatches('.mp4', webm)).toBe(false)
  })

  it('migrates a schema-v3 catalogue to v5 with favourite, duration and licence defaults', () => {
    const root = tempDirectory()
    mkdirSync(join(root, '.stocky'))
    const db = new Database(join(root, '.stocky', 'library.sqlite'))
    db.exec(`CREATE TABLE assets (id INTEGER PRIMARY KEY,name TEXT NOT NULL,relative_path TEXT NOT NULL UNIQUE,mime_type TEXT NOT NULL,size INTEGER NOT NULL,width INTEGER,height INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,rating INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',hash TEXT NOT NULL,trashed_at TEXT);
      INSERT INTO assets(id,name,relative_path,mime_type,size,hash) VALUES(9,'old.png','old.png','image/png',12,'hash');
      PRAGMA user_version=3;`)
    db.close()
    const library = new Library(root)
    try {
      const asset = library.list({ search: '', tag: '', type: '', used: '', folder: '', trash: false }).assets[0]
      expect(asset?.id).toBe(9)
      expect(asset?.favourite).toBe(false)
      expect(asset?.duration).toBeNull()
      const check = new Database(join(root, '.stocky', 'library.sqlite'), { readonly: true })
      expect(Number(check.pragma('user_version', { simple: true }))).toBe(6)
      check.close()
    } finally { library.close() }
  })
})
