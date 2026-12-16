import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, openSync, readSync, closeSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { copyFile, opendir } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import sharp from 'sharp'
import { rankDocuments } from './search'
import { licenceTypes, type Asset, type AssetUpdate, type AssetPage, type BulkUpdate, type CatalogueExport, type CatalogueImportReport, type DuplicateGroup, type Folder, type ImportFailure, type ImportFailureCategory, type ImportResult, type LicenceSummary, type LicenceType, type ListQuery, type SmartGroup, type SmartRule, type Usage } from '../shared/types'

const supportedImages = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif'])
export const supportedVideos = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi'])
const supported = new Set([...supportedImages, ...supportedVideos])
export function isVideoExtension(extension: string): boolean { return supportedVideos.has(extension.toLowerCase()) }
/** Sniff a video container from its first bytes; returns a family name or null. */
export function sniffVideoContainer(header: Uint8Array): 'mp4' | 'webm' | 'avi' | null {
  if (header.length >= 12 && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) return 'mp4' // ftyp box (MP4/MOV/M4V)
  if (header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return 'webm' // EBML (WebM/MKV)
  if (header.length >= 12 && String.fromCharCode(...header.slice(0, 4)) === 'RIFF' && String.fromCharCode(...header.slice(8, 12)) === 'AVI ') return 'avi'
  return null
}
export function videoContainerMatches(extension: string, header: Uint8Array): boolean {
  const family = sniffVideoContainer(header)
  switch (extension.toLowerCase()) {
    case '.mp4': case '.mov': case '.m4v': return family === 'mp4'
    case '.webm': case '.mkv': return family === 'webm'
    case '.avi': return family === 'avi'
    default: return false
  }
}
/**
 * Colour matching uses CIE76 distance in CIELAB space (perceptually far more
 * uniform than raw RGB distance, so one tolerance value behaves sensibly for
 * both dark and bright colours). Tolerance is a Lab distance: 0 = exact
 * palette colour only, ~10 = close shades, ~25 = same colour family,
 * 40+ = very loose. Palette colours are quantised, so small tolerances may
 * still miss near-identical hues.
 */
export function hexToLab(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const value = parseInt(match[1] ?? '0', 16)
  const channel = (v: number): number => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  const r = channel((value >> 16) & 255); const g = channel((value >> 8) & 255); const b = channel(value & 255)
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883
  const f = (t: number): number => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}
export function colourDistance(a: string, b: string): number {
  const la = hexToLab(a); const lb = hexToLab(b)
  if (!la || !lb) return Number.POSITIVE_INFINITY
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2])
}
export function paletteMatches(colours: string[], target: string, tolerance: number): boolean {
  return colours.some(colour => colourDistance(colour, target) <= tolerance)
}
export function isSupportedFileName(name: string): boolean { return supported.has(extname(name).toLowerCase()) }
const maxTraversalDepth = 32
const maxTraversalEntries = 1_000_000
const maxImportInputs = 100_000
const maxRetainedImportFailures = 100

