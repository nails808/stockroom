export type AssetType = 'image' | 'video'
/** Per-asset stock licence type; '' means not recorded yet. */
export type LicenceType = 'free' | 'premium' | 'editorial' | 'extended' | 'other'
export const licenceTypes: LicenceType[] = ['free', 'premium', 'editorial', 'extended', 'other']
export type Asset = {
  id: number
  name: string
  relativePath: string
  mimeType: string
  size: number
  width: number | null
  height: number | null
  createdAt: string
  rating: number
  notes: string
  sourceUrl: string
  trashedAt: string | null
  favourite: boolean
  duration: number | null
  tags: string[]
  used: boolean
  hash: string
  usageCount: number
  licenceProvider: string
  licenceType: LicenceType | ''
  licenceExpiry: string | null
  licenceProof: string
  licenceProofPath: string
  /** Persisted AI description (schema v6); '' until described. */
  aiDescription: string
}
export type LibraryInfo = { root: string; count: number }
export type ListQuery = { search: string; tag: string; type: string; used: string; favourite?: boolean; folder: string; folderId?: number; smartFolderId?: number; paletteColor?: string; paletteTolerance?: number; trash: boolean; dateFrom?: string; dateTo?: string; minSize?: number; maxSize?: number; cursor?: number; limit?: number; licenceType?: LicenceType | ''; licenceExpiry?: '' | 'expired' | 'expiring'; licenceExpiringDays?: number; semantic?: boolean; sort?: 'newest' | 'mostUsed' | 'leastUsed'; minUsageCount?: number }
export type AssetUpdate = { id: number; rating?: number; favourite?: boolean; notes?: string; sourceUrl?: string; tags?: string[]; licenceProvider?: string; licenceType?: LicenceType | ''; licenceExpiry?: string | null; licenceProof?: string; licenceProofPath?: string; aiDescription?: string }
/** Bulk edit applied to the current multi-selection (see App.tsx `selection`). Phase 2 bulk export should reuse that same selection state. */
export type BulkUpdate = { ids: number[]; addTags?: string[]; removeTags?: string[]; rating?: number; favourite?: boolean; folderId?: number }
export type LicenceSummary = { expired: number; expiringSoon: number; editorialCommercial: number }
export type ExportFormat = 'jpeg' | 'png' | 'webp'
export type AltTextMode = 'none' | 'sidecar' | 'filename' | 'both'
export type ExportOptions = { ids: number[]; format: ExportFormat; maxDimension: number; quality: number; altTextMode: AltTextMode }
export type ExportFileResult = { id: number; name: string; outputPath: string | null; sidecarPath: string | null; error: string | null }
export type ExportReport = { destination: string; exported: number; failed: number; results: ExportFileResult[] }
export type ExportProgress = { done: number; total: number; currentName: string }
export type WatchFolder = { path: string; enabled: boolean; exists: boolean }
export type CatalogueAsset = Omit<Asset, 'used'> & { trashed: boolean; folders: string[]; usages: Array<Omit<Usage, 'id'>> }
export type CatalogueExport = { app: 'stockroom'; version: 1; exportedAt: string; schemaVersion: number; folders: Array<{ name: string; parentName: string | null; smart: boolean; filter: string | null }>; assets: CatalogueAsset[] }
export type CatalogueImportReport = { dryRun: boolean; matched: number; updated: number; unmatched: number; skipped: number }
export type Usage = { id: number; client: string; project: string; usedAt: string; note: string; commercial: boolean }
export type DuplicateGroup = { hash: string; assets: Asset[] }
export type Folder = { id: number; name: string; parentId: number | null; smart: boolean; filter: string | null }
export type AssetPage = { assets: Asset[]; nextCursor: number | null; hasMore: boolean }
export type Palette = { assetId: number; colours: string[] }
export type MoveResult = { moved: number; failed: number; preview: string[]; collisions: string[]; failures: string[]; approvalToken?: string }
export type SmartRule = { field: 'name' | 'tag' | 'notes' | 'rating' | 'size' | 'createdAt' | 'mimeType' | 'used' | 'favourite' | 'licenceType' | 'licenceProvider' | 'licenceExpired' | 'licenceExpiringDays' | 'usageCount'; operator: 'contains' | 'equals' | 'gte' | 'lte' | 'before' | 'after' | 'is'; value: string | number | boolean }
export type SmartGroup = { op: 'AND' | 'OR'; children: Array<SmartGroup | SmartRule> }
export type ImportProgress = { jobId: string; visited: number; imported: number; skipped: number; currentPath: string }
export type ImportFailureCategory = 'unsupported' | 'unsafe' | 'not-found' | 'read' | 'copy' | 'invalid-image' | 'invalid-video' | 'metadata' | 'thumbnail' | 'database' | 'limit' | 'unknown'
export type ImportFailure = { file: string; category: ImportFailureCategory; reason: string }
export type ImportResult = { imported: number; skipped: number; cancelled: boolean; failureCount: number; failures: ImportFailure[] }
export type LicenceStatus = {
  state: 'checking' | 'active' | 'offline-grace' | 'inactive'
  message?: string
  purchaseUrl: string
  /** Masked serial for display (last group only); never the full serial. */
  maskedSerial?: string
  activatedAt?: string
  lastValidatedAt?: string
  /** End of the offline grace window from the last validation. */
  graceEndsAt?: string
}
export type Bridge = {
  licence: {
    status(): Promise<LicenceStatus>
    activate(serial: string): Promise<LicenceStatus>
    deactivate(): Promise<LicenceStatus>
    openPurchase(): Promise<void>
    onChanged(callback: (status: LicenceStatus) => void): () => void
  }
  library: {
    choose(): Promise<LibraryInfo | null>
    current(): Promise<LibraryInfo | null>
  }
  assets: {
    list(query: ListQuery): Promise<AssetPage>
    importFiles(paths: string[] | undefined, jobId: string, onProgress: (progress: ImportProgress) => void): Promise<ImportResult>
    cancelImport(jobId: string): Promise<void>
    imageUrl(id: number): string
    originalUrl(id: number): string
    setVideoMetadata(input: { id: number; width: number | null; height: number | null; duration: number | null; posterJpegBase64?: string }): Promise<void>
    update(input: AssetUpdate): Promise<void>
    trash(ids: number[]): Promise<void>
    trashPermanently(ids: number[], confirmed: boolean): Promise<void>
    restore(ids: number[]): Promise<void>
    purge(ids: number[]): Promise<void>
    duplicates(): Promise<DuplicateGroup[]>
    usages(id: number): Promise<Usage[]>
    addUsage(input: Omit<Usage, 'id'> & { assetId: number }): Promise<{ warning: string | null }>
    deleteUsage(id: number): Promise<void>
    updateUsage(input: Usage): Promise<{ warning: string | null }>
    palette(id: number): Promise<Palette>
    describeImage(id: number, consent: boolean): Promise<string>
    suggestTags(id: number, consent: boolean): Promise<string[]>
    exportAssets(options: ExportOptions, onProgress: (progress: ExportProgress) => void): Promise<ExportReport | null>
    move(ids: number[], destination: string, previewOnly: boolean, approvalToken?: string): Promise<MoveResult>
    bulkUpdate(input: BulkUpdate): Promise<{ updated: number }>
    licenceSummary(): Promise<LicenceSummary>
    /** Fires when watch-folder auto-import changes the catalogue. */
    onChanged(callback: () => void): () => void
  }
  watchFolders: {
    list(): Promise<WatchFolder[]>
    add(): Promise<WatchFolder[] | null>
    remove(path: string): Promise<WatchFolder[]>
    setEnabled(path: string, enabled: boolean): Promise<WatchFolder[]>
  }
  backup: {
    exportCatalogue(format: 'json' | 'csv'): Promise<string | null>
    importCatalogue(dryRun: boolean): Promise<CatalogueImportReport | null>
  }
  folders: {
    list(): Promise<Folder[]>
    create(input: { name: string; parentId?: number; filter?: string }): Promise<Folder>
    updateSmart(input: { id: number; name: string; filter: string }): Promise<void>
    assign(assetId: number, folderId: number): Promise<void>
    unassign(assetId: number, folderId: number): Promise<void>
    assetFolders(assetId: number): Promise<number[]>
    remove(folderId: number): Promise<void>
  }
  settings: {
    get(): Promise<{ theme: 'light' | 'dark' | 'system'; deleteOnTrash: boolean; aiEnabled: boolean; aiEndpoint: string; aiModel: string; hasAiSecret: boolean; aiAutoApplyTags: boolean; bridgeEnabled: boolean; bridgeToken: string; bridgePort: number }>
    update(input: { theme?: 'light' | 'dark' | 'system'; deleteOnTrash?: boolean; aiEnabled?: boolean; aiEndpoint?: string; aiModel?: string; aiAutoApplyTags?: boolean; bridgeEnabled?: boolean }): Promise<void>
    /** Fires when Settings is opened from the native application menu. */
    onOpen(callback: () => void): () => void
    regenerateBridgeToken(): Promise<string>
    openExtensionFolder(): Promise<string>
    setSecretFromFile(): Promise<boolean>
    clearSecret(): Promise<void>
  }
}