const assetColumnsSql = `a.id,a.name,a.relative_path AS relativePath,a.mime_type AS mimeType,a.size,a.width,a.height,a.created_at AS createdAt,a.rating,a.notes,a.source_url AS sourceUrl,a.trashed_at AS trashedAt,a.favourite,a.duration,a.hash,a.licence_provider AS licenceProvider,a.licence_type AS licenceType,a.licence_expiry AS licenceExpiry,a.licence_proof AS licenceProof,a.licence_proof_path AS licenceProofPath,a.ai_description AS aiDescription`
export class Library {
  readonly root: string
  private readonly db: Database.Database
  constructor(root: string) {
    this.root = realpathSync(resolve(root))
    mkdirSync(join(this.root, '.stocky', 'thumbs'), { recursive: true })
    this.db = new Database(join(this.root, '.stocky', 'library.sqlite'))
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    const schemaVersion = Number(this.db.pragma('user_version', { simple: true }))
    if (schemaVersion > 6) {
      this.db.close()
      throw new Error(`This library was created by a newer version of the app (schema ${schemaVersion})`)
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assets (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, relative_path TEXT NOT NULL UNIQUE,
        mime_type TEXT NOT NULL, size INTEGER NOT NULL, width INTEGER, height INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, rating INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL,
        trashed_at TEXT, favourite INTEGER NOT NULL DEFAULT 0, duration REAL
      );
      CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS asset_tags (
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(asset_id, tag_id)
      );
      CREATE TABLE IF NOT EXISTS usages (
        id INTEGER PRIMARY KEY, asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        client TEXT NOT NULL, project TEXT NOT NULL, used_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS folders (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
        smart INTEGER NOT NULL DEFAULT 0, filter_json TEXT, UNIQUE(parent_id,name)
      );
      CREATE TABLE IF NOT EXISTS asset_folders (
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE, PRIMARY KEY(asset_id,folder_id)
      );
      CREATE TABLE IF NOT EXISTS palettes (
        asset_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE, colours_json TEXT NOT NULL
      );
    `)
    this.db.exec(`INSERT OR IGNORE INTO folders(name,parent_id,smart,filter_json)
      SELECT DISTINCT CASE WHEN instr(a.relative_path,'/')=0 THEN a.relative_path ELSE substr(a.relative_path,1,instr(a.relative_path,'/')-1) END,NULL,0,NULL
      FROM assets a WHERE instr(a.relative_path,'/')>0`)
    this.db.exec(`INSERT OR IGNORE INTO asset_folders(asset_id,folder_id)
      SELECT a.id,f.id FROM assets a JOIN folders f ON f.parent_id IS NULL
      AND instr(a.relative_path,'/')>0
      AND f.name=substr(a.relative_path,1,instr(a.relative_path,'/')-1)`)
    normalizePhysicalFolders(this.db)
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS folders_physical_parent_name
      ON folders(COALESCE(parent_id,0),name) WHERE smart=0`)
    // Schema v4: favourites + video duration. Older catalogues gain the
    // columns in place; existing rows default to not-favourite / no duration.
    const assetColumns = new Set((this.db.pragma('table_info(assets)') as Array<{ name: string }>).map(column => column.name))
    if (!assetColumns.has('favourite')) this.db.exec('ALTER TABLE assets ADD COLUMN favourite INTEGER NOT NULL DEFAULT 0')
    if (!assetColumns.has('duration')) this.db.exec('ALTER TABLE assets ADD COLUMN duration REAL')
    // Schema v5: per-asset stock-licence tracking + commercial-use flag on
    // usage entries. Existing rows default to "not recorded" (empty provider/
    // type/proof, no expiry) and non-commercial usage.
    if (!assetColumns.has('licence_provider')) this.db.exec("ALTER TABLE assets ADD COLUMN licence_provider TEXT NOT NULL DEFAULT ''")
    if (!assetColumns.has('licence_type')) this.db.exec("ALTER TABLE assets ADD COLUMN licence_type TEXT NOT NULL DEFAULT ''")
    if (!assetColumns.has('licence_expiry')) this.db.exec('ALTER TABLE assets ADD COLUMN licence_expiry TEXT')
    if (!assetColumns.has('licence_proof')) this.db.exec("ALTER TABLE assets ADD COLUMN licence_proof TEXT NOT NULL DEFAULT ''")
    if (!assetColumns.has('licence_proof_path')) this.db.exec("ALTER TABLE assets ADD COLUMN licence_proof_path TEXT NOT NULL DEFAULT ''")
    const usageColumns = new Set((this.db.pragma('table_info(usages)') as Array<{ name: string }>).map(column => column.name))
    if (!usageColumns.has('commercial')) this.db.exec('ALTER TABLE usages ADD COLUMN commercial INTEGER NOT NULL DEFAULT 0')
    // Schema v6: persisted AI description per asset (powers description
    // search and alt-text export). Existing rows default to ''.
    if (!assetColumns.has('ai_description')) this.db.exec("ALTER TABLE assets ADD COLUMN ai_description TEXT NOT NULL DEFAULT ''")
    this.db.pragma('user_version = 6')
    // Lab colour matching inside SQL so palette filtering keeps pagination.
    this.db.function('palette_colour_match', { deterministic: true }, (coloursJson: unknown, target: unknown, tolerance: unknown) => {
      try {
        const colours = JSON.parse(String(coloursJson)) as string[]
        return paletteMatches(colours, String(target), Number(tolerance)) ? 1 : 0
      } catch { return 0 }
    })
  }
  close(): void { this.db.close() }
  count(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM assets WHERE trashed_at IS NULL').get() as { n: number } | undefined)?.n ?? 0) }
  list(query: ListQuery): AssetPage {
    const where = ['a.trashed_at IS ' + (query.trash ? 'NOT NULL' : 'NULL')]
    const params: (string | number)[] = []
    const semantic = query.semantic === true && query.search.trim().length > 0
    if (query.search.trim() && !semantic) { where.push('(a.name LIKE ? OR a.notes LIKE ? OR a.source_url LIKE ? OR a.ai_description LIKE ? OR EXISTS(SELECT 1 FROM asset_tags sat JOIN tags st ON st.id=sat.tag_id WHERE sat.asset_id=a.id AND st.name LIKE ?))'); const v = `%${query.search.trim()}%`; params.push(v, v, v, v, v) }
    if (query.type === 'image' || query.type === 'video') { where.push('a.mime_type LIKE ?'); params.push(`${query.type}/%`) }
    else if (query.type && query.type !== 'all') { where.push('a.mime_type = ?'); params.push(query.type) }
    if (query.favourite) where.push('a.favourite = 1')
    if (query.used === 'used') where.push('EXISTS (SELECT 1 FROM usages u WHERE u.asset_id = a.id)')
    if (query.used === 'unused') where.push('NOT EXISTS (SELECT 1 FROM usages u WHERE u.asset_id = a.id)')
    if (query.tag) { where.push('EXISTS (SELECT 1 FROM asset_tags at JOIN tags t ON t.id=at.tag_id WHERE at.asset_id=a.id AND t.name=?)'); params.push(query.tag) }
    if (query.paletteColor && /^#[0-9a-f]{6}$/i.test(query.paletteColor)) {
      const tolerance = query.paletteTolerance !== undefined && Number.isFinite(query.paletteTolerance)
        ? Math.max(0, Math.min(100, query.paletteTolerance)) : 0
      where.push('EXISTS(SELECT 1 FROM palettes p WHERE p.asset_id=a.id AND palette_colour_match(p.colours_json,?,?)=1)')
      params.push(query.paletteColor.toLowerCase(), tolerance)
    }
    if (query.licenceType && licenceTypes.includes(query.licenceType)) { where.push('a.licence_type=?'); params.push(query.licenceType) }
    if (query.licenceExpiry === 'expired') where.push("a.licence_expiry IS NOT NULL AND date(a.licence_expiry) < date('now','localtime')")
    if (query.licenceExpiry === 'expiring') {
      const days = query.licenceExpiringDays !== undefined && Number.isFinite(query.licenceExpiringDays)
        ? Math.max(0, Math.min(3650, Math.floor(query.licenceExpiringDays))) : 30
      where.push("a.licence_expiry IS NOT NULL AND date(a.licence_expiry) >= date('now','localtime') AND date(a.licence_expiry) <= date('now','localtime',?)")
      params.push(`+${days} days`)
    }
    if (query.minUsageCount !== undefined && Number.isFinite(query.minUsageCount)) {
      where.push('(SELECT COUNT(*) FROM usages u WHERE u.asset_id=a.id) >= ?')
      params.push(Math.max(0, Math.floor(query.minUsageCount)))
    }
    if (query.folder) { where.push(`(substr(a.relative_path,1,?)=? OR EXISTS(SELECT 1 FROM asset_folders af JOIN folders f ON f.id=af.folder_id WHERE af.asset_id=a.id AND f.name=?))`); params.push(query.folder.length + 1, `${query.folder}/`, query.folder) }
    if (query.folderId && Number.isSafeInteger(query.folderId)) {
      where.push(`(EXISTS(SELECT 1 FROM asset_folders af WHERE af.asset_id=a.id AND af.folder_id IN
        (WITH RECURSIVE descendants(id) AS (SELECT id FROM folders WHERE id=? UNION ALL SELECT f.id FROM folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants))
        OR EXISTS(SELECT 1 FROM folders f WHERE f.id=? AND f.parent_id IS NULL AND substr(a.relative_path,1,length(f.name)+1)=f.name||'/'))`)
      params.push(query.folderId, query.folderId)
    }
    if (query.smartFolderId && Number.isSafeInteger(query.smartFolderId)) {
      const folder = this.db.prepare('SELECT filter_json FROM folders WHERE id=? AND smart=1').get(query.smartFolderId) as { filter_json: string } | undefined
      if (!folder) throw new Error('Smart folder not found')
      const compiled = compileSmartFilter(JSON.parse(folder.filter_json) as SmartGroup)
      where.push(`(${compiled.sql})`); params.push(...compiled.params)
    }
    if (query.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(query.dateFrom)) { where.push('date(a.created_at) >= date(?)'); params.push(query.dateFrom) }
    if (query.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(query.dateTo)) { where.push('date(a.created_at) <= date(?)'); params.push(query.dateTo) }
    if (query.minSize !== undefined && Number.isFinite(query.minSize)) { where.push('a.size >= ?'); params.push(Math.max(0, Math.floor(query.minSize))) }
    if (query.maxSize !== undefined && Number.isFinite(query.maxSize)) { where.push('a.size <= ?'); params.push(Math.max(0, Math.floor(query.maxSize))) }
    const sort = query.sort === 'mostUsed' || query.sort === 'leastUsed' ? query.sort : 'newest'
    const limitForPage = Number.isSafeInteger(query.limit) ? Math.max(1, Math.min(200, query.limit ?? 100)) : 100
    if (semantic) {
      // Local TF-IDF over AI description/notes/tags/name/source (see
      // search.ts — not embeddings). Candidates honour every other filter;
      // capped so a huge library stays responsive, best matches first,
      // no cursor pagination (like most/least-used sorting).
      const candidateRows = this.db.prepare(`SELECT ${assetColumnsSql},EXISTS(SELECT 1 FROM usages u WHERE u.asset_id=a.id) AS used,(SELECT COUNT(*) FROM usages u WHERE u.asset_id=a.id) AS usageCount FROM assets a WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT 5000`).all(...params) as Asset[]
      const tagQueryAll = this.db.prepare('SELECT t.name FROM tags t JOIN asset_tags at ON at.tag_id=t.id WHERE at.asset_id=? ORDER BY t.name')
      const withTags = candidateRows.map(row => ({ ...row, tags: (tagQueryAll.all(row.id) as { name: string }[]).map(t => t.name), used: Boolean(row.used), favourite: Boolean(row.favourite) }))
      const ranked = rankDocuments(query.search, withTags.map(asset => ({
        id: asset.id,
        fields: [
          { text: asset.aiDescription, weight: 3 },
          { text: asset.tags.join(' '), weight: 3 },
          { text: asset.notes, weight: 2 },
          { text: asset.name, weight: 2 },
          { text: asset.sourceUrl, weight: 1 },
        ],
      })))
      const byId = new Map(withTags.map(asset => [asset.id, asset]))
      const page = ranked.slice(0, limitForPage).map(entry => byId.get(entry.id)).filter((a): a is Asset => a !== undefined)
      return { assets: page, nextCursor: null, hasMore: false }
    }
    if (sort === 'newest' && query.cursor !== undefined && Number.isSafeInteger(query.cursor) && query.cursor > 0) { where.push('a.id < ?'); params.push(query.cursor) }
    const limit = limitForPage
    const orderBy = sort === 'mostUsed' ? 'usageCount DESC, a.id DESC' : sort === 'leastUsed' ? 'usageCount ASC, a.id DESC' : 'a.id DESC'
    const rows = this.db.prepare(`SELECT ${assetColumnsSql},EXISTS(SELECT 1 FROM usages u WHERE u.asset_id=a.id) AS used,(SELECT COUNT(*) FROM usages u WHERE u.asset_id=a.id) AS usageCount FROM assets a WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ?`).all(...params, limit + 1) as Asset[]
    const tagQuery = this.db.prepare('SELECT t.name FROM tags t JOIN asset_tags at ON at.tag_id=t.id WHERE at.asset_id=? ORDER BY t.name')
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit).map(row => ({ ...row, tags: (tagQuery.all(row.id) as { name: string }[]).map(t => t.name), used: Boolean(row.used), favourite: Boolean(row.favourite) }))
    return { assets: page, nextCursor: sort === 'newest' && hasMore ? page.at(-1)?.id ?? null : null, hasMore: sort === 'newest' ? hasMore : false }
  }
  async importFiles(
    inputs: string[],
    jobId: string,
    isCancelled: () => boolean,
    onProgress: (progress: { jobId: string; visited: number; imported: number; skipped: number; currentPath: string }) => void,
  ): Promise<ImportResult> {
    let imported = 0
    let skipped = 0
    let visited = 0
    let failureCount = 0
    let traversalLimitReached = false
    const failures: ImportFailure[] = []
    const reportFailure = (path: string, category: ImportFailureCategory, reason: string): void => {
      skipped++
      failureCount++
      const failure = { file: basename(path) || 'Selected item', category, reason: reason.slice(0, 240) }
      if (failures.length < maxRetainedImportFailures) failures.push(failure)
      console.warn(`[import:${category}] ${failure.file}: ${failure.reason}`)
    }
    const processFile = async (source: string, folder: string): Promise<void> => {
      if (isCancelled()) return
      const originalName = basename(source)
      const parent = dirname(source)
      const relativeParent = isWithin(this.root, source) ? relative(this.root, parent) : ''
      const destinationFolder = relativeParent && relativeParent !== '.stocky' && !relativeParent.startsWith(`.stocky${sep}`) ? relativeParent : folder
      let destination = join(this.root, destinationFolder, originalName)
      if (resolve(source) === resolve(destination) || !isWithin(this.root, destination)) {
        reportFailure(source, 'unsafe', 'The file is already inside the library or its destination is outside the library.')
        return
      }
      try { mkdirSync(dirname(destination), { recursive: true }) }
      catch (error) { reportFailure(source, 'copy', `Could not create the destination folder: ${safeErrorMessage(error, source, dirname(destination))}`); return }
      try {
        if (!isWithin(this.root, realpathSync(dirname(destination)))) {
          reportFailure(source, 'unsafe', 'The destination folder resolves outside the library.')
          return
        }
      } catch (error) {
        reportFailure(source, 'copy', `Could not access the destination folder: ${safeErrorMessage(error, source, dirname(destination))}`)
        return
      }
      let stem = basename(originalName, extname(originalName)); let suffix = 1
      while (this.db.prepare('SELECT 1 FROM assets WHERE relative_path=?').get(relative(this.root, destination)) || exists(destination)) {
        destination = join(this.root, destinationFolder, `${stem} (${suffix++})${extname(originalName)}`)
        if (suffix > maxImportInputs + 1) {
          reportFailure(source, 'limit', 'Too many files with the same name already exist in this destination.')
          return
        }
      }
      let insertedId: number | null = null
      let createdFile: { dev: number; ino: number } | null = null
      let createdThumbnail: string | null = null
      let stage: 'copy' | 'metadata' | 'read' | 'database' | 'thumbnail' = 'copy'
      try {
        await copyFile(source, destination, 1)
        const copiedInfo = lstatSync(destination)
        if (!copiedInfo.isFile() || copiedInfo.isSymbolicLink()) throw new Error('Import destination is not a regular file')
        createdFile = { dev: copiedInfo.dev, ino: copiedInfo.ino }
        stage = 'metadata'
        const video = isVideoExtension(extname(destination))
        let width: number | null = null
        let height: number | null = null
        if (video) {
          // Validate the container by magic bytes. Dimensions, duration and
          // the poster frame are captured later by the renderer's HTML5
          // video element (no bundled ffmpeg); see setVideoMetadata.
          const header = Buffer.alloc(16)
          const fd = openSync(destination, 'r')
          try { readSync(fd, header, 0, 16, 0) } finally { closeSync(fd) }
          if (!videoContainerMatches(extname(destination), header)) {
            throw new ImportStageError('invalid-video', 'The file contents are not a recognisable MP4, MOV, WebM, MKV or AVI video.')
          }
        } else {
          let metadata: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>
          try { metadata = await sharp(destination, { animated: false }).metadata() }
          catch (error) { throw new ImportStageError('invalid-image', `The file is not a readable JPEG, PNG, WebP or GIF: ${safeErrorMessage(error, source, destination)}`) }
          if (!metadata.format || !['jpeg', 'png', 'webp', 'gif'].includes(metadata.format)) {
            throw new ImportStageError('invalid-image', 'The file contents are not a supported JPEG, PNG, WebP or GIF image.')
          }
          width = metadata.width ?? null
          height = metadata.height ?? null
        }
        stage = 'read'
        const hash = await hashFile(destination)
        const rel = relative(this.root, destination).split(sep).join('/')
        const add = this.db.prepare('INSERT INTO assets(name,relative_path,mime_type,size,width,height,hash) VALUES(?,?,?,?,?,?,?)')
        stage = 'database'
        add.run(basename(destination), rel, mimeFor(extname(destination)), statSync(destination).size, width, height, hash)
        const id = Number((this.db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number } | undefined)?.id)
        insertedId = id
        let parentId: number | null = null
        for (const part of rel.split('/').slice(0, -1)) {
          if (!this.db.prepare('SELECT 1 FROM folders WHERE parent_id IS ? AND name=? AND smart=0').get(parentId, part)) {
            this.db.prepare('INSERT INTO folders(name,parent_id,smart,filter_json) VALUES(?,?,0,NULL)').run(part, parentId)
          }
          const folderRow = this.db.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name=?').get(parentId, part) as { id: number }
          parentId = folderRow.id
          this.db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)').run(id, folderRow.id)
        }
        if (!video) {
          stage = 'thumbnail'
          createdThumbnail = join(this.root, '.stocky', 'thumbs', `${id}.jpg`)
          await sharp(destination, { animated: false }).rotate().resize({ width: 420, height: 300, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toFile(createdThumbnail)
        }
        imported++
      } catch (error) {
        if (insertedId !== null) this.db.prepare('DELETE FROM assets WHERE id=?').run(insertedId)
        if (createdThumbnail) {
          try { unlinkSync(createdThumbnail) } catch (cleanupError) {
            if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[import:cleanup] ${basename(source)}: ${safeErrorMessage(cleanupError, source, destination, createdThumbnail)}`)
          }
        }
        if (createdFile) {
          try { const current = lstatSync(destination); if (current.isFile() && !current.isSymbolicLink() && current.dev === createdFile.dev && current.ino === createdFile.ino) unlinkSync(destination) }
          catch (cleanupError) { if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[import:cleanup] ${basename(source)}: ${safeErrorMessage(cleanupError, source, destination)}`) }
        }
        const category = error instanceof ImportStageError ? error.category : stage === 'copy' ? 'copy' : stage === 'metadata' ? 'metadata' : stage === 'read' ? 'read' : stage === 'database' ? 'database' : 'thumbnail'
        reportFailure(source, category, error instanceof ImportStageError ? error.message : safeErrorMessage(error, source, destination))
      }
    }
    const rootName = basename(this.root)
    const visit = async function* (path: string, folder: string, depth: number): AsyncGenerator<{ path: string; folder: string }> {
      if (isCancelled() || traversalLimitReached) return
      visited++
      if (visited % 32 === 0) onProgress({ jobId, visited, imported, skipped, currentPath: path })
      if (visited > maxTraversalEntries) {
        traversalLimitReached = true
        reportFailure(path, 'limit', `Import traversal exceeded the ${maxTraversalEntries.toLocaleString()}-entry safety limit.`)
        return
      }
      if (depth > maxTraversalDepth) { reportFailure(path, 'limit', `Folder nesting exceeds the ${maxTraversalDepth}-level safety limit.`); return }
      let info
      try { info = lstatSync(path) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        reportFailure(path, code === 'ENOENT' ? 'not-found' : 'read', code === 'ENOENT' ? 'The selected file or folder no longer exists.' : `Could not inspect the selected item: ${safeErrorMessage(error, path)}`)
        return
      }
      if (info.isSymbolicLink()) { reportFailure(path, 'unsafe', 'Symbolic links are not imported.') ; return }
      if (info.isDirectory()) {
        let dir
        try { dir = await opendir(path) }
        catch (error) { reportFailure(path, 'read', `Could not open this folder: ${safeErrorMessage(error, path)}`); return }
        try {
          for await (const entry of dir) {
            if (isCancelled() || traversalLimitReached) return
            if (visited >= maxTraversalEntries) {
              traversalLimitReached = true
              reportFailure(path, 'limit', `Import traversal exceeded the ${maxTraversalEntries.toLocaleString()}-entry safety limit.`)
              return
            }
            if (entry.name === '.stocky') continue
            const childPath = join(path, entry.name)
            const childFolder = join(folder, basename(path) === rootName ? '' : basename(path))
            yield* visit(childPath, childFolder, depth + 1)
          }
        } catch (error) { reportFailure(path, 'read', `Could not finish reading this folder: ${safeErrorMessage(error, path)}`) }
        return
      }
      if (!info.isFile()) { reportFailure(path, 'unsupported', 'Only regular image and video files can be imported.'); return }
      if (!supported.has(extname(path).toLowerCase())) { reportFailure(path, 'unsupported', 'Unsupported file type. Choose a JPEG, PNG, WebP, GIF, MP4, MOV, WebM, MKV or AVI.'); return }
      yield { path, folder }
    }
    if (inputs.length > maxImportInputs) {
      reportFailure('selection', 'limit', `A single import can contain at most ${maxImportInputs.toLocaleString()} selected paths.`)
      return { imported, skipped, cancelled: false, failureCount, failures }
    }
    for (const input of inputs) {
      if (isCancelled() || traversalLimitReached) break
      const path = resolve(input)
      for await (const file of visit(path, '', 0)) {
        if (isCancelled()) break
        await processFile(file.path, file.folder)
        const processed = imported + skipped
        if (processed <= 32 || processed % 32 === 0) onProgress({ jobId, visited, imported, skipped, currentPath: file.path })
      }
    }
    if (!isCancelled() && imported === 0 && skipped === 0 && inputs.length > 0) {
      reportFailure(inputs[0] ?? 'selection', 'unsupported', 'No supported image or video files were found in this selection.')
    }
    onProgress({ jobId, visited, imported, skipped, currentPath: '' })
    return { imported, skipped, cancelled: isCancelled(), failureCount, failures }
  }
  imagePath(id: number): string {
    const row = this.db.prepare('SELECT relative_path FROM assets WHERE id=?').get(id) as { relative_path: string } | undefined
    if (!row) throw new Error('Asset not found')
    const path = resolve(this.root, row.relative_path)
    if (!isWithin(this.root, path)) throw new Error('Invalid asset path')
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink() || !info.isFile() || !isWithin(this.root, realpathSync(path))) throw new Error('Invalid asset path')
    } catch { throw new Error('Invalid asset path') }
    return path
  }
  thumbnailPath(id: number): string {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid asset identifier')
    const path = join(this.root, '.stocky', 'thumbs', `${id}.jpg`)
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink() || !info.isFile() || !isWithin(this.root, realpathSync(path))) throw new Error('Invalid thumbnail path')
    } catch { throw new Error('Invalid thumbnail path') }
    return path
  }
  assetFile(id: number): { path: string; mimeType: string; size: number } {
    const row = this.db.prepare('SELECT mime_type FROM assets WHERE id=?').get(id) as { mime_type: string } | undefined
    if (!row) throw new Error('Asset not found')
    const path = this.imagePath(id)
    return { path, mimeType: row.mime_type, size: statSync(path).size }
  }
  /**
   * Record video dimensions/duration and (optionally) a poster frame captured
   * by the renderer's HTML5 video element. The poster becomes the asset's
   * thumbnail, so grid, palette extraction and duplicates all work as images.
   */
  async setVideoMetadata(input: { id: number; width: number | null; height: number | null; duration: number | null; posterJpegBase64?: string }): Promise<void> {
    const row = this.db.prepare('SELECT mime_type FROM assets WHERE id=?').get(input.id) as { mime_type: string } | undefined
    if (!row) throw new Error('Asset not found')
    if (!row.mime_type.startsWith('video/')) throw new Error('Only video assets carry video metadata')
    const dimension = (value: number | null): number | null =>
      value !== null && Number.isSafeInteger(value) && value > 0 && value <= 100_000 ? value : null
    const duration = input.duration !== null && Number.isFinite(input.duration) && input.duration > 0 && input.duration <= 7 * 24 * 3600
      ? Math.round(input.duration * 1000) / 1000 : null
    this.db.prepare('UPDATE assets SET width=COALESCE(?,width),height=COALESCE(?,height),duration=COALESCE(?,duration) WHERE id=?')
      .run(dimension(input.width), dimension(input.height), duration, input.id)
    if (input.posterJpegBase64) {
      if (input.posterJpegBase64.length > 4_000_000) throw new Error('Poster frame is too large')
      const poster = Buffer.from(input.posterJpegBase64, 'base64')
      const thumbPath = join(this.root, '.stocky', 'thumbs', `${input.id}.jpg`)
      const jpeg = await sharp(poster).rotate().resize({ width: 420, height: 300, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer()
      writeFileSync(thumbPath, jpeg)
      this.db.prepare('DELETE FROM palettes WHERE asset_id=?').run(input.id)
    }
  }
  update(input: AssetUpdate): void {
    const tx = this.db.transaction(() => {
      const fields: string[] = []; const values: (string | number | null)[] = []
      if (input.rating !== undefined) { if (!Number.isInteger(input.rating) || input.rating < 0 || input.rating > 5) throw new Error('Rating must be from 0 to 5'); fields.push('rating=?'); values.push(input.rating) }
      if (input.favourite !== undefined) { fields.push('favourite=?'); values.push(input.favourite ? 1 : 0) }
      if (input.notes !== undefined) { fields.push('notes=?'); values.push(input.notes.slice(0, 10000)) }
      if (input.sourceUrl !== undefined) { if (input.sourceUrl && !/^https?:\/\//i.test(input.sourceUrl)) throw new Error('Source URL must use HTTP or HTTPS'); fields.push('source_url=?'); values.push(input.sourceUrl.slice(0, 2048)) }
      if (input.licenceProvider !== undefined) { fields.push('licence_provider=?'); values.push(input.licenceProvider.slice(0, 200)) }
      if (input.licenceType !== undefined) {
        if (input.licenceType !== '' && !licenceTypes.includes(input.licenceType)) throw new Error('Licence type must be free, premium, editorial, extended or other')
        fields.push('licence_type=?'); values.push(input.licenceType)
      }
      if (input.licenceExpiry !== undefined) {
        const expiry = input.licenceExpiry === '' ? null : input.licenceExpiry
        if (expiry !== null && !isValidDateString(expiry)) throw new Error('Licence expiry must be a YYYY-MM-DD date or empty')
        fields.push('licence_expiry=?'); values.push(expiry)
      }
      if (input.licenceProof !== undefined) { fields.push('licence_proof=?'); values.push(input.licenceProof.slice(0, 2000)) }
      if (input.licenceProofPath !== undefined) { fields.push('licence_proof_path=?'); values.push(input.licenceProofPath.slice(0, 4096)) }
      if (input.aiDescription !== undefined) { fields.push('ai_description=?'); values.push(input.aiDescription.slice(0, 10000)) }
      if (fields.length) this.db.prepare(`UPDATE assets SET ${fields.join(',')} WHERE id=?`).run(...values, input.id)
      if (input.tags) {
        this.db.prepare('DELETE FROM asset_tags WHERE asset_id=?').run(input.id)
        for (const raw of input.tags) {
          const tag = raw.trim().slice(0, 40)
          if (!tag) continue
          this.db.prepare('INSERT OR IGNORE INTO tags(name) VALUES(?)').run(tag)
          const tagId = this.db.prepare('SELECT id FROM tags WHERE name=?').get(tag) as { id: number }
          this.db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id,tag_id) VALUES(?,?)').run(input.id, tagId.id)
        }
      }
    })
    tx()
  }
  trash(ids: number[]): void { this.mark(ids, true) }
  restore(ids: number[]): void { this.mark(ids, false) }
  trashPermanently(ids: number[], confirmed: boolean): void {
    if (!confirmed) throw new Error('Permanent deletion requires explicit confirmation')
    this.permanentlyDelete(ids, false)
  }
  private mark(ids: number[], isTrash: boolean): void {
    const update = this.db.prepare('UPDATE assets SET trashed_at=? WHERE id=?')
    const tx = this.db.transaction(() => ids.forEach(id => update.run(isTrash ? new Date().toISOString() : null, id)))
    tx()
  }
  purge(ids: number[]): void {
    this.permanentlyDelete(ids, true)
  }
  private permanentlyDelete(ids: number[], onlyTrashed: boolean): void {
    const uniqueIds = [...new Set(ids)]
    const records: Array<{ id: number; original: string; staged: string }> = []
    const lookup = this.db.prepare(`SELECT id,relative_path FROM assets WHERE id=? ${onlyTrashed ? 'AND trashed_at IS NOT NULL' : ''}`)
    const stageRoot = join(this.root, '.stocky', 'delete-staging', randomUUID())
    for (const id of uniqueIds) {
      const row = lookup.get(id) as { id: number; relative_path: string } | undefined
      if (!row) continue
      const original = resolve(this.root, row.relative_path)
      if (!isWithin(this.root, original) || original === this.root) throw new Error('Invalid asset path; refusing to delete')
      records.push({ id, original, staged: join(stageRoot, String(id)) })
    }
    if (records.length === 0) return
    mkdirSync(stageRoot, { recursive: true })
    const staged: typeof records = []
    try {
      for (const record of records) {
        if (!exists(record.original)) continue
        renameSync(record.original, record.staged)
        staged.push(record)
      }
      const remove = this.db.prepare(`DELETE FROM assets WHERE id=? ${onlyTrashed ? 'AND trashed_at IS NOT NULL' : ''}`)
      this.db.transaction(() => { for (const record of records) remove.run(record.id) })()
    } catch (error) {
      const rollbackErrors: unknown[] = []
      for (const record of staged.reverse()) {
        try { mkdirSync(dirname(record.original), { recursive: true }); renameSync(record.staged, record.original) }
        catch (rollbackError) { rollbackErrors.push(rollbackError) }
      }
      try { rmdirSync(stageRoot) } catch (rollbackError) { if ((rollbackError as NodeJS.ErrnoException).code !== 'ENOENT') rollbackErrors.push(rollbackError) }
      if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], `Deletion failed and ${rollbackErrors.length} file(s) could not be restored from ${stageRoot}`)
      throw error
    }
    const cleanupErrors: string[] = []
    for (const record of staged) {
      try { unlinkSync(record.staged) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(String(error)) }
    }
    for (const record of records) {
      try { unlinkSync(join(this.root, '.stocky', 'thumbs', `${record.id}.jpg`)) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(String(error)) }
    }
    try { rmdirSync(stageRoot) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(String(error)) }
    if (cleanupErrors.length) throw new Error(`Catalogue entries were deleted, but file cleanup failed. Check ${stageRoot}. ${cleanupErrors.length} cleanup error(s).`)
  }
  duplicates(): DuplicateGroup[] {
    const hashes = this.db.prepare('SELECT hash FROM assets WHERE trashed_at IS NULL GROUP BY hash HAVING COUNT(*) > 1').all() as { hash: string }[]
    const results: DuplicateGroup[] = []
    const get = this.db.prepare(`SELECT ${assetColumnsSql.replaceAll('a.', '')},(SELECT COUNT(*) FROM usages u WHERE u.asset_id=assets.id) AS usageCount FROM assets WHERE hash=? AND trashed_at IS NULL`)
    for (const { hash } of hashes) results.push({ hash, assets: (get.all(hash) as Asset[]).map(a => ({ ...a, tags: [], used: a.usageCount > 0, favourite: Boolean(a.favourite) })) })
    return results
  }
  usages(id: number): Usage[] {
    return (this.db.prepare('SELECT id,client,project,used_at AS usedAt,note,commercial FROM usages WHERE asset_id=? ORDER BY used_at DESC').all(id) as Array<Omit<Usage, 'commercial'> & { commercial: number }>)
      .map(usage => ({ ...usage, commercial: Boolean(usage.commercial) }))
  }
  /** Warning when a usage conflicts with the asset's recorded licence, else null. Never blocks recording the usage. */
  usageLicenceWarning(assetId: number, commercial: boolean): string | null {
    if (!commercial) return null
    const row = this.db.prepare('SELECT licence_type,licence_expiry FROM assets WHERE id=?').get(assetId) as { licence_type: string; licence_expiry: string | null } | undefined
    if (!row) return null
    if (row.licence_type === 'editorial') return 'This asset is editorial-only — commercial use may breach its licence.'
    if (row.licence_expiry && row.licence_expiry < new Date().toLocaleDateString('en-CA')) return 'This asset\'s licence has expired — commercial use may breach its licence.'
    return null
  }
  addUsage(input: Omit<Usage, 'id'> & { assetId: number }): { warning: string | null } {
    const warning = this.usageLicenceWarning(input.assetId, input.commercial === true)
    this.db.prepare('INSERT INTO usages(asset_id,client,project,used_at,note,commercial) VALUES(?,?,?,?,?,?)')
      .run(input.assetId, input.client.slice(0, 120), input.project.slice(0, 120), input.usedAt, input.note.slice(0, 2000), input.commercial ? 1 : 0)
    return { warning }
  }
  deleteUsage(id: number): void { this.db.prepare('DELETE FROM usages WHERE id=?').run(id) }
  updateUsage(input: Usage): { warning: string | null } {
    if (!Number.isSafeInteger(input.id) || input.id < 1 || !Number.isFinite(Date.parse(input.usedAt))) throw new Error('Invalid usage entry')
    const existing = this.db.prepare('SELECT asset_id FROM usages WHERE id=?').get(input.id) as { asset_id: number } | undefined
    if (!existing) throw new Error('Usage entry not found')
    const warning = this.usageLicenceWarning(existing.asset_id, input.commercial === true)
    this.db.prepare('UPDATE usages SET client=?,project=?,used_at=?,note=?,commercial=? WHERE id=?')
      .run(input.client.slice(0, 120), input.project.slice(0, 120), input.usedAt, input.note.slice(0, 2000), input.commercial ? 1 : 0, input.id)
    return { warning }
  }
  licenceSummary(): LicenceSummary {
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM assets WHERE trashed_at IS NULL AND licence_expiry IS NOT NULL AND date(licence_expiry) < date('now','localtime')) AS expired,
      (SELECT COUNT(*) FROM assets WHERE trashed_at IS NULL AND licence_expiry IS NOT NULL AND date(licence_expiry) >= date('now','localtime') AND date(licence_expiry) <= date('now','localtime','+30 days')) AS expiringSoon,
      (SELECT COUNT(DISTINCT a.id) FROM assets a JOIN usages u ON u.asset_id=a.id WHERE a.trashed_at IS NULL AND a.licence_type='editorial' AND u.commercial=1) AS editorialCommercial`).get() as LicenceSummary
    return { expired: Number(row.expired), expiringSoon: Number(row.expiringSoon), editorialCommercial: Number(row.editorialCommercial) }
  }
  hasHash(hash: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(hash))
  }
  findIdByHash(hash: string): number | null {
    const row = this.db.prepare('SELECT id FROM assets WHERE hash=? ORDER BY id LIMIT 1').get(hash) as { id: number } | undefined
    return row?.id ?? null
  }
  /** Rows for optimised export: file path plus alt text (AI description, else notes). */
  exportItems(ids: number[]): Array<{ id: number; name: string; path: string; mimeType: string; altText: string }> {
    const items: Array<{ id: number; name: string; path: string; mimeType: string; altText: string }> = []
    for (const id of [...new Set(ids)]) {
      const row = this.db.prepare('SELECT name,mime_type,notes,ai_description FROM assets WHERE id=? AND trashed_at IS NULL').get(id) as
        { name: string; mime_type: string; notes: string; ai_description: string } | undefined
      if (!row) continue
      items.push({ id, name: row.name, path: this.imagePath(id), mimeType: row.mime_type, altText: row.ai_description.trim() || row.notes.trim() })
    }
    return items
  }
  /**
   * Bulk edit for the renderer's multi-selection. One transaction; unknown
   * ids are ignored and reported via the updated count. Phase 2 bulk export
   * should take the same `ids` selection rather than re-deriving it.
   */
  bulkUpdate(input: BulkUpdate): { updated: number } {
    const ids = [...new Set(input.ids)].filter(id => Number.isSafeInteger(id) && id > 0)
    if (input.rating !== undefined && (!Number.isInteger(input.rating) || input.rating < 0 || input.rating > 5)) throw new Error('Rating must be from 0 to 5')
    const cleanTags = (tags?: string[]): string[] => [...new Set((tags ?? []).map(tag => tag.trim().slice(0, 40)).filter(Boolean))]
    const addTags = cleanTags(input.addTags); const removeTags = cleanTags(input.removeTags)
    let folderId: number | undefined
    if (input.folderId !== undefined) {
      const folder = this.db.prepare('SELECT smart FROM folders WHERE id=?').get(input.folderId) as { smart: number } | undefined
      if (!folder) throw new Error('Folder not found')
      if (folder.smart) throw new Error('Assets cannot be assigned directly to smart folders')
      folderId = input.folderId
    }
    let updated = 0
    const tx = this.db.transaction(() => {
      const exists = this.db.prepare('SELECT 1 FROM assets WHERE id=?')
      for (const id of ids) {
        if (!exists.get(id)) continue
        updated++
        if (input.rating !== undefined) this.db.prepare('UPDATE assets SET rating=? WHERE id=?').run(input.rating, id)
        if (input.favourite !== undefined) this.db.prepare('UPDATE assets SET favourite=? WHERE id=?').run(input.favourite ? 1 : 0, id)
        for (const tag of addTags) {
          this.db.prepare('INSERT OR IGNORE INTO tags(name) VALUES(?)').run(tag)
          const tagId = this.db.prepare('SELECT id FROM tags WHERE name=?').get(tag) as { id: number }
          this.db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id,tag_id) VALUES(?,?)').run(id, tagId.id)
        }
        for (const tag of removeTags) {
          this.db.prepare('DELETE FROM asset_tags WHERE asset_id=? AND tag_id IN (SELECT id FROM tags WHERE name=?)').run(id, tag)
        }
        if (folderId !== undefined) this.db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)').run(id, folderId)
      }
    })
    tx()
    return { updated }
  }
  folders(): Folder[] {
    return (this.db.prepare('SELECT id,name,parent_id AS parentId,smart,filter_json AS filter FROM folders ORDER BY name').all() as (Omit<Folder, 'smart'> & { smart: number })[])
      .map(folder => ({ ...folder, smart: Boolean(folder.smart) }))
  }
  createFolder(input: { name: string; parentId?: number; filter?: string }): Folder {
    const name = input.name.trim().slice(0, 80)
    if (!name || name === '.' || name === '..' || /[/\\\0\u0000-\u001f]/.test(name)) throw new Error('Folder name must be a safe, non-empty single line')
    let filter: string | null = null
    if (input.filter !== undefined) {
      if (input.filter.length > 16_384) throw new Error('Smart folder rules exceed the 16 KB limit')
      let parsed: unknown
      try { parsed = JSON.parse(input.filter) } catch { throw new Error('Invalid smart folder filter') }
      validateSmartFilter(parsed)
      filter = JSON.stringify(parsed)
    }
    if (input.parentId !== undefined) {
      const parent = this.db.prepare('SELECT smart FROM folders WHERE id=?').get(input.parentId) as { smart: number } | undefined
      if (!parent || parent.smart) throw new Error('Choose an existing physical parent folder')
    }
    const smart = filter === null ? 0 : 1
    if (this.db.prepare('SELECT 1 FROM folders WHERE parent_id IS ? AND name=? AND smart=?').get(input.parentId ?? null, name, smart)) {
      throw new Error('A folder with this name already exists at that level')
    }
    const result = this.db.prepare('INSERT INTO folders(name,parent_id,smart,filter_json) VALUES(?,?,?,?)')
      .run(name, input.parentId ?? null, smart, filter)
    const id = Number(result.lastInsertRowid)
    return { id, name, parentId: input.parentId ?? null, smart: filter !== null, filter }
  }
  updateSmartFolder(id: number, nameInput: string, filterInput: string): void {
    const name = nameInput.trim().slice(0, 80)
    if (!name || name === '.' || name === '..' || /[/\\\0\u0000-\u001f]/.test(name)) throw new Error('Smart folder name must be a safe, non-empty single line')
    if (filterInput.length > 16_384) throw new Error('Smart folder rules exceed the 16 KB limit')
    let parsed: unknown
    try { parsed = JSON.parse(filterInput) } catch { throw new Error('Invalid smart folder rules') }
    validateSmartFilter(parsed)
    if (this.db.prepare('SELECT 1 FROM folders WHERE id<>? AND parent_id IS NULL AND name=? AND smart=1').get(id, name)) throw new Error('A smart folder with this name already exists')
    const result = this.db.prepare('UPDATE folders SET name=?,filter_json=? WHERE id=? AND smart=1').run(name, JSON.stringify(parsed), id)
    if (!result.changes) throw new Error('Smart folder not found')
  }
  assignFolder(assetId: number, folderId: number): void {
    const folder = this.db.prepare('SELECT smart FROM folders WHERE id=?').get(folderId) as { smart: number } | undefined
    if (!folder) throw new Error('Folder not found')
    if (folder.smart) throw new Error('Assets cannot be assigned directly to smart folders')
    this.db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)').run(assetId, folderId)
  }
  unassignFolder(assetId: number, folderId: number): void {
    this.db.prepare('DELETE FROM asset_folders WHERE asset_id=? AND folder_id=?').run(assetId, folderId)
  }
  assetFolders(assetId: number): number[] {
    return (this.db.prepare('SELECT folder_id AS id FROM asset_folders WHERE asset_id=?').all(assetId) as { id: number }[]).map(row => row.id)
  }
  removeFolder(folderId: number): void {
    const result = this.db.prepare('DELETE FROM folders WHERE id=?').run(folderId)
    if (result.changes === 0) throw new Error('Folder not found')
  }
  moveAssets(ids: number[], destinationFolder: string, previewOnly: boolean): { moved: number; failed: number; preview: string[]; collisions: string[]; failures: string[] } {
    const destination = resolve(this.root, destinationFolder)
    if (!isWithin(this.root, destination) || destination === this.root) throw new Error('Choose a folder inside the library')
    assertDirectoryPath(this.root, destination, !previewOnly)
    const targets: Array<{ id: number; from: string; to: string; relativePath: string; collision: boolean }> = []
    const targetPaths = new Set<string>()
    const get = this.db.prepare('SELECT relative_path FROM assets WHERE id=? AND trashed_at IS NULL')
    for (const id of ids) {
      const row = get.get(id) as { relative_path: string } | undefined
      if (!row) continue
      const from = this.imagePath(id)
      const to = join(destination, basename(from))
      if (!isWithin(this.root, to)) continue
      const relativePath = relative(this.root, to).split(sep).join('/')
      const normalizedTarget = resolve(to)
      const collision = from === to || exists(to) || targetPaths.has(normalizedTarget)
      targetPaths.add(normalizedTarget)
      targets.push({ id, from, to, relativePath, collision })
    }
    const preview = targets.map(target => `${relative(this.root, target.from)} → ${target.relativePath}${target.collision ? ' (collision)' : ''}`)
    const collisions = targets.filter(target => target.collision).map(target => target.relativePath)
    const failures = targets.filter(target => target.collision).map(target => `${target.relativePath}: destination collision`)
    const validTargets = targets.filter(target => !target.collision)
    if (previewOnly) return { moved: 0, failed: ids.length - validTargets.length, preview, collisions, failures }
    let moved = 0
    let failed = ids.length - validTargets.length
    for (const target of validTargets) {
      try {
        renameSync(target.from, target.to)
        try {
          this.db.transaction(() => {
            this.db.prepare('UPDATE assets SET relative_path=?,name=? WHERE id=?').run(target.relativePath, basename(target.to), target.id)
            this.syncPhysicalFolderMembership(target.id, relative(this.root, target.from).split(sep).slice(0, -1), target.relativePath.split('/').slice(0, -1))
          })()
        }
        catch (error) { renameSync(target.to, target.from); throw error }
        moved++
      } catch (error) { failed++; failures.push(`${target.relativePath}: ${error instanceof Error ? error.message : 'move failed'}`) }
    }
    return { moved, failed, preview, collisions, failures }
  }
  private syncPhysicalFolderMembership(assetId: number, previousParts: string[], nextParts: string[]): void {
    const lookup = this.db.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name=? AND smart=0')
    const remove = this.db.prepare('DELETE FROM asset_folders WHERE asset_id=? AND folder_id=?')
    let parentId: number | null = null
    for (const part of previousParts) {
      const folder = lookup.get(parentId, part) as { id: number } | undefined
      if (!folder) break
      remove.run(assetId, folder.id)
      parentId = folder.id
    }
    parentId = null
    for (const part of nextParts) {
      let folder = lookup.get(parentId, part) as { id: number } | undefined
      if (!folder) {
        this.db.prepare('INSERT INTO folders(name,parent_id,smart,filter_json) VALUES(?,?,0,NULL)').run(part, parentId)
        folder = lookup.get(parentId, part) as { id: number }
      }
      this.db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)').run(assetId, folder.id)
      parentId = folder.id
    }
  }
  /** Full catalogue metadata export (no image data). Includes trashed assets, flagged. */
  exportCatalogue(): CatalogueExport {
    const folderRows = this.db.prepare('SELECT id,name,parent_id,smart,filter_json FROM folders ORDER BY id').all() as Array<{ id: number; name: string; parent_id: number | null; smart: number; filter_json: string | null }>
    const folderName = new Map(folderRows.map(f => [f.id, f.name]))
    const folderPath = (id: number): string => {
      const parts: string[] = []; let current: number | null = id
      while (current !== null) {
        const row = folderRows.find(f => f.id === current)
        if (!row) break
        parts.unshift(row.name); current = row.parent_id
      }
      return parts.join('/')
    }
    const rows = this.db.prepare(`SELECT ${assetColumnsSql},(SELECT COUNT(*) FROM usages u WHERE u.asset_id=a.id) AS usageCount FROM assets a ORDER BY a.id`).all() as Asset[]
    const tagQuery = this.db.prepare('SELECT t.name FROM tags t JOIN asset_tags at ON at.tag_id=t.id WHERE at.asset_id=? ORDER BY t.name')
    const folderQuery = this.db.prepare('SELECT folder_id FROM asset_folders WHERE asset_id=?')
    return {
      app: 'stockroom', version: 1, exportedAt: new Date().toISOString(), schemaVersion: 6,
      folders: folderRows.map(f => ({ name: f.name, parentName: f.parent_id === null ? null : folderName.get(f.parent_id) ?? null, smart: Boolean(f.smart), filter: f.filter_json })),
      assets: rows.map(row => ({
        ...row, favourite: Boolean(row.favourite), trashed: row.trashedAt !== null,
        tags: (tagQuery.all(row.id) as { name: string }[]).map(t => t.name),
        folders: (folderQuery.all(row.id) as { folder_id: number }[]).map(f => folderPath(f.folder_id)),
        usages: this.usages(row.id).map(({ id: _id, ...usage }) => usage),
      })),
    }
  }
  /**
   * Merge a catalogue export back in. Matches by SHA-256 hash first, then
   * relative path. Additive only: metadata fields are overwritten with the
   * exported values, tags/usages/folder memberships are merged, and nothing
   * is ever deleted. Assets with no match are skipped (their files are not
   * in this library, so no row can be created for them). With dryRun, only
   * the match counts are computed and nothing is written.
   */
  importCatalogue(data: unknown, dryRun: boolean): CatalogueImportReport {
    const catalogue = validateCatalogueExport(data)
    const byHash = this.db.prepare('SELECT id FROM assets WHERE hash=? ORDER BY id LIMIT 1')
    const byPath = this.db.prepare('SELECT id FROM assets WHERE relative_path=?')
    let matched = 0; let unmatched = 0; let skipped = 0
    const matches: Array<{ id: number; asset: CatalogueExport['assets'][number] }> = []
    for (const asset of catalogue.assets) {
      const row = (asset.hash ? byHash.get(asset.hash) : undefined) as { id: number } | undefined
        ?? byPath.get(asset.relativePath) as { id: number } | undefined
      if (row) { matched++; matches.push({ id: row.id, asset }) } else unmatched++
    }
    if (dryRun) return { dryRun: true, matched, updated: 0, unmatched, skipped }
    let updated = 0
    const tx = this.db.transaction(() => {
      for (const { id, asset } of matches) {
        try {
          this.update({
            id, rating: asset.rating, favourite: asset.favourite, notes: asset.notes, sourceUrl: asset.sourceUrl,
            licenceProvider: asset.licenceProvider, licenceType: asset.licenceType,
            licenceExpiry: asset.licenceExpiry, licenceProof: asset.licenceProof, licenceProofPath: asset.licenceProofPath,
            aiDescription: asset.aiDescription,
          })
          if (asset.tags.length) this.bulkUpdate({ ids: [id], addTags: asset.tags })
          for (const usage of asset.usages) {
            const exists = this.db.prepare('SELECT 1 FROM usages WHERE asset_id=? AND client=? AND project=? AND used_at=? AND note=? AND commercial=?')
              .get(id, usage.client, usage.project, usage.usedAt, usage.note, usage.commercial ? 1 : 0)
            if (!exists) this.addUsage({ assetId: id, ...usage })
          }
          for (const path of asset.folders) {
            const folderId = this.ensureFolderPath(path)
            if (folderId !== null) this.db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)').run(id, folderId)
          }
          updated++
        } catch { skipped++ }
      }
    })
    tx()
    return { dryRun: false, matched, updated, unmatched, skipped }
  }
  private ensureFolderPath(path: string): number | null {
    const parts = path.split('/').map(part => part.trim()).filter(Boolean)
    if (!parts.length || parts.some(part => part === '.' || part === '..' || /[\\\0\u0000-\u001f]/.test(part))) return null
    let parentId: number | null = null
    for (const part of parts) {
      let row = this.db.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name=? AND smart=0').get(parentId, part) as { id: number } | undefined
      if (!row) {
        const result = this.db.prepare('INSERT INTO folders(name,parent_id,smart,filter_json) VALUES(?,?,0,NULL)').run(part, parentId)
        row = { id: Number(result.lastInsertRowid) }
      }
      parentId = row.id
    }
    return parentId
  }
  async palette(id: number): Promise<{ assetId: number; colours: string[] }> {
    const cached = this.db.prepare('SELECT colours_json AS colours FROM palettes WHERE asset_id=?').get(id) as { colours: string } | undefined
    if (cached) return { assetId: id, colours: JSON.parse(cached.colours) as string[] }
    const row = this.db.prepare('SELECT mime_type FROM assets WHERE id=?').get(id) as { mime_type: string } | undefined
    if (!row) throw new Error('Asset not found')
    let path: string
    if (row.mime_type.startsWith('video/')) {
      // Palette comes from the captured poster frame; until one exists there
      // is nothing to extract, which is not an error.
      try { path = this.thumbnailPath(id) } catch { return { assetId: id, colours: [] } }
    } else path = this.imagePath(id)
    const { data, info } = await sharp(path, { animated: false }).resize(48, 48, { fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    const bins = new Map<number, number>()
    for (let offset = 0; offset + 2 < data.length; offset += info.channels) {
      const r = Math.round((data[offset] ?? 0) / 32)
      const g = Math.round((data[offset + 1] ?? 0) / 32)
      const b = Math.round((data[offset + 2] ?? 0) / 32)
      const key = (r << 16) | (g << 8) | b
      bins.set(key, (bins.get(key) ?? 0) + 1)
    }
    const colours = [...bins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([key]) => `#${[key >> 16, (key >> 8) & 255, key & 255].map(v => Math.min(255, v * 32 + 16).toString(16).padStart(2, '0')).join('')}`)
    this.db.prepare('INSERT OR REPLACE INTO palettes(asset_id,colours_json) VALUES(?,?)').run(id, JSON.stringify(colours))
    return { assetId: id, colours }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function normalizePhysicalFolders(db: Database.Database): void {
  const rows = db.prepare('SELECT id,name,parent_id,smart FROM folders ORDER BY id').all() as Array<{ id: number; name: string; parent_id: number | null; smart: number }>
  const canonicalById = new Map<number, number>()
  const canonicalByName = new Map<string, number>()
  for (const folder of rows) {
    if (folder.smart) { canonicalById.set(folder.id, folder.id); continue }
    const parent = folder.parent_id === null ? null : canonicalById.get(folder.parent_id) ?? folder.parent_id
    const key = `${parent ?? 0}\u0000${folder.name}`
    const canonical = canonicalByName.get(key)
    if (canonical === undefined) {
      canonicalByName.set(key, folder.id)
      canonicalById.set(folder.id, folder.id)
    } else canonicalById.set(folder.id, canonical)
  }
  const transaction = db.transaction(() => {
    const relink = db.prepare('UPDATE folders SET parent_id=? WHERE id=?')
    for (const folder of rows) {
      if (folder.parent_id !== null) {
        const parent = canonicalById.get(folder.parent_id) ?? folder.parent_id
        if (parent !== folder.parent_id) relink.run(parent, folder.id)
      }
    }
    const memberships = db.prepare('SELECT asset_id,folder_id FROM asset_folders').all() as Array<{ asset_id: number; folder_id: number }>
    const add = db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES(?,?)')
    for (const membership of memberships) add.run(membership.asset_id, canonicalById.get(membership.folder_id) ?? membership.folder_id)
    const remove = db.prepare('DELETE FROM folders WHERE id=?')
    for (const folder of rows) if (canonicalById.get(folder.id) !== folder.id) remove.run(folder.id)
  })
  transaction()
}
const smartFields: Record<SmartRule['field'], string> = {
  name: 'a.name', tag: 'st.name',
  notes: 'a.notes', rating: 'a.rating', size: 'a.size', createdAt: 'date(a.created_at)', mimeType: 'a.mime_type',
  used: 'EXISTS(SELECT 1 FROM usages su WHERE su.asset_id=a.id)', favourite: 'a.favourite',
  licenceType: 'a.licence_type', licenceProvider: 'a.licence_provider',
  licenceExpired: "(a.licence_expiry IS NOT NULL AND date(a.licence_expiry) < date('now','localtime'))",
  licenceExpiringDays: "CAST(julianday(date(a.licence_expiry)) - julianday(date('now','localtime')) AS INTEGER)",
  usageCount: '(SELECT COUNT(*) FROM usages su WHERE su.asset_id=a.id)',
}
function validateSmartFilter(value: unknown, depth = 0): asserts value is SmartGroup {
  if (depth > 8 || !isRecord(value) || (value.op !== 'AND' && value.op !== 'OR') || !Array.isArray(value.children) || value.children.length === 0 || value.children.length > 30) throw new Error('Invalid smart folder filter')
  for (const child of value.children) {
    if (isRecord(child) && typeof child.op === 'string') validateSmartFilter(child, depth + 1)
    else {
      if (!isRecord(child) || !Object.hasOwn(smartFields, String(child.field)) ||
        !['contains','equals','gte','lte','before','after','is'].includes(String(child.operator)) ||
        !['string','number','boolean'].includes(typeof child.value)) throw new Error('Invalid smart folder rule')
      const rule = child as unknown as SmartRule
      const allowed: Record<SmartRule['field'], SmartRule['operator'][]> = {
        name: ['contains','equals'], tag: ['contains','equals'], notes: ['contains','equals'], mimeType: ['contains','equals'],
        rating: ['equals','gte','lte'], size: ['equals','gte','lte'], createdAt: ['before','after','equals'], used: ['is'], favourite: ['is'],
        licenceType: ['equals'], licenceProvider: ['contains','equals'], licenceExpired: ['is'],
        licenceExpiringDays: ['equals','gte','lte'], usageCount: ['equals','gte','lte'],
      }
      if (!allowed[rule.field].includes(rule.operator)) throw new Error(`Unsupported ${rule.operator} comparison for ${rule.field}`)
      if ((rule.field === 'used' || rule.field === 'favourite' || rule.field === 'licenceExpired') && typeof rule.value !== 'boolean') throw new Error(`${rule.field} rule must use a boolean value`)
      if ((rule.field === 'rating' || rule.field === 'size' || rule.field === 'licenceExpiringDays' || rule.field === 'usageCount') && (typeof rule.value !== 'number' || !Number.isFinite(rule.value) || rule.value < 0 || (rule.field === 'rating' && (!Number.isInteger(rule.value) || rule.value > 5)))) throw new Error(`Invalid ${rule.field} value`)
      if (rule.field === 'licenceType' && (typeof rule.value !== 'string' || !licenceTypes.includes(rule.value as LicenceType))) throw new Error('Licence type rule must be free, premium, editorial, extended or other')
      if ((rule.field === 'name' || rule.field === 'tag' || rule.field === 'notes' || rule.field === 'mimeType' || rule.field === 'licenceProvider') && typeof rule.value !== 'string') throw new Error(`${rule.field} rule must use text`)
      if (typeof rule.value === 'string' && rule.value.length > 120) throw new Error('Smart folder text values cannot exceed 120 characters')
      if (rule.field === 'createdAt' && (typeof rule.value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rule.value) || Number.isNaN(Date.parse(rule.value)))) throw new Error('Date rule must use YYYY-MM-DD')
    }
  }
}
function compileSmartFilter(group: SmartGroup): { sql: string; params: (string | number)[] } {
  const parts: string[] = []
  const params: (string | number)[] = []
  for (const child of group.children) {
    if ('children' in child) {
      const nested = compileSmartFilter(child)
      parts.push(`(${nested.sql})`); params.push(...nested.params)
      continue
    }
    const field = smartFields[child.field]
    if (child.field === 'tag') {
      if (child.operator !== 'contains' && child.operator !== 'equals') throw new Error('Tag filters support contains or equals')
      parts.push(`EXISTS(SELECT 1 FROM asset_tags sat JOIN tags st ON st.id=sat.tag_id WHERE sat.asset_id=a.id AND ${field} ${child.operator === 'contains' ? 'LIKE' : '='} ?)`)
      params.push(child.operator === 'contains' ? `%${String(child.value).slice(0, 120)}%` : String(child.value).slice(0, 120))
    } else if (child.field === 'used' || child.field === 'favourite' || child.field === 'licenceExpired') {
      if (child.operator !== 'is' || typeof child.value !== 'boolean') throw new Error(`${child.field} rule must test true or false`)
      parts.push(child.field === 'favourite' ? `${field} = ${child.value ? 1 : 0}` : child.value ? field : `NOT ${field}`)
    } else if (child.field === 'licenceExpiringDays') {
      const op: Record<string, string> = { equals: '=', gte: '>=', lte: '<=' }
      if (!op[child.operator] || typeof child.value !== 'number') throw new Error('Licence expiring rule must compare a number of days')
      parts.push(`(a.licence_expiry IS NOT NULL AND ${field} >= 0 AND ${field} ${op[child.operator]} ?)`)
      params.push(Math.floor(child.value))
    } else {
      const op: Record<SmartRule['operator'], string> = { contains: 'LIKE', equals: '=', gte: '>=', lte: '<=', before: '<', after: '>', is: '=' }
      if (child.operator === 'contains') parts.push(`${field} LIKE ?`)
      else parts.push(`${field} ${op[child.operator]} ?`)
      const value = child.operator === 'contains' ? `%${String(child.value).slice(0, 120)}%` : child.value
      if (typeof value === 'boolean') params.push(value ? 1 : 0)
      else params.push(value)
    }
  }
  return { sql: parts.join(group.op === 'AND' ? ' AND ' : ' OR '), params }
}

function exists(path: string): boolean { try { statSync(path); return true } catch { return false } }
class ImportStageError extends Error {
  constructor(readonly category: ImportFailureCategory, message: string) { super(message); this.name = 'ImportStageError' }
}
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 240)
  return typeof error === 'string' ? error.slice(0, 240) : 'Unexpected system error'
}
function safeErrorMessage(error: unknown, ...paths: string[]): string {
  let message = errorMessage(error)
  for (const path of paths) {
    if (path) message = message.replaceAll(path, basename(path))
  }
  return message
}
function assertDirectoryPath(root: string, destination: string, create: boolean): void {
  let current = resolve(root)
  const parts = relative(root, destination).split(sep).filter(Boolean)
  for (const part of parts) {
    current = join(current, part)
    try {
      const info = lstatSync(current)
      if (info.isSymbolicLink() || !info.isDirectory() || !isWithin(root, realpathSync(current))) throw new Error('Destination path contains an unsafe directory')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!create) return
      mkdirSync(current)
    }
  }
}
function isWithin(root: string, path: string): boolean {
  const relativePath = relative(resolve(root), resolve(path))
  return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`))
}
export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}
export function validateCatalogueExport(value: unknown): CatalogueExport {
  if (!isRecord(value) || value.app !== 'stockroom' || value.version !== 1 || !Array.isArray(value.assets) || value.assets.length > 200_000) {
    throw new Error('This is not a Stockroom catalogue export (version 1)')
  }
  const text = (v: unknown, max: number): string => typeof v === 'string' ? v.slice(0, max) : ''
  const assets = value.assets.map((raw: unknown) => {
    if (!isRecord(raw) || typeof raw.relativePath !== 'string' || !raw.relativePath) throw new Error('Catalogue export contains an asset without a path')
    const licenceType: LicenceType | '' = licenceTypes.includes(raw.licenceType as LicenceType) ? raw.licenceType as LicenceType : ''
    const expiry = typeof raw.licenceExpiry === 'string' && isValidDateString(raw.licenceExpiry) ? raw.licenceExpiry : null
    return {
      id: 0, name: text(raw.name, 500), relativePath: raw.relativePath.slice(0, 4096),
      mimeType: text(raw.mimeType, 100), size: typeof raw.size === 'number' ? raw.size : 0,
      width: typeof raw.width === 'number' ? raw.width : null, height: typeof raw.height === 'number' ? raw.height : null,
      createdAt: text(raw.createdAt, 40), rating: typeof raw.rating === 'number' && raw.rating >= 0 && raw.rating <= 5 ? Math.floor(raw.rating) : 0,
      notes: text(raw.notes, 10000), sourceUrl: /^https?:\/\//i.test(text(raw.sourceUrl, 2048)) ? text(raw.sourceUrl, 2048) : '',
      trashedAt: null, favourite: raw.favourite === true,
      duration: typeof raw.duration === 'number' ? raw.duration : null,
      tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string').slice(0, 200) : [],
      hash: typeof raw.hash === 'string' && /^[0-9a-f]{64}$/i.test(raw.hash) ? raw.hash.toLowerCase() : '',
      usageCount: 0, licenceProvider: text(raw.licenceProvider, 200), licenceType,
      licenceExpiry: expiry, licenceProof: text(raw.licenceProof, 2000), licenceProofPath: text(raw.licenceProofPath, 4096),
      aiDescription: text(raw.aiDescription, 10000),
      trashed: raw.trashed === true,
      folders: Array.isArray(raw.folders) ? raw.folders.filter((f): f is string => typeof f === 'string').slice(0, 100) : [],
      usages: Array.isArray(raw.usages) ? raw.usages.filter(isRecord).slice(0, 1000).map(u => ({
        client: text(u.client, 120), project: text(u.project, 120),
        usedAt: typeof u.usedAt === 'string' && !Number.isNaN(Date.parse(u.usedAt)) ? u.usedAt.slice(0, 40) : '1970-01-01',
        note: text(u.note, 2000), commercial: u.commercial === true,
      })) : [],
    }
  })
  return { app: 'stockroom', version: 1, exportedAt: text(value.exportedAt, 40), schemaVersion: typeof value.schemaVersion === 'number' ? value.schemaVersion : 0, folders: [], assets }
}
export function catalogueToCsv(catalogue: CatalogueExport): string {
  const cell = (v: string | number | boolean | null): string => {
    const text = v === null ? '' : String(v)
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  const header = ['name','relativePath','mimeType','size','width','height','createdAt','rating','favourite','trashed','tags','folders','notes','sourceUrl','hash','licenceProvider','licenceType','licenceExpiry','licenceProof','licenceProofPath','aiDescription','usageCount']
  const lines = catalogue.assets.map(a => [a.name,a.relativePath,a.mimeType,a.size,a.width,a.height,a.createdAt,a.rating,a.favourite,a.trashed,a.tags.join('; '),a.folders.join('; '),a.notes,a.sourceUrl,a.hash,a.licenceProvider,a.licenceType,a.licenceExpiry,a.licenceProof,a.licenceProofPath,a.aiDescription,a.usages.length].map(cell).join(','))
  return [header.join(','), ...lines].join('\n') + '\n'
}
export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    if (!(chunk instanceof Uint8Array)) throw new Error('Unexpected non-binary file data')
    hash.update(chunk)
  }
  return hash.digest('hex')
}
function mimeFor(extension: string): string {
  switch (extension.toLowerCase()) {
    case '.jpg': case '.jpeg': return 'image/jpeg'
    case '.png': return 'image/png'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    case '.mp4': case '.m4v': return 'video/mp4'
    case '.mov': return 'video/quicktime'
    case '.webm': return 'video/webm'
    case '.mkv': return 'video/x-matroska'
    case '.avi': return 'video/x-msvideo'
    default: throw new Error('Unsupported file type')
  }
}
