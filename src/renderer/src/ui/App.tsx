import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactElement } from 'react'
import { Archive, Check, ChevronDown, CirclePlus, Clock3, Files, Folder, FolderOpen, Heart, Import, LayoutGrid, Pencil, Play, Search, Settings2, Star, Tag, Trash2, Undo2, X } from 'lucide-react'
import { licenceTypes, type Asset, type DuplicateGroup, type Folder as AssetFolder, type ImportProgress, type ImportResult, type LibraryInfo, type LicenceStatus, type LicenceSummary, type LicenceType, type ListQuery, type SmartGroup, type SmartRule, type Usage, type WatchFolder, type AltTextMode, type ExportFormat, type ExportProgress, type ExportReport } from '../../../shared/types'
import { isTypingTarget, nextGridIndex, shortcutHelp, type GridKey } from './keyboard'
import { SETTINGS_TABS, nextSettingsTab, type SettingsTab } from './settings-tabs'
import { directoryStatusLabel, shouldPromptForDirectory } from './directory-prompt'

const emptyQuery: ListQuery = { search: '', tag: '', type: '', used: '', favourite: false, folder: '', trash: false, licenceType: '', licenceExpiry: '', licenceExpiringDays: 30, sort: 'newest', paletteTolerance: 20, semantic: false }
/** Days from today until a YYYY-MM-DD licence expiry; negative = expired. */
function licenceDaysLeft(expiry: string | null): number | null {
  if (!expiry) return null
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const end = new Date(`${expiry}T00:00:00`)
  return Number.isNaN(end.getTime()) ? null : Math.round((end.getTime() - today.getTime()) / 86_400_000)
}
function formatLicenceDate(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
const isVideo = (asset: Asset): boolean => asset.mimeType.startsWith('video/')
function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}
/**
 * Capture a poster frame + metadata for a video asset with an offscreen
 * HTML5 video element (no bundled ffmpeg). Resolves null when the codec
 * cannot be decoded by Chromium (e.g. some MKV/AVI files).
 */
function captureVideoPoster(asset: Asset): Promise<{ width: number; height: number; duration: number; posterJpegBase64?: string } | null> {
  return new Promise(resolvePromise => {
    const video = document.createElement('video')
    video.muted = true; video.playsInline = true; video.preload = 'auto'
    let settled = false
    const finish = (value: { width: number; height: number; duration: number; posterJpegBase64?: string } | null): void => {
      if (settled) return; settled = true; video.removeAttribute('src'); video.load(); resolvePromise(value)
    }
    const timer = setTimeout(() => finish(null), 10_000)
    video.onerror = () => { clearTimeout(timer); finish(null) }
    video.onloadedmetadata = () => {
      const target = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(1, video.duration / 10) : 0
      if (target > 0) video.currentTime = target
      else video.dispatchEvent(new Event('seeked'))
    }
    video.onseeked = () => {
      clearTimeout(timer)
      try {
        const scale = Math.min(1, 640 / Math.max(1, video.videoWidth))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
        const posterJpegBase64 = canvas.toDataURL('image/jpeg', 0.8).split(',')[1]
        finish({ width: video.videoWidth, height: video.videoHeight, duration: video.duration, posterJpegBase64 })
      } catch { finish({ width: video.videoWidth, height: video.videoHeight, duration: video.duration }) }
    }
    video.src = window.stocky.assets.originalUrl(asset.id)
  })
}
function App(): ReactElement {
  const [library, setLibrary] = useState<LibraryInfo | null>(null)
  const [libraryChecked, setLibraryChecked] = useState(false)
  const [directoryPromptDismissed, setDirectoryPromptDismissed] = useState(false)
  const [licence, setLicence] = useState<LicenceStatus | null>(null)
  const [serialInput, setSerialInput] = useState('')
  const [licenceError, setLicenceError] = useState('')
  const [licenceBusy, setLicenceBusy] = useState(false)
  useEffect(() => {
    void window.stocky.licence.status().then(setLicence).catch(() => setLicence({ state: 'inactive', purchaseUrl: '' }))
    return window.stocky.licence.onChanged(setLicence)
  }, [])
  const licensed = licence?.state === 'active' || licence?.state === 'offline-grace'
  const directoryPromptOpen = shouldPromptForDirectory({ licensed, libraryChecked, hasLibrary: library !== null, dismissed: directoryPromptDismissed })
  async function activateLicence(): Promise<void> {
    setLicenceBusy(true); setLicenceError('')
    try { setLicence(await window.stocky.licence.activate(serialInput)); setSerialInput('') }
    catch (e) { setLicenceError(message(e)) }
    finally { setLicenceBusy(false) }
  }
  const [assets, setAssets] = useState<Asset[]>([])
  const contentRef = useRef<HTMLElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [folderRecords, setFolderRecords] = useState<AssetFolder[]>([])
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => {
    const saved = localStorage.getItem('stockroom-theme')
    return saved === 'light' || saved === 'dark' ? saved : 'system'
  })
  useEffect(() => {
    localStorage.setItem('stockroom-theme', theme)
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => { document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])
  const [query, setQuery] = useState<ListQuery>(emptyQuery)
  const [selected, setSelected] = useState<Asset | null>(null)
  const [selection, setSelection] = useState<number[]>([])
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null)
  const [importReport, setImportReport] = useState<ImportResult | null>(null)
  const [duplicates, setDuplicates] = useState<DuplicateGroup[] | null>(null)
  const [usages, setUsages] = useState<Usage[]>([])
  const [dragging, setDragging] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const [showFilters, setShowFilters] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('directory')
  const [confirmDeactivate, setConfirmDeactivate] = useState(false)
  const [deactivateBusy, setDeactivateBusy] = useState(false)
  const [deleteOnTrash, setDeleteOnTrash] = useState(false)
  const [aiEndpoint, setAiEndpoint] = useState('')
  const [aiModel, setAiModel] = useState('')
  const [hasAiSecret, setHasAiSecret] = useState(false)
  const [aiEnabled, setAiEnabled] = useState(false)
  const [settingsError, setSettingsError] = useState('')
  const [confirmAction, setConfirmAction] = useState<{ action: 'trash' | 'purge'; ids: number[] } | null>(null)
  const [smartDialog, setSmartDialog] = useState<AssetFolder | 'new' | null>(null)
  const [smartError, setSmartError] = useState('')
  const [smartDelete, setSmartDelete] = useState<AssetFolder | null>(null)
  const [smartDeleteError, setSmartDeleteError] = useState('')
  const [manageSmartOpen, setManageSmartOpen] = useState(false)
  const [moveDialog, setMoveDialog] = useState(false)
  const [moveDestination, setMoveDestination] = useState('')
  const [movePreview, setMovePreview] = useState<Awaited<ReturnType<typeof window.stocky.assets.move>> | null>(null)
  const [moveFailure, setMoveFailure] = useState('')
  const [createFolderOpen, setCreateFolderOpen] = useState(false)
  const [createFolderName, setCreateFolderName] = useState('')
  const [createFolderParent, setCreateFolderParent] = useState('')
  const [createFolderError, setCreateFolderError] = useState('')
  const [licenceSummary, setLicenceSummary] = useState<LicenceSummary | null>(null)
  const [watchFolders, setWatchFolders] = useState<WatchFolder[]>([])
  const [backupMessage, setBackupMessage] = useState('')
  const [aiAutoApplyTags, setAiAutoApplyTags] = useState(false)
  const [bridgeEnabled, setBridgeEnabled] = useState(false)
  const [bridgeToken, setBridgeToken] = useState('')
  const [bridgePort, setBridgePort] = useState(47821)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [exportIds, setExportIds] = useState<number[] | null>(null)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('jpeg')
  const [exportMaxDimension, setExportMaxDimension] = useState(1600)
  const [exportQuality, setExportQuality] = useState(82)
  const [exportAltMode, setExportAltMode] = useState<AltTextMode>('sidecar')
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null)
  const [exportReport, setExportReport] = useState<ExportReport | null>(null)
  const [exportError, setExportError] = useState('')
  const [bulkTag, setBulkTag] = useState('')
  const [bulkFolder, setBulkFolder] = useState('')
  // Anchor for shift-range selection; `selection` (asset ids, view order) is
  // the single multi-select state Phase 2 bulk export should reuse.
  const selectionAnchor = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    if (!library) return
    try { const [info, page, tree, summary] = await Promise.all([window.stocky.library.current(), window.stocky.assets.list(query), window.stocky.folders.list(), window.stocky.assets.licenceSummary().catch(() => null)]); setLibrary(info); setAssets(page.assets); setFolderRecords(tree); setLicenceSummary(summary); setNextCursor(page.nextCursor); setHasMore(page.hasMore); setSelected(current => current ? page.assets.find(a => a.id === current.id) ?? null : null) }
    catch (e) { setError(message(e)) }
  }, [library?.root, query])
  useEffect(() => {
    if (!licensed) return
    void window.stocky.library.current()
      .then(info => { setLibrary(info); setLibraryChecked(true) })
      .catch(e => { setError(message(e)); setLibraryChecked(true) })
  }, [licensed])
  useEffect(() => {
    void window.stocky.settings.get().then(settings => {
      setTheme(settings.theme); setDeleteOnTrash(settings.deleteOnTrash); setAiEnabled(settings.aiEnabled)
      setAiEndpoint(settings.aiEndpoint); setAiModel(settings.aiModel)
      setHasAiSecret(settings.hasAiSecret); setAiAutoApplyTags(settings.aiAutoApplyTags)
      setBridgeEnabled(settings.bridgeEnabled); setBridgeToken(settings.bridgeToken); setBridgePort(settings.bridgePort)
    }).catch(e => setError(message(e)))
  }, [])
  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => window.stocky.assets.onChanged(() => { void refresh(); announce('Watch folder import finished') }), [refresh])
  function openSettings(tab?: SettingsTab): void {
    if (tab) setSettingsTab(tab)
    setSettingsError(''); setConfirmDeactivate(false); setShowSettings(true)
    void window.stocky.licence.status().then(setLicence).catch(() => undefined)
  }
  // Settings from the native menu bar (Stockroom > Settings…).
  useEffect(() => window.stocky.settings.onOpen(() => openSettings()), [])
  // Cmd+, / Ctrl+, opens Settings from anywhere in the app.
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); openSettings() }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])
  useEffect(() => { if (showSettings && licensed) void window.stocky.watchFolders.list().then(setWatchFolders).catch(e => setSettingsError(message(e))) }, [showSettings, licensed])
  useEffect(() => { if (selected) void window.stocky.assets.usages(selected.id).then(setUsages).catch(e => setError(message(e))) }, [selected?.id, assets.length])
  useEffect(() => {
    const content = contentRef.current
    if (!content) return
    const handleScroll = (): void => setScrollTop(content.scrollTop)
    content.addEventListener('scroll', handleScroll, { passive: true })
    const handleResize = (): void => setScrollTop(content.scrollTop)
    window.addEventListener('resize', handleResize)
    return () => { content.removeEventListener('scroll', handleScroll); window.removeEventListener('resize', handleResize) }
  }, [library?.root])
  useEffect(() => {
    const open = showSettings || directoryPromptOpen || Boolean(confirmAction) || Boolean(smartDialog) || Boolean(smartDelete) || manageSmartOpen || moveDialog || createFolderOpen || showShortcuts || exportIds !== null
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"],[role="alertdialog"]')
      if (!dialog) return
      if (!dialog.contains(document.activeElement)) {
        const focusable = dialog.querySelector<HTMLElement>('[autofocus],button:not(:disabled),input:not(:disabled),select:not(:disabled)')
        focusable?.focus()
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        if (smartDelete) setSmartDelete(null)
        else if (confirmAction) setConfirmAction(null)
        else if (moveDialog) setMoveDialog(false)
        else if (manageSmartOpen) setManageSmartOpen(false)
        else if (smartDialog) setSmartDialog(null)
        else if (createFolderOpen) setCreateFolderOpen(false)
        else if (showShortcuts) setShowShortcuts(false)
        else if (exportIds !== null) setExportIds(null)
        else if (showSettings) setShowSettings(false)
        else setDirectoryPromptDismissed(true)
      } else if (event.key === 'Tab') {
        const focusables = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')].filter(item => item.tabIndex >= 0)
        const first = focusables[0]
        const last = focusables.at(-1)
        if (event.shiftKey && document.activeElement === first && last) { event.preventDefault(); last.focus() }
        else if (!event.shiftKey && document.activeElement === last && first) { event.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    const activeDialog = document.querySelector<HTMLElement>('[role="dialog"],[role="alertdialog"]')
    if (activeDialog && !activeDialog.contains(document.activeElement)) activeDialog.querySelector<HTMLElement>('[autofocus],button:not(:disabled),input:not(:disabled),select:not(:disabled)')?.focus()
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [showSettings, directoryPromptOpen, confirmAction, smartDialog, smartDelete, manageSmartOpen, moveDialog, createFolderOpen, showShortcuts, exportIds])

  const allTags = useMemo(() => [...new Set(assets.flatMap(a => a.tags))].sort(), [assets])
  const folders = useMemo(() => [...folderRecords].filter(folder => !folder.smart), [folderRecords])
  const currentCollection = query.trash ? 'Recently deleted' : query.favourite ? 'Favourites' : query.licenceExpiry === 'expired' ? 'Licence expired' : query.licenceExpiry === 'expiring' ? 'Licence expiring soon' : query.sort === 'mostUsed' ? 'Most used' : query.used ? `${query.used === 'used' ? 'Used' : 'Unused'} assets` :
    folders.find(folder => folder.id === query.folderId)?.name ??
    folderRecords.find(folder => folder.id === query.smartFolderId)?.name ??
    (query.folder || query.tag || 'All assets')
  const virtualWindow = useMemo(() => {
    const grid = gridRef.current
    const content = contentRef.current
    if (!grid || !content || assets.length < 80) return { start: 0, end: assets.length, top: 0, bottom: 0 }
    const minimumCell = window.innerWidth <= 440 ? 135 : selected ? 172 : 208
    const columns = Math.max(1, Math.floor((grid.clientWidth + 16) / minimumCell))
    const columnWidth = (grid.clientWidth - (columns - 1) * 16) / columns
    const measuredCard = grid.querySelector<HTMLElement>('.asset-card')
    const rowHeight = measuredCard
      ? measuredCard.getBoundingClientRect().height + Number.parseFloat(getComputedStyle(grid).rowGap || '0')
      : columnWidth / 1.25 + 78
    const gridTop = grid.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop
    const firstRow = Math.max(0, Math.floor(Math.max(0, scrollTop - gridTop) / rowHeight) - 2)
    const visibleRows = Math.ceil((content.clientHeight || window.innerHeight) / rowHeight) + 5
    const totalRows = Math.ceil(assets.length / columns)
    const start = firstRow * columns
    const end = Math.min(assets.length, (firstRow + visibleRows) * columns)
    return { start, end, top: firstRow * rowHeight, bottom: Math.max(0, (totalRows - Math.ceil(end / columns)) * rowHeight) }
  }, [assets, scrollTop, selected])
  const updateQuery = (patch: Partial<ListQuery>): void => { setSelection([]); setQuery(old => ({ ...old, ...patch, cursor: undefined })) }
  async function loadMore(): Promise<void> {
    if (!hasMore || nextCursor === null || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await window.stocky.assets.list({ ...query, cursor: nextCursor })
      setAssets(current => [...current, ...page.assets]); setNextCursor(page.nextCursor); setHasMore(page.hasMore)
    } catch (e) { setError(message(e)) } finally { setLoadingMore(false) }
  }
  const announce = (text: string): void => { setNotice(text); setTimeout(() => setNotice(''), 3600) }
  async function importPaths(paths?: string[]): Promise<void> {
    const jobId = crypto.randomUUID()
    setBusy(true); setError(''); setImportReport(null)
    setImportProgress({ jobId, visited: 0, imported: 0, skipped: 0, currentPath: '' })
    try {
      const result = await window.stocky.assets.importFiles(paths, jobId, setImportProgress)
      if (result.skipped > 0) setImportReport(result)
      announce(`${result.cancelled ? 'Import cancelled' : `Imported ${result.imported} asset${result.imported === 1 ? '' : 's'}`}${result.skipped ? ` · ${result.skipped} skipped; see import details` : ''}`)
      await refresh()
    }
    catch (e) { setError(message(e)) } finally { setBusy(false); setDragging(false); setImportProgress(null) }
  }
  async function chooseLibrary(): Promise<boolean> {
    try {
      const info = await window.stocky.library.choose()
      if (!info) return false
      setLibrary(info); setLibraryChecked(true); setSelected(null); setQuery(emptyQuery); setDuplicates(null)
      announce(`Asset directory set to ${info.root}`)
      return true
    } catch (e) { setError(message(e)); setSettingsError(message(e)); return false }
  }
  function handleDrop(event: DragEvent<HTMLElement>): void {
    event.preventDefault(); setDragging(false)
    try {
      const paths = window.stocky.assets.pathsFromFiles(Array.from(event.dataTransfer.files))
      if (paths.length) void importPaths(paths)
      else setError('No local file paths were available from that drop. Drop files from Finder or use Import assets.')
    } catch (error) { setError(`Could not read the dropped file paths: ${message(error)}`) }
  }
  async function withSelection(action: 'trash' | 'restore' | 'purge'): Promise<void> {
    if (!selection.length) return
    if (action === 'purge' || (action === 'trash' && deleteOnTrash)) { setConfirmAction({ action, ids: selection }); return }
    await executeSelectionAction(action, selection)
  }
  /**
   * Grid selection: plain click opens the detail panel and anchors;
   * Cmd/Ctrl-click toggles one asset in `selection`; Shift-click selects
   * the range from the anchor to the clicked asset (in current view order).
   * The checkbox mirrors Cmd/Ctrl-toggle, with Shift for ranges.
   */
  function handleCardSelect(asset: Asset, index: number, event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): void {
    if (event.shiftKey && selectionAnchor.current !== null) {
      const [from, to] = [Math.min(selectionAnchor.current, index), Math.max(selectionAnchor.current, index)]
      setSelection(assets.slice(from, to + 1).map(item => item.id))
      setSelected(asset)
      return
    }
    selectionAnchor.current = index
    if (event.metaKey || event.ctrlKey) {
      setSelection(current => current.includes(asset.id) ? current.filter(id => id !== asset.id) : [...current, asset.id])
    }
    setSelected(asset)
  }
  function handleCardCheck(asset: Asset, index: number, shiftKey: boolean): void {
    if (shiftKey && selectionAnchor.current !== null) {
      const [from, to] = [Math.min(selectionAnchor.current, index), Math.max(selectionAnchor.current, index)]
      setSelection(assets.slice(from, to + 1).map(item => item.id))
      return
    }
    selectionAnchor.current = index
    setSelection(current => current.includes(asset.id) ? current.filter(id => id !== asset.id) : [...current, asset.id])
  }
  async function bulkApply(patch: { addTags?: string[]; removeTags?: string[]; rating?: number; favourite?: boolean; folderId?: number }, done: string): Promise<void> {
    if (!selection.length) return
    try {
      const { updated } = await window.stocky.assets.bulkUpdate({ ids: selection, ...patch })
      announce(`${done} (${updated} asset${updated === 1 ? '' : 's'})`)
      await refresh()
    } catch (e) { setError(message(e)) }
  }
  async function runExport(): Promise<void> {
    if (!exportIds?.length) return
    setExportError(''); setExportReport(null)
    setExportProgress({ done: 0, total: exportIds.length, currentName: '' })
    try {
      const report = await window.stocky.assets.exportAssets(
        { ids: exportIds, format: exportFormat, maxDimension: exportMaxDimension, quality: exportQuality, altTextMode: exportAltMode },
        setExportProgress)
      if (report) {
        setExportReport(report)
        announce(`Exported ${report.exported} file${report.exported === 1 ? '' : 's'}${report.failed ? ` · ${report.failed} failed` : ''}`)
      }
    } catch (e) { setExportError(message(e)) } finally { setExportProgress(null) }
  }
  async function executeSelectionAction(action: 'trash' | 'restore' | 'purge', ids: number[]): Promise<void> {
    try {
      if (action === 'trash') {
        if (deleteOnTrash) await window.stocky.assets.trashPermanently(ids, true)
        else await window.stocky.assets.trash(ids)
      }
      if (action === 'restore') await window.stocky.assets.restore(ids)
      if (action === 'purge') await window.stocky.assets.purge(ids)
      setSelection([]); setSelected(null); await refresh()
    } catch (e) { setError(message(e)) }
  }
  async function updateAsset(input: { rating?: number; notes?: string; sourceUrl?: string; tags?: string[]; favourite?: boolean; licenceProvider?: string; licenceType?: LicenceType | ''; licenceExpiry?: string | null; licenceProof?: string; licenceProofPath?: string }): Promise<void> {
    if (!selected) return
    try { await window.stocky.assets.update({ id: selected.id, ...input }); await refresh() } catch (e) { setError(message(e)) }
  }
  async function toggleFavourite(asset: Asset): Promise<void> {
    const favourite = !asset.favourite
    setAssets(current => current.map(item => item.id === asset.id ? { ...item, favourite } : item))
    setSelected(current => current?.id === asset.id ? { ...current, favourite } : current)
    try {
      await window.stocky.assets.update({ id: asset.id, favourite })
      if (query.favourite && !favourite) await refresh()
    } catch (e) { setError(message(e)); await refresh() }
  }
  // Keyboard-first navigation. Ignored while typing in inputs (existing
  // pattern) and while a dialog is open (dialogs handle their own Esc/Tab).
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target as HTMLElement | null)) return
      if (showSettings || confirmAction || smartDialog || smartDelete || manageSmartOpen || moveDialog || createFolderOpen || showShortcuts || exportIds !== null) return
      const key = event.key
      if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'a') {
        event.preventDefault()
        selectionAnchor.current = 0
        setSelection(assets.map(asset => asset.id))
        announce(`Selected ${assets.length} loaded assets`)
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const gridKeys: GridKey[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
      if (gridKeys.includes(key as GridKey)) {
        if (!assets.length) return
        event.preventDefault()
        const grid = gridRef.current
        const minimumCell = window.innerWidth <= 440 ? 135 : selected ? 172 : 208
        const columns = grid ? Math.max(1, Math.floor((grid.clientWidth + 16) / minimumCell)) : 1
        const current = selected ? assets.findIndex(asset => asset.id === selected.id) : -1
        const next = nextGridIndex(current, key as GridKey, columns, assets.length)
        const asset = assets[next]
        if (asset) {
          selectionAnchor.current = next
          setSelected(asset)
          requestAnimationFrame(() => document.querySelector('.asset-card.selected')?.scrollIntoView({ block: 'nearest' }))
        }
        return
      }
      if (key === 'Enter' || key === ' ') {
        const asset = selected ?? assets[0]
        if (!asset) return
        event.preventDefault()
        // Enter opens detail; Space toggles it.
        if (key === ' ' && selected?.id === asset.id) setSelected(null)
        else setSelected(asset)
        return
      }
      if (key === 'Escape') {
        if (selection.length) setSelection([])
        else if (selected) setSelected(null)
        return
      }
      if (key === '?') { event.preventDefault(); setShowShortcuts(true); return }
      if (key.toLowerCase() === 't') {
        if (!selected && !assets[0]) return
        event.preventDefault()
        if (!selected) setSelected(assets[0] ?? null)
        setTimeout(() => document.getElementById('tags')?.focus(), 60)
        return
      }
      if (!selected) return
      if (key.toLowerCase() === 'f') { event.preventDefault(); void toggleFavourite(selected); return }
      if (/^[0-5]$/.test(key)) {
        event.preventDefault()
        void updateAsset({ rating: Number(key) })
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  })
  // Capture poster frames/metadata for videos that do not have them yet.
  const posterAttempts = useRef(new Set<number>())
  useEffect(() => {
    const pending = assets.filter(asset => isVideo(asset) && asset.duration === null && !posterAttempts.current.has(asset.id)).slice(0, 12)
    if (!pending.length) return
    let cancelled = false
    void (async () => {
      for (const asset of pending) {
        if (cancelled) return
        posterAttempts.current.add(asset.id)
        const captured = await captureVideoPoster(asset)
        if (!captured || cancelled) continue
        try {
          await window.stocky.assets.setVideoMetadata({ id: asset.id, ...captured })
          const patch = { width: captured.width || null, height: captured.height || null, duration: captured.duration || null }
          setAssets(current => current.map(item => item.id === asset.id ? { ...item, ...patch } : item))
          setSelected(current => current?.id === asset.id ? { ...current, ...patch } : current)
        } catch { /* poster capture is best-effort */ }
      }
    })()
    return () => { cancelled = true }
  }, [assets])
  async function scanDuplicates(): Promise<void> {
    setBusy(true)
    try { setDuplicates(await window.stocky.assets.duplicates()); announce('Duplicate scan complete') } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  async function addUsage(form: FormData): Promise<void> {
    if (!selected) return
    try {
      const { warning } = await window.stocky.assets.addUsage({ assetId: selected.id, client: String(form.get('client') ?? ''), project: String(form.get('project') ?? ''), usedAt: String(form.get('usedAt') ?? ''), note: '', commercial: form.get('commercial') === 'on' })
      if (warning) setError(warning)
      setUsages(await window.stocky.assets.usages(selected.id)); await refresh()
    } catch (e) { setError(message(e)) }
  }
  function folderPath(id: number): string {
    const selectedFolder = folders.find(folder => folder.id === id)
    if (!selectedFolder) throw new Error('Choose a destination folder')
    const parent = selectedFolder.parentId === null ? '' : folderPath(selectedFolder.parentId)
    return parent ? `${parent}/${selectedFolder.name}` : selectedFolder.name
  }
  async function previewMove(): Promise<void> {
    try {
      const result = await window.stocky.assets.move(selection, folderPath(Number(moveDestination)), true)
      setMovePreview(result)
      setMoveFailure('')
    } catch (e) { setMoveFailure(message(e)) }
  }
  async function executeMove(): Promise<void> {
    if (!movePreview || movePreview.failed > 0 || movePreview.collisions.length > 0) return
    try {
      const result = await window.stocky.assets.move(selection, folderPath(Number(moveDestination)), false, movePreview.approvalToken)
      setMovePreview(result)
      if (result.failed) setMoveFailure(`${result.moved} moved; ${result.failed} failed. Review failures and try again.`)
      else { announce(`${result.moved} files moved`); setMoveDialog(false); setSelection([]); await refresh() }
    } catch (e) { setMoveFailure(message(e)) }
  }
  async function saveSmartFolder(name: string, filter: SmartGroup): Promise<void> {
    try {
      const json = JSON.stringify(filter)
      if (smartDialog && smartDialog !== 'new') await window.stocky.folders.updateSmart({ id: smartDialog.id, name, filter: json })
      else await window.stocky.folders.create({ name, filter: json })
      setSmartDialog(null); setSmartError(''); await refresh()
    } catch (e) { setSmartError(message(e)) }
  }

  const directoryPrompt = directoryPromptOpen && !showSettings && <div className="settings-scrim" role="presentation">
    <section className="settings-dialog directory-prompt" role="dialog" aria-modal="true" aria-labelledby="directory-prompt-title">
      <h2 id="directory-prompt-title">Choose your asset directory</h2>
      <p>Stockroom needs a folder for your assets. Your catalogue, thumbnails and imported asset files will live in the directory you choose — pick a folder you back up, or an existing Stockroom directory to reopen it.</p>
      <p>Nothing is created or moved until you choose. You can change this later in Settings &gt; Directory.</p>
      {error && <p role="alert" className="md3-error">{error}</p>}
      <footer>
        <button className="button subtle" onClick={() => setDirectoryPromptDismissed(true)}>Not now</button>
        <button className="button primary" autoFocus onClick={() => void chooseLibrary()}>Choose Directory…</button>
      </footer>
    </section></div>
  const settingsDialog = showSettings && <div className="settings-scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setShowSettings(false) }}>
    <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <header><h2 id="settings-title">Settings</h2><button className="icon-button" aria-label="Close settings" onClick={() => setShowSettings(false)}><X size={16} /></button></header>
      <div className="settings-tabs" role="tablist" aria-label="Settings sections">
        {SETTINGS_TABS.map(tab => <button key={tab.id} type="button" role="tab" id={`settings-tab-${tab.id}`} aria-selected={settingsTab === tab.id} aria-controls={`settings-panel-${tab.id}`} tabIndex={settingsTab === tab.id ? 0 : -1} className={`settings-tab ${settingsTab === tab.id ? 'active' : ''}`} onClick={() => setSettingsTab(tab.id)} onKeyDown={event => { const next = nextSettingsTab(settingsTab, event.key); if (next) { event.preventDefault(); setSettingsTab(next); requestAnimationFrame(() => document.getElementById(`settings-tab-${next}`)?.focus()) } }}>{tab.label}</button>)}
      </div>
      {settingsError && <p role="alert" className="md3-error">{settingsError}</p>}
      {settingsTab === 'directory' && <div role="tabpanel" id="settings-panel-directory" aria-labelledby="settings-tab-directory"><h3>Asset directory</h3>
        <p>Your assets and Stockroom catalogue live in this directory. Imported files are copied here, and the catalogue (tags, ratings, licences, usage) is stored inside it. Changing directory opens the catalogue in the new folder if one exists there, or starts a fresh one — nothing is moved or deleted from the old directory.</p>
        <dl className="licence-details">
          <div><dt>Directory</dt><dd>{directoryStatusLabel(library?.root)}</dd></div>
          {library && <div><dt>Assets</dt><dd>{library.count}</dd></div>}
        </dl>
        {!library && <p role="status">No directory is set yet. Choose one to start building your library.</p>}
        <button className="button primary" onClick={() => void chooseLibrary()}>{library ? 'Change Directory…' : 'Choose Directory…'}</button>
      </div>}
      {settingsTab === 'theme' && <div role="tabpanel" id="settings-panel-theme" aria-labelledby="settings-tab-theme"><h3>Theme</h3><p>Appearance for Stockroom on this computer.</p><label>Theme<select value={theme} onChange={e => { const value = e.target.value as 'light' | 'dark' | 'system'; setTheme(value); void window.stocky.settings.update({ theme: value }).catch(error => setSettingsError(message(error))) }}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label><h3>General</h3><label className="setting-check"><input type="checkbox" checked={deleteOnTrash} onChange={e => setDeleteOnTrash(e.target.checked)} /> Permanently delete when moving to trash</label><p>Permanent deletion cannot be undone and requires confirmation for each action.</p></div>}
      {settingsTab === 'ai' && <div role="tabpanel" id="settings-panel-ai" aria-labelledby="settings-tab-ai"><h3>AI endpoint</h3><p>Optional. Image data is not sent unless you explicitly consent to an individual action.</p><label>Endpoint<input value={aiEndpoint} onChange={e => setAiEndpoint(e.target.value)} placeholder="https://api.example/v1" /></label><label>Model<input value={aiModel} onChange={e => setAiModel(e.target.value)} /></label><p>{hasAiSecret ? 'A securely stored secret is configured.' : 'No secret configured.'}</p><button className="button subtle" onClick={() => void window.stocky.settings.setSecretFromFile().then(saved => { if (saved) setHasAiSecret(true) }).catch(e => setSettingsError(message(e)))}>Choose secret file</button>{hasAiSecret && <button className="md3-text-button" onClick={() => void window.stocky.settings.clearSecret().then(() => { setHasAiSecret(false); setAiEnabled(false) }).catch(error => setSettingsError(message(error)))}>Remove stored secret</button>}<label className="setting-check"><input type="checkbox" checked={aiEnabled} onChange={e => setAiEnabled(e.target.checked)} /> Enable optional AI</label><label className="setting-check"><input type="checkbox" checked={aiAutoApplyTags} onChange={e => setAiAutoApplyTags(e.target.checked)} /> Auto-apply AI tag suggestions (default: you confirm each suggestion)</label></div>}
      {settingsTab === 'browser' && <div role="tabpanel" id="settings-panel-browser" aria-labelledby="settings-tab-browser"><h3>Browser extension</h3><p>Save images from your browser into Stockroom with the companion "Save to Stockroom" extension, bundled inside this app. The bridge listens on this computer only (127.0.0.1:{bridgePort}) and requires the token below. Off by default.</p><label className="setting-check"><input type="checkbox" checked={bridgeEnabled} onChange={e => setBridgeEnabled(e.target.checked)} /> Enable extension bridge</label><label>Bridge token (paste into the extension options)<input readOnly value={bridgeToken} onFocus={e => e.target.select()} aria-label="Bridge token" /></label><button className="md3-text-button" onClick={() => void window.stocky.settings.regenerateBridgeToken().then(setBridgeToken).catch(error => setSettingsError(message(error)))}>Regenerate token</button><div className="extension-instructions"><p>To install: tick <strong>Enable extension bridge</strong> above, click <strong>Save settings</strong>, copy the token, then click <strong>Open extension folder</strong> — that folder (inside Stockroom.app) is what you select below. After installing, open the extension's Options, paste the token, save, and test the connection.</p><button className="button subtle" onClick={() => void window.stocky.settings.openExtensionFolder().catch(error => setSettingsError(message(error)))}>Open extension folder</button><p><strong>Chrome:</strong> open <code>chrome://extensions</code>, turn on <strong>Developer mode</strong> (top right), click <strong>Load unpacked</strong>, and select the extension folder.</p><p><strong>Edge:</strong> open <code>edge://extensions</code>, turn on <strong>Developer mode</strong> (left sidebar), click <strong>Load unpacked</strong>, and select the extension folder.</p><p><strong>Firefox:</strong> open <code>about:debugging#/runtime/this-firefox</code>, click <strong>Load Temporary Add-on…</strong>, and choose <code>manifest.json</code> inside the extension folder. Temporary add-ons are removed when Firefox closes — a signed version via AMO (addons.mozilla.org) is coming.</p><p>Then right-click any image → <strong>Save image to Stockroom</strong>, or click the extension's toolbar button to save the largest image on the page.</p></div></div>}
      {settingsTab === 'watch' && <div role="tabpanel" id="settings-panel-watch" aria-labelledby="settings-tab-watch"><h3>Watch folders</h3><p>New images and videos dropped into a watched folder are imported automatically. Files already in the library (same content) are skipped.</p>
    {watchFolders.map(folder => <div className="watch-row" key={folder.path}><label className="setting-check"><input type="checkbox" checked={folder.enabled} onChange={e => void window.stocky.watchFolders.setEnabled(folder.path, e.target.checked).then(setWatchFolders).catch(error => setSettingsError(message(error)))} /> <span className="watch-path" title={folder.path}>{folder.path}</span></label>{!folder.exists && <span className="watch-missing">folder missing</span>}<button className="md3-text-button" onClick={() => void window.stocky.watchFolders.remove(folder.path).then(setWatchFolders).catch(error => setSettingsError(message(error)))}>Remove</button></div>)}
    {watchFolders.length === 0 && <p>No watch folders yet.</p>}
    <button className="button subtle" onClick={() => void window.stocky.watchFolders.add().then(folders => { if (folders) setWatchFolders(folders) }).catch(error => setSettingsError(message(error)))}>Add watch folder…</button>
    </div>}
      {settingsTab === 'backup' && <div role="tabpanel" id="settings-panel-backup" aria-labelledby="settings-tab-backup"><h3>Library backup</h3><p>Export catalogue metadata (tags, ratings, licences, usage — not the image files). Importing a JSON export merges it into this library by file hash/path and never deletes anything.</p>
    <div className="backup-actions">
      <button className="button subtle" onClick={() => void window.stocky.backup.exportCatalogue('json').then(path => setBackupMessage(path ? `Exported JSON to ${path}` : '')).catch(error => setSettingsError(message(error)))}>Export JSON</button>
      <button className="button subtle" onClick={() => void window.stocky.backup.exportCatalogue('csv').then(path => setBackupMessage(path ? `Exported CSV to ${path}` : '')).catch(error => setSettingsError(message(error)))}>Export CSV</button>
      <button className="button subtle" onClick={() => void window.stocky.backup.importCatalogue(true).then(report => setBackupMessage(report ? `Preview: ${report.matched} matched, ${report.unmatched} not in this library. Nothing was changed.` : '')).catch(error => setSettingsError(message(error)))}>Preview import…</button>
      <button className="button subtle" onClick={() => void window.stocky.backup.importCatalogue(false).then(report => { setBackupMessage(report ? `Merged ${report.updated} of ${report.matched} matched assets (${report.unmatched} not in this library, ${report.skipped} skipped).` : ''); return refresh() }).catch(error => setSettingsError(message(error)))}>Import / merge JSON…</button>
    </div>{backupMessage && <p role="status">{backupMessage}</p>}
    </div>}
      {settingsTab === 'licence' && <div role="tabpanel" id="settings-panel-licence" aria-labelledby="settings-tab-licence"><h3>Licence</h3>
      {licensed ? <>
        <p>Stockroom is activated on this computer{licence?.state === 'offline-grace' ? ' (offline grace — the licence server could not be reached)' : ''}. Your serial is linked to this computer; one serial per computer.</p>
        <dl className="licence-details">
          <div><dt>Status</dt><dd>{licence?.state === 'offline-grace' ? 'Active (offline grace)' : 'Active'}</dd></div>
          <div><dt>Serial</dt><dd>{licence?.maskedSerial ?? '—'}</dd></div>
          <div><dt>Activated</dt><dd>{formatLicenceDate(licence?.activatedAt)}</dd></div>
          <div><dt>Last validated</dt><dd>{formatLicenceDate(licence?.lastValidatedAt)}</dd></div>
          <div><dt>Offline grace until</dt><dd>{formatLicenceDate(licence?.graceEndsAt)}</dd></div>
        </dl>
        {licence?.message && <p role="status">{licence.message}</p>}
        {!confirmDeactivate
          ? <button className="button subtle" onClick={() => setConfirmDeactivate(true)}>Deactivate from this computer</button>
          : <div className="deactivate-confirm" role="alertdialog" aria-labelledby="deactivate-title" aria-describedby="deactivate-copy">
              <p id="deactivate-title"><strong>Deactivate Stockroom on this computer?</strong></p>
              <p id="deactivate-copy">Your serial will be released so it can be activated on another computer. Stockroom will return to the activation screen here until a serial is entered again.</p>
              <div className="backup-actions">
                <button className="button subtle" disabled={deactivateBusy} onClick={() => setConfirmDeactivate(false)}>Cancel</button>
                <button className="button danger" disabled={deactivateBusy} onClick={() => { setDeactivateBusy(true); void window.stocky.licence.deactivate().then(status => { setLicence(status); setConfirmDeactivate(false); setShowSettings(false) }).catch(error => setSettingsError(message(error))).finally(() => setDeactivateBusy(false)) }}>{deactivateBusy ? 'Deactivating…' : 'Deactivate'}</button>
              </div>
            </div>}
      </> : <>
        <p>Stockroom is not activated on this computer yet. Enter the serial from your Gumroad purchase email on the activation screen — one serial per computer.</p>
        {licence?.message && <p role="status">{licence.message}</p>}
        <button className="button subtle" onClick={() => void window.stocky.licence.openPurchase().catch(e => setSettingsError(message(e)))}>Buy Stockroom — $15</button>
      </>}
    </div>}
      <footer><button className="button subtle" onClick={() => setShowSettings(false)}>Close</button><button className="button primary" onClick={() => void window.stocky.settings.update({ theme, deleteOnTrash, aiEndpoint, aiModel, aiEnabled, aiAutoApplyTags, bridgeEnabled }).then(() => { announce('Settings saved'); setShowSettings(false) }).catch(e => setSettingsError(message(e)))}>Save settings</button></footer>
    </section></div>

  if (!licensed) return <div className="app"><main className="welcome">
    <p className="eyebrow">STOCKROOM</p>
    <h1>{licence === null || licence.state === 'checking' ? 'Checking your licence…' : 'Activate Stockroom'}</h1>
    {licence !== null && licence.state !== 'checking' && <>
      <p className="welcome-copy">Stockroom costs $15. Buy it on Gumroad and you'll be emailed a serial for this computer — one serial per computer. Already bought it? Enter your serial below.</p>
      {licence.message && <p className="welcome-copy" role="alert">{licence.message}</p>}
      <form className="licence-form" onSubmit={event => { event.preventDefault(); void activateLicence() }}>
        <label className="md3-field">Serial<input autoFocus value={serialInput} onChange={event => setSerialInput(event.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX" autoComplete="off" spellCheck={false} /></label>
        {licenceError && <p role="alert" className="md3-error">{licenceError}</p>}
        <button className="button primary" type="submit" disabled={licenceBusy || !serialInput.trim()}>{licenceBusy ? 'Activating…' : 'Activate'}</button>
      </form>
      <button className="button subtle" onClick={() => void window.stocky.licence.openPurchase().catch(e => setLicenceError(message(e)))}>Buy Stockroom — $15</button>
      <button className="md3-text-button" onClick={() => openSettings('licence')} title="Settings (⌘,)">Settings</button>
    </>}
  </main>{settingsDialog}</div>
  return <div className="app" onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }} onDrop={handleDrop}>
    <header className="topbar">
      <div className="library-switch"><button className="library-button" onClick={() => void chooseLibrary()}><FolderOpen size={15} />{library ? library.root.split('/').filter(Boolean).at(-1) : 'Choose a library'}<ChevronDown size={14} /></button><span className="library-count">{library ? `${library.count} assets` : 'No library selected'}</span></div>
      <button className="button subtle top-settings" onClick={() => openSettings()} title="Settings (⌘,)"><Settings2 size={15} /> Settings</button>
      <button className="button primary top-import" onClick={() => void importPaths()} disabled={!library || busy}><Import size={15} /> Import assets</button>
    </header>
    {!library ? <main className="welcome"><p className="eyebrow">YOUR CREATIVE LIBRARY</p><h1>Make room for<br />your best work.</h1><p className="welcome-copy">A considered home for your visual assets, with originals kept together in a folder you choose.</p><button className="button primary" onClick={() => void chooseLibrary()}><Folder size={16} /> Choose or create a library</button></main> :
      <div className="workspace">
        <aside className="sidebar">
          <p className="nav-heading">LIBRARY</p>
          <button className={`nav-item ${!query.trash && !query.used && !query.favourite && !query.folderId && !query.smartFolderId && !query.tag ? 'active' : ''}`} onClick={() => updateQuery({ trash: false, used: '', favourite: false, folder: '', folderId: undefined, smartFolderId: undefined, tag: '', licenceType: '', licenceExpiry: '', sort: 'newest', minUsageCount: undefined })}><LayoutGrid size={16} />All assets<span className="nav-count">{library.count}</span></button>
          <button className={`nav-item ${query.favourite ? 'active' : ''}`} onClick={() => updateQuery({ favourite: true, trash: false, used: '', folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Heart size={16} />Favourites</button>
          <button className={`nav-item ${query.used === 'used' ? 'active' : ''}`} onClick={() => updateQuery({ used: 'used', favourite: false, trash: false, folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Check size={16} />Used</button>
          <button className={`nav-item ${query.used === 'unused' ? 'active' : ''}`} onClick={() => updateQuery({ used: 'unused', favourite: false, trash: false, folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Archive size={16} />Unused</button>
          <button className={`nav-item ${query.sort === 'mostUsed' ? 'active' : ''}`} onClick={() => updateQuery({ sort: 'mostUsed', minUsageCount: 1, favourite: false, trash: false, used: '', licenceExpiry: '', folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Clock3 size={16} />Most used</button>
          <button className={`nav-item ${query.licenceExpiry === 'expired' ? 'active' : ''}`} onClick={() => updateQuery({ licenceExpiry: 'expired', favourite: false, trash: false, used: '', sort: 'newest', minUsageCount: undefined, folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Archive size={16} />Licence expired{licenceSummary && licenceSummary.expired > 0 && <span className="nav-count nav-count-alert">{licenceSummary.expired}</span>}</button>
          <button className={`nav-item ${query.licenceExpiry === 'expiring' ? 'active' : ''}`} onClick={() => updateQuery({ licenceExpiry: 'expiring', licenceExpiringDays: 30, favourite: false, trash: false, used: '', sort: 'newest', minUsageCount: undefined, folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Clock3 size={16} />Expiring soon{licenceSummary && licenceSummary.expiringSoon > 0 && <span className="nav-count">{licenceSummary.expiringSoon}</span>}</button>
          <button className="nav-item" onClick={() => void scanDuplicates()}><Files size={16} />Duplicates</button>
          <button className={`nav-item ${query.trash ? 'active' : ''}`} onClick={() => updateQuery({ trash: true, favourite: false, used: '', folder: '', folderId: undefined, smartFolderId: undefined, tag: '' })}><Trash2 size={16} />Recently deleted</button>
          <div className="folder-heading"><p className="nav-heading section-heading">FOLDERS</p><button className="icon-button" aria-label="Create folder" onClick={() => { setCreateFolderParent(''); setCreateFolderError(''); setCreateFolderOpen(true) }}>+</button></div>{flattenFolders(folders).map(({ folder, depth }) => <button className={`nav-item sub-item ${query.folderId === folder.id ? 'active' : ''}`} style={{ paddingLeft: `${11 + depth * 14}px` }} key={folder.id} onClick={() => updateQuery({ folder: '', folderId: folder.id, smartFolderId: undefined, trash: false, favourite: false, used: '', tag: '' })}><Folder size={15} />{folder.name}</button>)}
          <div className="folder-heading"><p className="nav-heading section-heading">SMART FOLDERS</p><button className="icon-button" aria-label="Create smart folder" onClick={() => { setSmartError(''); setSmartDialog('new') }}>+</button></div>{folderRecords.filter(folder => folder.smart).map(folder => <div className="tree-row" key={folder.id}><button className={`nav-item sub-item ${query.smartFolderId === folder.id ? 'active' : ''}`} onClick={() => updateQuery({ smartFolderId: folder.id, folder: '', folderId: undefined, trash: false, favourite: false, used: '', tag: '' })}><Folder size={15} />{folder.name}</button><button className="tree-action" aria-label={`Edit ${folder.name}`} onClick={() => { setSmartError(''); setSmartDialog(folder) }}><Pencil size={14} /></button><button className="tree-action" aria-label={`Delete ${folder.name}`} onClick={() => { setSmartDeleteError(''); setSmartDelete(folder) }}><Trash2 size={14} /></button></div>) }
          {allTags.length > 0 && <><p className="nav-heading section-heading">TAGS</p>{allTags.slice(0, 12).map(tag => <button className={`nav-item sub-item ${query.tag === tag ? 'active' : ''}`} key={tag} onClick={() => updateQuery({ tag, trash: false, favourite: false, folder: '', folderId: undefined, smartFolderId: undefined, used: '' })}><Tag size={14} />{tag}</button>)}</>}
          <div className="sidebar-bottom"><button className="nav-item" onClick={() => openSettings()} title="Settings (⌘,)"><Settings2 size={16} />Settings</button></div>
        </aside>
        <main className="content" ref={contentRef}>
          <div className="page-head"><div><div className="crumb">LIBRARY <span>/</span> {currentCollection.toUpperCase()}</div><h1>{currentCollection} <span className="title-count">{assets.length}</span></h1></div>
            <div className="bulk-actions">
              <button className="button subtle" onClick={() => { selectionAnchor.current = 0; setSelection(assets.map(asset => asset.id)) }}>Select loaded ({assets.length})</button>
              {selection.length > 0 && <>
                <span className="bulk-count">{selection.length} selected</span>
                {query.trash ? <><button className="button subtle" onClick={() => void withSelection('restore')}><Undo2 size={14} />Restore</button><button className="button danger" onClick={() => void withSelection('purge')}><Trash2 size={14} />Purge</button></> : <>
                  <span className="bulk-group"><input aria-label="Bulk tag" placeholder="Tag" value={bulkTag} onChange={e => setBulkTag(e.target.value)} />
                    <button className="button subtle" disabled={!bulkTag.trim()} onClick={() => void bulkApply({ addTags: [bulkTag] }, 'Tag added').then(() => setBulkTag(''))}>Add tag</button>
                    <button className="button subtle" disabled={!bulkTag.trim()} onClick={() => void bulkApply({ removeTags: [bulkTag] }, 'Tag removed').then(() => setBulkTag(''))}>Remove tag</button></span>
                  <select aria-label="Bulk rating" defaultValue="" onChange={e => { if (e.target.value !== '') void bulkApply({ rating: Number(e.target.value) }, 'Rating set'); e.target.value = '' }}>
                    <option value="">Rate…</option>{[0, 1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} stars</option>)}
                  </select>
                  <button className="button subtle" onClick={() => void bulkApply({ favourite: true }, 'Favourited')}><Heart size={14} />Favourite</button>
                  <button className="button subtle" onClick={() => void bulkApply({ favourite: false }, 'Unfavourited')}>Unfavourite</button>
                  <span className="bulk-group"><select aria-label="Bulk collection" value={bulkFolder} onChange={e => setBulkFolder(e.target.value)}>
                    <option value="">Collection…</option>{flattenFolders(folders).map(({ folder, depth }) => <option key={folder.id} value={String(folder.id)}>{'　'.repeat(depth)}{folder.name}</option>)}
                  </select><button className="button subtle" disabled={!bulkFolder} onClick={() => void bulkApply({ folderId: Number(bulkFolder) }, 'Added to collection')}>Add</button></span>
                  <button className="button subtle" onClick={() => void withSelection('trash')}><Trash2 size={14} />Move to trash</button>
                  <button className="button subtle" onClick={() => { setMoveDestination(''); setMovePreview(null); setMoveDialog(true) }}>Organise files…</button>
                  <button className="button subtle" onClick={() => { setExportReport(null); setExportError(''); setExportIds([...selection]) }}>Export {selection.length}…</button>
                </>}
                <button className="icon-button" onClick={() => setSelection([])} aria-label="Clear selection"><X size={15} /></button>
              </>}
            </div>
          </div>
          <div className="toolbar"><label className="search"><Search size={16} /><input value={query.search} onChange={e => updateQuery({ search: e.target.value })} placeholder={query.semantic ? "Describe it — e.g. red car at sunset…" : "Search your library…"} aria-label="Search assets" /><kbd>⌘ F</kbd></label><label className="semantic-toggle" title="Rank by description, notes and tags instead of exact text match"><input type="checkbox" checked={query.semantic === true} onChange={e => updateQuery({ semantic: e.target.checked })} /> Describe it</label><div className="filters"><select aria-label="Filter by file type" value={query.type} onChange={e => updateQuery({ type: e.target.value })}><option value="">All types</option><option value="image">Images</option><option value="video">Videos</option><option value="image/jpeg">JPEG</option><option value="image/png">PNG</option><option value="image/webp">WebP</option><option value="image/gif">GIF</option><option value="video/mp4">MP4</option><option value="video/quicktime">MOV</option><option value="video/webm">WebM</option><option value="video/x-matroska">MKV</option><option value="video/x-msvideo">AVI</option></select><select aria-label="Filter by usage" value={query.used} onChange={e => updateQuery({ used: e.target.value })}><option value="">Any usage</option><option value="used">Used</option><option value="unused">Unused</option></select><select aria-label="Filter by licence type" value={query.licenceType ?? ''} onChange={e => updateQuery({ licenceType: e.target.value as LicenceType | '' })}><option value="">Any licence</option>{licenceTypes.map(type => <option key={type} value={type}>{type[0]?.toUpperCase()}{type.slice(1)}</option>)}</select><select aria-label="Sort assets" value={query.sort ?? 'newest'} onChange={e => updateQuery({ sort: e.target.value as ListQuery['sort'] })}><option value="newest">Newest first</option><option value="mostUsed">Most used</option><option value="leastUsed">Least used</option></select><select aria-label="Filter by tag" value={query.tag} onChange={e => updateQuery({ tag: e.target.value })}><option value="">All tags</option>{allTags.map(tag => <option key={tag} value={tag}>{tag}</option>)}</select><select aria-label="Filter by folder" value={query.folderId ? `folder:${query.folderId}` : query.smartFolderId ? `smart:${query.smartFolderId}` : ''} onChange={e => { const [kind, raw] = e.target.value.split(':'); updateQuery({ folder: '', folderId: kind === 'folder' ? Number(raw) : undefined, smartFolderId: kind === 'smart' ? Number(raw) : undefined }) }}><option value="">All folders</option>{flattenFolders(folders).map(({ folder, depth }) => <option key={folder.id} value={`folder:${folder.id}`}>{'　'.repeat(depth)}{folder.name}</option>)}{folderRecords.filter(folder => folder.smart).map(folder => <option key={`smart-${folder.id}`} value={`smart:${folder.id}`}>{folder.name}</option>)}</select><button className="md3-outlined-button smart-manage-button" onClick={() => setManageSmartOpen(true)}>Smart rules</button><button className="md3-outlined-button folder-create-button" onClick={() => { setCreateFolderError(''); setCreateFolderOpen(true) }}>New folder</button><button className={`icon-button filter-button ${showFilters ? 'on' : ''}`} title="More filters" aria-label="Toggle date and size filters" aria-expanded={showFilters} onClick={() => setShowFilters(v => !v)}><Settings2 size={16} /></button></div></div>
          {showFilters && <div className="advanced-filters"><label>Added after<input type="date" value={query.dateFrom ?? ''} onChange={e => updateQuery({ dateFrom: e.target.value || undefined })} /></label><label>Added before<input type="date" value={query.dateTo ?? ''} onChange={e => updateQuery({ dateTo: e.target.value || undefined })} /></label><label>Min size · MB<input type="number" min="0" step="1" value={query.minSize === undefined ? '' : (query.minSize / 1048576).toFixed(1)} onChange={e => updateQuery({ minSize: e.target.value ? Number(e.target.value) * 1048576 : undefined })} /></label><label>Max size · MB<input type="number" min="0" step="1" value={query.maxSize === undefined ? '' : (query.maxSize / 1048576).toFixed(1)} onChange={e => updateQuery({ maxSize: e.target.value ? Number(e.target.value) * 1048576 : undefined })} /></label><label>Palette colour<input type="color" value={query.paletteColor ?? '#ff0000'} onChange={e => updateQuery({ paletteColor: e.target.value })} /></label><label>Colour tolerance · {query.paletteTolerance ?? 20}<input type="range" min="0" max="60" step="1" value={query.paletteTolerance ?? 20} onChange={e => updateQuery({ paletteTolerance: Number(e.target.value) })} aria-label="Colour match tolerance" /><small>0 = exact palette colour, higher = similar colours</small></label><button className="button subtle" onClick={() => updateQuery({ paletteColor: undefined })}>Clear colour</button><label>Licence expiry<select value={query.licenceExpiry ?? ''} onChange={e => updateQuery({ licenceExpiry: e.target.value as ListQuery['licenceExpiry'] })}><option value="">Any expiry</option><option value="expired">Expired</option><option value="expiring">Expiring within…</option></select></label><label>Within days<input type="number" min="0" max="3650" value={query.licenceExpiringDays ?? 30} onChange={e => updateQuery({ licenceExpiringDays: Number(e.target.value) })} /></label></div>}
          {licenceSummary && (licenceSummary.expired > 0 || licenceSummary.expiringSoon > 0 || licenceSummary.editorialCommercial > 0) && <div className="licence-banner" role="status">
            {licenceSummary.expired > 0 && <button onClick={() => updateQuery({ licenceExpiry: 'expired', trash: false })}>{licenceSummary.expired} licence{licenceSummary.expired === 1 ? '' : 's'} expired</button>}
            {licenceSummary.expiringSoon > 0 && <button onClick={() => updateQuery({ licenceExpiry: 'expiring', licenceExpiringDays: 30, trash: false })}>{licenceSummary.expiringSoon} expiring within 30 days</button>}
            {licenceSummary.editorialCommercial > 0 && <button onClick={() => updateQuery({ licenceType: 'editorial', trash: false })}>{licenceSummary.editorialCommercial} editorial asset{licenceSummary.editorialCommercial === 1 ? '' : 's'} recorded for commercial use</button>}
          </div>}
          {error && <div className="alert" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss"><X size={14} /></button></div>}
          {notice && <div className="toast" role="status" aria-live="polite">{notice}</div>}
          {importReport && <section className="import-report" role="status" aria-label="Import details">
            <header><strong>{importReport.imported === 0 ? 'No assets imported' : 'Import completed with skipped items'}</strong><button className="icon-button" aria-label="Dismiss import details" onClick={() => setImportReport(null)}><X size={14} /></button></header>
            <p>{importReport.imported} imported · {importReport.skipped} skipped{importReport.failureCount > importReport.failures.length ? ` · showing ${importReport.failures.length} of ${importReport.failureCount} reasons` : ''}</p>
            <ul>{importReport.failures.map((failure, index) => <li key={`${failure.file}-${failure.category}-${index}`}><strong>{failure.file}</strong> ({failure.category}): {failure.reason}</li>)}</ul>
          </section>}
          {duplicates ? <section className="duplicates"><div className="section-title"><div><h2>Exact duplicates</h2><p>Identical files by SHA-256 content hash.</p></div><button className="icon-button" onClick={() => setDuplicates(null)} aria-label="Close duplicates"><X size={17} /></button></div>{duplicates.length ? duplicates.map(group => <div className="duplicate-group" key={group.hash}>{group.assets.map(asset => <button key={asset.id} className="duplicate-asset" onClick={() => setSelected(asset)}>{isVideo(asset) ? <video src={window.stocky.assets.originalUrl(asset.id)} muted preload="metadata" /> : <img src={window.stocky.assets.imageUrl(asset.id)} />}<span>{asset.name}</span><small>{formatSize(asset.size)}</small></button>)}</div>) : <p className="empty-inline">No exact duplicates found.</p>}</section> :
          assets.length === 0 ? <div className="empty-state">{query.trash && <div className="empty-icon"><Trash2 size={21} /></div>}<h2>{query.search ? 'No matches found' : query.trash ? 'Trash is empty' : 'A fresh canvas'}</h2><p>{query.search ? 'Try another search term or clear your filters.' : query.trash ? 'Items you remove will stay here until you restore or purge them.' : 'Import images or videos, or drop a folder here to start building your library.'}</p>{!query.trash && <button className="button primary" onClick={() => void importPaths()}><CirclePlus size={15} />Add your first assets</button>}</div> :
          <div className={`asset-grid ${selected ? 'with-detail' : ''}`} ref={gridRef}>{virtualWindow.top > 0 && <div className="virtual-spacer" style={{ height: virtualWindow.top }} aria-hidden="true" />}{assets.slice(virtualWindow.start, virtualWindow.end).map((asset, offset) => { const index = virtualWindow.start + offset; return <AssetCard key={asset.id} asset={asset} selected={selected?.id === asset.id} checked={selection.includes(asset.id)} onSelect={event => handleCardSelect(asset, index, event)} onCheck={shiftKey => handleCardCheck(asset, index, shiftKey)} onToggleFavourite={() => void toggleFavourite(asset)} /> })}{virtualWindow.bottom > 0 && <div className="virtual-spacer" style={{ height: virtualWindow.bottom }} aria-hidden="true" />}</div>}
          {hasMore && <div className="load-more"><button className="md3-outlined-button" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading more…' : 'Load more assets'}</button></div>}
          <footer className="content-foot">{`Showing ${assets.length} ${assets.length === 1 ? 'asset' : 'assets'}`}<span>Images &amp; videos</span></footer>
        </main>
        {selected && <DetailPanel asset={selected} usages={usages} folders={folders} aiEnabled={aiEnabled} aiEndpoint={aiEndpoint} hasAiSecret={hasAiSecret} aiAutoApplyTags={aiAutoApplyTags} onExport={() => { setExportReport(null); setExportError(''); setExportIds([selected.id]) }} onClose={() => setSelected(null)} onUpdate={updateAsset} onAddUsage={addUsage} onDeleteUsage={async id => { try { await window.stocky.assets.deleteUsage(id); setUsages(await window.stocky.assets.usages(selected.id)); await refresh() } catch (e) { setError(message(e)) } }} onTrash={async () => { if (deleteOnTrash) { setConfirmAction({ action: 'trash', ids: [selected.id] }); return } try { await window.stocky.assets.trash([selected.id]); setSelected(null); await refresh() } catch (e) { setError(message(e)) } }} tagInput={tagInput} setTagInput={setTagInput} /> }
      </div>}
    {dragging && library && <div className="drop-overlay"><div><Import size={30} /><h2>Drop to add to your library</h2><p>JPEG, PNG, WebP and GIF</p></div></div>}
    {directoryPrompt}
    {settingsDialog}
    {createFolderOpen && <div className="md3-scrim"><form role="dialog" aria-modal="true" className="md3-dialog" onSubmit={event => { event.preventDefault(); void window.stocky.folders.create({ name: createFolderName, ...(createFolderParent ? { parentId: Number(createFolderParent) } : {}) }).then(() => { setCreateFolderOpen(false); setCreateFolderName(''); setCreateFolderParent(''); setCreateFolderError(''); return refresh() }).catch(e => setCreateFolderError(message(e))) }}><h2>Create folder</h2>{createFolderError && <p role="alert" className="md3-error">{createFolderError}</p>}<label className="md3-field">Folder name<input autoFocus required maxLength={80} value={createFolderName} onChange={event => setCreateFolderName(event.target.value)} /></label><label className="md3-field">Parent folder<select value={createFolderParent} onChange={event => setCreateFolderParent(event.target.value)}><option value="">Top level</option>{flattenFolders(folders).map(({ folder, depth }) => <option key={folder.id} value={String(folder.id)}>{'　'.repeat(depth)}{folder.name}</option>)}</select></label><footer><button type="button" className="md3-text-button" onClick={() => setCreateFolderOpen(false)}>Cancel</button><button className="md3-filled-button" type="submit">Create</button></footer></form></div>}
    {manageSmartOpen && <div className="md3-scrim"><section role="dialog" aria-modal="true" className="md3-dialog smart-manager" aria-labelledby="smart-manager-title"><header><h2 id="smart-manager-title">Smart folders</h2><button className="md3-icon-button" aria-label="Close" onClick={() => setManageSmartOpen(false)}><X size={18} /></button></header><p>Build conditions with nested AND/OR groups. Smart folders update as assets change.</p><div className="smart-manager-list">{folderRecords.filter(folder => folder.smart).map(folder => <div key={folder.id} className="smart-manager-row"><span>{folder.name}</span><button className="md3-outlined-button" onClick={() => { setManageSmartOpen(false); setSmartError(''); setSmartDialog(folder) }}>Edit rules</button><button className="md3-icon-button" aria-label={`Delete ${folder.name}`} onClick={() => { setManageSmartOpen(false); setSmartDeleteError(''); setSmartDelete(folder) }}><Trash2 size={16} /></button></div>)}{folderRecords.filter(folder => folder.smart).length === 0 && <p>No smart folders yet.</p>}</div><footer><button className="md3-text-button" onClick={() => setManageSmartOpen(false)}>Close</button><button className="md3-filled-button" onClick={() => { setManageSmartOpen(false); setSmartError(''); setSmartDialog('new') }}>Create smart folder</button></footer></section></div>}
    {smartDialog && <SmartFolderDialog folder={smartDialog === 'new' ? null : smartDialog} error={smartError} onClose={() => setSmartDialog(null)} onSave={saveSmartFolder} />}
    {smartDelete && <div className="md3-scrim"><section className="md3-dialog" role="alertdialog" aria-modal="true" aria-labelledby="smart-delete-title"><h2 id="smart-delete-title">Delete smart folder?</h2><p>“{smartDelete.name}” will be removed. Assets are not deleted.</p>{smartDeleteError && <p role="alert" className="md3-error">{smartDeleteError}</p>}<footer><button className="md3-text-button" onClick={() => setSmartDelete(null)}>Cancel</button><button className="md3-filled-button danger-button" onClick={() => void window.stocky.folders.remove(smartDelete.id).then(() => { setSmartDelete(null); if (query.smartFolderId === smartDelete.id) updateQuery({ smartFolderId: undefined }); return refresh() }).catch(e => setSmartDeleteError(message(e)))}>Delete folder</button></footer></section></div>}
    {moveDialog && <div className="md3-scrim"><section className="md3-dialog move-dialog" role="dialog" aria-modal="true" aria-labelledby="move-title"><h2 id="move-title">Organise files physically</h2><p>Virtual folders are the default. This action moves original files on disk.</p><label className="md3-field">Destination folder<select value={moveDestination} onChange={event => { setMoveDestination(event.target.value); setMovePreview(null); setMoveFailure('') }}><option value="">Choose a folder</option>{flattenFolders(folders).map(({ folder, depth }) => <option key={folder.id} value={String(folder.id)}>{'　'.repeat(depth)}{folder.name}</option>)}</select></label><button className="md3-outlined-button" disabled={!moveDestination} onClick={() => void previewMove()}>Preview move</button>{movePreview && <div className="move-preview"><p>{movePreview.preview.length} destination(s); {movePreview.failed} blocked; {movePreview.collisions.length} collision(s).</p><ul>{movePreview.preview.map(item => <li key={item}>{item}</li>)}</ul></div>}{moveFailure && <p className="md3-error" role="alert">{moveFailure}</p>}<footer><button className="md3-text-button" onClick={() => setMoveDialog(false)}>Cancel</button><button className="md3-filled-button" disabled={!movePreview || movePreview.failed > 0 || movePreview.collisions.length > 0} onClick={() => void executeMove()}>Confirm move {selection.length} files</button></footer></section></div>}
    {confirmAction && <div className="md3-scrim" role="presentation"><section className="md3-dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-dialog-title" aria-describedby="delete-dialog-description"><h2 id="delete-dialog-title">{confirmAction.action === 'purge' || deleteOnTrash ? 'Permanently delete assets?' : 'Move assets to trash?'}</h2><p id="delete-dialog-description">{confirmAction.action === 'purge' || deleteOnTrash ? `${confirmAction.ids.length} original file(s) will be permanently removed. This cannot be undone.` : `${confirmAction.ids.length} asset(s) will be removed from the library.`}</p><footer><button className="md3-text-button" autoFocus onClick={() => setConfirmAction(null)}>Cancel</button><button className="md3-filled-button danger-button" onClick={() => { const pending = confirmAction; setConfirmAction(null); void executeSelectionAction(pending.action, pending.ids) }}>Confirm delete</button></footer></section></div>}
    {exportIds !== null && <div className="md3-scrim"><section className="md3-dialog" role="dialog" aria-modal="true" aria-labelledby="export-title"><h2 id="export-title">Export {exportIds.length} asset{exportIds.length === 1 ? '' : 's'}</h2><p>Images are resized and converted for web use. Videos are copied as the original file. Existing files are never overwritten — collisions get a numbered suffix.</p>{exportError && <p role="alert" className="md3-error">{exportError}</p>}<label className="md3-field">Format<select value={exportFormat} onChange={e => setExportFormat(e.target.value as ExportFormat)}><option value="jpeg">JPEG</option><option value="png">PNG</option><option value="webp">WebP</option></select></label><label className="md3-field">Max dimension (px, 0 = original)<input type="number" min="0" max="20000" step="50" value={exportMaxDimension} onChange={e => setExportMaxDimension(Number(e.target.value))} /></label><label className="md3-field">Quality (JPEG/WebP) · {exportQuality}<input type="range" min="1" max="100" value={exportQuality} onChange={e => setExportQuality(Number(e.target.value))} /></label><label className="md3-field">Alt text (AI description, else notes)<select value={exportAltMode} onChange={e => setExportAltMode(e.target.value as AltTextMode)}><option value="none">Don't export</option><option value="sidecar">.txt sidecar file</option><option value="filename">Use as filename</option><option value="both">Sidecar + filename</option></select></label>{exportProgress && <p role="status">Exporting {exportProgress.done} of {exportProgress.total}{exportProgress.currentName ? ` — ${exportProgress.currentName}` : ''}…</p>}{exportReport && <div className="export-report" role="status"><p>{exportReport.exported} exported to {exportReport.destination}{exportReport.failed ? ` · ${exportReport.failed} failed` : ''}</p>{exportReport.results.filter(r => r.error).map(r => <p key={r.id} className="md3-error">{r.name}: {r.error}</p>)}</div>}<footer><button className="md3-text-button" onClick={() => setExportIds(null)}>Close</button><button className="md3-filled-button" disabled={exportProgress !== null} onClick={() => void runExport()}>Choose folder &amp; export…</button></footer></section></div>}
    {showShortcuts && <div className="md3-scrim"><section className="md3-dialog" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title"><h2 id="shortcuts-title">Keyboard shortcuts</h2><table className="shortcut-table"><tbody>{shortcutHelp.map(row => <tr key={row.keys}><td><kbd>{row.keys}</kbd></td><td>{row.action}</td></tr>)}</tbody></table><footer><button className="md3-filled-button" autoFocus onClick={() => setShowShortcuts(false)}>Done</button></footer></section></div>}
    {importProgress && <div className="progress-scrim" role="status" aria-live="polite"><section className="progress-dialog"><h2>Importing images</h2><p>{importProgress.imported} imported · {importProgress.skipped} skipped · {importProgress.visited} checked</p><progress aria-label="Import in progress" /><button className="button subtle" onClick={() => void window.stocky.assets.cancelImport(importProgress.jobId).catch(e => setError(message(e)))}>Cancel import</button></section></div>}
    {busy && <div className="busy"><span />Working…</div>}
  </div>
}

function AssetCard({ asset, selected, checked, onSelect, onCheck, onToggleFavourite }: { asset: Asset; selected: boolean; checked: boolean; onSelect: (event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void; onCheck: (shiftKey: boolean) => void; onToggleFavourite: () => void }): ReactElement {
  const daysLeft = licenceDaysLeft(asset.licenceExpiry)
  return <article className={`asset-card ${selected ? 'selected' : ''} ${checked ? 'checked' : ''}`}><button className="asset-preview" onClick={event => onSelect(event)} aria-label={`View ${asset.name}`}>{isVideo(asset) ? <><video src={window.stocky.assets.originalUrl(asset.id)} muted playsInline preload="metadata" /><span className="video-badge"><Play size={12} />{formatDuration(asset.duration)}</span></> : <img src={window.stocky.assets.imageUrl(asset.id)} loading="lazy" alt="" />}<span className="dimensions">{asset.width && asset.height ? `${asset.width} × ${asset.height}` : asset.mimeType.split('/')[1]}</span>{daysLeft !== null && daysLeft < 0 && <span className="licence-badge expired">Licence expired</span>}{daysLeft !== null && daysLeft >= 0 && daysLeft <= 30 && <span className="licence-badge expiring">Expires in {daysLeft}d</span>}{asset.licenceType === 'editorial' && <span className="licence-badge editorial">Editorial</span>}</button><button className={`fav-button ${asset.favourite ? 'on' : ''}`} onClick={onToggleFavourite} aria-label={asset.favourite ? `Remove ${asset.name} from favourites` : `Add ${asset.name} to favourites`} aria-pressed={asset.favourite} title="Favourite (F)"><Heart size={15} fill={asset.favourite ? 'currentColor' : 'none'} /></button><label className="check-wrap"><input type="checkbox" checked={checked} onClick={event => { event.preventDefault(); onCheck(event.shiftKey) }} onChange={() => undefined} aria-label={`Select ${asset.name}`} /><span /></label><button className="asset-info" onClick={event => onSelect(event)}><span className="asset-name">{asset.name}</span><span className="asset-meta">{formatSize(asset.size)} <span>·</span> {new Date(asset.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}{asset.usageCount > 0 && <> <span>·</span> used {asset.usageCount}×</>}</span></button></article>
}

function flattenFolders(folders: AssetFolder[]): Array<{ folder: AssetFolder; depth: number }> {
  const result: Array<{ folder: AssetFolder; depth: number }> = []
  const visit = (parentId: number | null, depth: number, ancestors: Set<number>): void => {
    for (const folder of folders.filter(item => item.parentId === parentId).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ancestors.has(folder.id)) continue
      result.push({ folder, depth })
      visit(folder.id, depth + 1, new Set([...ancestors, folder.id]))
    }
  }
  visit(null, 0, new Set())
  return result
}

function SmartFolderDialog({ folder, error, onClose, onSave }: { folder: AssetFolder | null; error: string; onClose: () => void; onSave: (name: string, filter: SmartGroup) => Promise<void> }): ReactElement {
  const [name, setName] = useState(folder?.name ?? '')
  const [filter, setFilter] = useState<SmartGroup>(() => {
    if (folder?.filter) {
      try { return JSON.parse(folder.filter) as SmartGroup } catch { /* Invalid stored filters are repaired by the builder default. */ }
    }
    return { op: 'AND', children: [{ field: 'name', operator: 'contains', value: '' }] }
  })
  return <div className="md3-scrim"><form role="dialog" aria-modal="true" className="md3-dialog smart-dialog" onSubmit={event => { event.preventDefault(); void onSave(name, filter) }}><header><h2>{folder ? 'Edit smart folder' : 'Create smart folder'}</h2><button type="button" className="md3-icon-button" aria-label="Close" onClick={onClose}><X size={18} /></button></header><label className="md3-field">Folder name<input required maxLength={80} value={name} onChange={event => setName(event.target.value)} autoFocus /></label>{error && <p className="md3-error" role="alert">{error}</p>}<SmartGroupEditor group={filter} onChange={setFilter} /><footer><button type="button" className="md3-text-button" onClick={onClose}>Cancel</button><button type="submit" className="md3-filled-button">Save smart folder</button></footer></form></div>
}

function SmartGroupEditor({ group, onChange, depth = 0 }: { group: SmartGroup; onChange: (group: SmartGroup) => void; depth?: number }): ReactElement {
  const updateChild = (index: number, child: SmartGroup | SmartRule): void => onChange({ ...group, children: group.children.map((item, i) => i === index ? child : item) })
  const removeChild = (index: number): void => {
    if (group.children.length <= 1) return
    onChange({ ...group, children: group.children.filter((_, i) => i !== index) })
  }
  return <section className="rule-group"><div className="rule-group-head"><label>Match<select aria-label="Group operator" value={group.op} onChange={event => onChange({ ...group, op: event.target.value as SmartGroup['op'] })}><option value="AND">All rules (AND)</option><option value="OR">Any rule (OR)</option></select></label><button type="button" className="md3-outlined-button" disabled={group.children.length >= 30} onClick={() => onChange({ ...group, children: [...group.children, { field: 'name', operator: 'contains', value: '' }] })}>Add rule</button><button type="button" className="md3-outlined-button" disabled={depth >= 8 || group.children.length >= 30} onClick={() => onChange({ ...group, children: [...group.children, { op: 'AND', children: [{ field: 'name', operator: 'contains', value: '' }] }] })}>Add group</button></div>{group.children.map((child, index) => <div className="rule-row" key={index}>{'children' in child ? <SmartGroupEditor group={child} depth={depth + 1} onChange={value => updateChild(index, value)} /> : <SmartRuleEditor rule={child} onChange={value => updateChild(index, value)} />}<button type="button" className="md3-icon-button" aria-label="Remove rule" disabled={group.children.length <= 1} onClick={() => removeChild(index)}><X size={16} /></button></div>)}</section>
}

function SmartRuleEditor({ rule, onChange }: { rule: SmartRule; onChange: (rule: SmartRule) => void }): ReactElement {
  const field = rule.field
  const valueOptions: Record<SmartRule['field'], Array<SmartRule['operator']>> = {
    name: ['contains', 'equals'], tag: ['contains', 'equals'], notes: ['contains', 'equals'],
    rating: ['equals', 'gte', 'lte'], size: ['equals', 'gte', 'lte'],
    createdAt: ['before', 'after', 'equals'], mimeType: ['equals', 'contains'], used: ['is'], favourite: ['is'],
    licenceType: ['equals'], licenceProvider: ['contains', 'equals'], licenceExpired: ['is'],
    licenceExpiringDays: ['lte', 'equals', 'gte'], usageCount: ['gte', 'equals', 'lte'],
  }
  const numeric = field === 'rating' || field === 'size' || field === 'licenceExpiringDays' || field === 'usageCount'
  const date = field === 'createdAt'
  const bool = field === 'used' || field === 'favourite' || field === 'licenceExpired'
  return <div className="smart-rule"><select aria-label="Rule field" value={field} onChange={event => { const next = event.target.value as SmartRule['field']; onChange({ field: next, operator: valueOptions[next][0] ?? 'contains', value: next === 'used' || next === 'favourite' || next === 'licenceExpired' ? true : next === 'rating' || next === 'size' || next === 'usageCount' ? 0 : next === 'licenceExpiringDays' ? 30 : next === 'licenceType' ? 'editorial' : '' }) }}><option value="name">Name</option><option value="tag">Tag</option><option value="notes">Notes</option><option value="rating">Rating</option><option value="size">File size (bytes)</option><option value="createdAt">Date added</option><option value="mimeType">File type</option><option value="used">Usage</option><option value="favourite">Favourite</option><option value="licenceType">Licence type</option><option value="licenceProvider">Licence provider</option><option value="licenceExpired">Licence expired</option><option value="licenceExpiringDays">Licence expiring (days)</option><option value="usageCount">Times used</option></select><select aria-label="Rule comparison" value={rule.operator} onChange={event => onChange({ ...rule, operator: event.target.value as SmartRule['operator'] })}>{valueOptions[field].map(operator => <option key={operator} value={operator}>{operator}</option>)}</select>{field === 'licenceType' ? <select aria-label="Rule value" value={String(rule.value)} onChange={event => onChange({ ...rule, value: event.target.value })}>{licenceTypes.map(type => <option key={type} value={type}>{type}</option>)}</select> : bool ? <select aria-label="Rule value" value={String(rule.value)} onChange={event => onChange({ ...rule, value: event.target.value === 'true' })}><option value="true">{field === 'favourite' ? 'Favourited' : field === 'licenceExpired' ? 'Expired' : 'Used'}</option><option value="false">{field === 'favourite' ? 'Not favourited' : field === 'licenceExpired' ? 'Not expired' : 'Unused'}</option></select> : <input aria-label="Rule value" type={date ? 'date' : numeric ? 'number' : 'text'} maxLength={!numeric && !date ? 120 : undefined} min={numeric ? 0 : undefined} max={field === 'rating' ? 5 : undefined} value={String(rule.value)} onChange={event => onChange({ ...rule, value: numeric ? Number(event.target.value) : event.target.value })} />}</div>
}

function DetailPanel({ asset, usages, folders, aiEnabled, aiEndpoint, hasAiSecret, aiAutoApplyTags, onExport, onClose, onUpdate, onAddUsage, onDeleteUsage, onTrash, tagInput, setTagInput }: {
  asset: Asset; usages: Usage[]; folders: AssetFolder[]; aiEnabled: boolean; aiEndpoint: string; hasAiSecret: boolean; aiAutoApplyTags: boolean; onExport: () => void; onClose: () => void; onUpdate: (input: { rating?: number; notes?: string; sourceUrl?: string; tags?: string[]; favourite?: boolean; licenceProvider?: string; licenceType?: LicenceType | ''; licenceExpiry?: string | null; licenceProof?: string; licenceProofPath?: string }) => Promise<void>; onAddUsage: (form: FormData) => Promise<void>; onDeleteUsage: (id: number) => Promise<void>; onTrash: () => Promise<void>; tagInput: string; setTagInput: (v: string) => void
}): ReactElement {
  const [note, setNote] = useState(asset.notes); const [source, setSource] = useState(asset.sourceUrl)
  const [licenceProvider, setLicenceProvider] = useState(asset.licenceProvider)
  const [licenceType, setLicenceType] = useState<LicenceType | ''>(asset.licenceType)
  const [licenceExpiry, setLicenceExpiry] = useState(asset.licenceExpiry ?? '')
  const [licenceProof, setLicenceProof] = useState(asset.licenceProof)
  const [licenceProofPath, setLicenceProofPath] = useState(asset.licenceProofPath)
  const [commercialUse, setCommercialUse] = useState(false)
  const [palette, setPalette] = useState<string[]>([])
  const [assignedFolders, setAssignedFolders] = useState<number[]>([])
  const [usageList, setUsageList] = useState(usages)
  const [editingUsage, setEditingUsage] = useState<Usage | null>(null)
  const [usageError, setUsageError] = useState('')
  const [folderError, setFolderError] = useState('')
  const [showAiConsent, setShowAiConsent] = useState(false)
  const [aiConsent, setAiConsent] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiDescription, setAiDescription] = useState(asset.aiDescription)
  const [aiMode, setAiMode] = useState<'describe' | 'tags'>('describe')
  const [suggestedTags, setSuggestedTags] = useState<string[]>([])
  const [aiError, setAiError] = useState('')
  useEffect(() => { setNote(asset.notes); setSource(asset.sourceUrl); setAiDescription(asset.aiDescription); setSuggestedTags([]) }, [asset.id, asset.notes, asset.sourceUrl, asset.aiDescription])
  useEffect(() => {
    setLicenceProvider(asset.licenceProvider); setLicenceType(asset.licenceType)
    setLicenceExpiry(asset.licenceExpiry ?? ''); setLicenceProof(asset.licenceProof); setLicenceProofPath(asset.licenceProofPath)
  }, [asset.id, asset.licenceProvider, asset.licenceType, asset.licenceExpiry, asset.licenceProof, asset.licenceProofPath])
  useEffect(() => setUsageList(usages), [usages])
  useEffect(() => { void window.stocky.assets.palette(asset.id).then(value => setPalette(value.colours)).catch(() => setPalette([])) }, [asset.id])
  useEffect(() => { void window.stocky.folders.assetFolders(asset.id).then(setAssignedFolders).catch(() => setAssignedFolders([])) }, [asset.id])
  useEffect(() => {
    if (!showAiConsent && !editingUsage) return
    const handler = (event: KeyboardEvent): void => {
      const dialog = document.querySelector<HTMLElement>('.detail [role="dialog"]')
      if (!dialog) return
      if (!dialog.contains(document.activeElement)) dialog.querySelector<HTMLElement>('input:not(:disabled),button:not(:disabled)')?.focus()
      if (event.key === 'Escape') {
        if (showAiConsent) setShowAiConsent(false)
        else setEditingUsage(null)
      } else if (event.key === 'Tab') {
        const items = [...dialog.querySelectorAll<HTMLElement>('input:not(:disabled),button:not(:disabled)')]
        const first = items[0], last = items.at(-1)
        if (event.shiftKey && document.activeElement === first && last) { event.preventDefault(); last.focus() }
        else if (!event.shiftKey && document.activeElement === last && first) { event.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [showAiConsent, editingUsage])
  const tags = asset.tags ?? []
  return <aside className="detail"><div className="detail-head"><span>ASSET DETAILS</span><button className="icon-button" onClick={onClose} aria-label="Close details"><X size={17} /></button></div><div className="detail-image">{isVideo(asset) ? <video className="detail-video" src={window.stocky.assets.originalUrl(asset.id)} controls playsInline preload="metadata" /> : <img src={`stocky://original/${asset.id}`} alt={asset.name} />}</div><div className="detail-body"><h2 title={asset.name}>{asset.name}</h2><div className="detail-sub">{asset.width ?? '—'} × {asset.height ?? '—'} <span>·</span> {formatSize(asset.size)} <span>·</span> {asset.mimeType.split('/')[1]?.toUpperCase()}{isVideo(asset) && asset.duration !== null ? <><span> · </span>{formatDuration(asset.duration)}</> : null}</div><button className={`button subtle fav-detail ${asset.favourite ? 'on' : ''}`} onClick={() => void onUpdate({ favourite: !asset.favourite })} aria-pressed={asset.favourite}><Heart size={15} fill={asset.favourite ? 'currentColor' : 'none'} />{asset.favourite ? 'Favourited' : 'Add to favourites'}</button><button className="button subtle fav-detail" onClick={onExport}>Export…</button><section className="detail-section"><label className="field-label">FOLDERS</label><div className="folder-membership">{folderError && <p role="alert" className="md3-error">{folderError}</p>}{folders.map(folder => <label key={folder.id}><input type="checkbox" checked={assignedFolders.includes(folder.id)} disabled={folder.smart} onChange={event => { const action = event.target.checked ? window.stocky.folders.assign(asset.id, folder.id) : window.stocky.folders.unassign(asset.id, folder.id); void action.then(() => { setFolderError(''); setAssignedFolders(current => event.target.checked ? [...current, folder.id] : current.filter(id => id !== folder.id)) }).catch(error => { setFolderError(message(error)); setAssignedFolders(current => event.target.checked ? current.filter(id => id !== folder.id) : [...current, folder.id]) }) }} />{folder.name}</label>)}</div></section><section className="detail-section"><label className="field-label">EXTRACTED PALETTE</label><div className="palette-row">{palette.map(colour => <span key={colour} title={colour} style={{ background: colour }} />)}</div></section><section className="detail-section"><label className="field-label">RATING</label><div className="rating">{[1, 2, 3, 4, 5].map(value => <button key={value} onClick={() => void onUpdate({ rating: asset.rating === value ? 0 : value })} aria-label={`Rate ${value} stars`}><Star size={18} fill={value <= asset.rating ? 'currentColor' : 'none'} /></button>)}</div></section><section className="detail-section"><label className="field-label" htmlFor="tags">TAGS</label><div className="tags">{tags.map(tag => <button className="tag-chip" key={tag} onClick={() => void onUpdate({ tags: tags.filter(t => t !== tag) })}>{tag}<X size={11} /></button>)}<form onSubmit={e => { e.preventDefault(); const tag = tagInput.trim(); if (tag && !tags.includes(tag)) void onUpdate({ tags: [...tags, tag] }); setTagInput('') }}><input id="tags" value={tagInput} onChange={e => setTagInput(e.target.value)} placeholder="+ Add tag" aria-label="Add tag" /></form></div></section><section className="detail-section licence-section"><label className="field-label">STOCK LICENCE</label>
    {(() => { const days = licenceDaysLeft(asset.licenceExpiry); return days !== null && days < 0
      ? <p className="licence-warning" role="alert">Licence expired on {asset.licenceExpiry}.</p>
      : days !== null && days <= 30 ? <p className="licence-warning">Licence expires in {days} day{days === 1 ? '' : 's'} ({asset.licenceExpiry}).</p> : null })()}
    {asset.licenceType === 'editorial' && <p className="licence-warning">Editorial use only — not for commercial work.</p>}
    <label className="licence-field">Provider / source<input className="text-input" value={licenceProvider} onChange={e => setLicenceProvider(e.target.value)} placeholder="e.g. Unsplash, Getty, client supplied" maxLength={200} /></label>
    <label className="licence-field">Licence type<select className="text-input" value={licenceType} onChange={e => setLicenceType(e.target.value as LicenceType | '')}><option value="">Not recorded</option>{licenceTypes.map(type => <option key={type} value={type}>{type[0]?.toUpperCase()}{type.slice(1)}</option>)}</select></label>
    <label className="licence-field">Expiry date<input className="text-input" type="date" value={licenceExpiry} onChange={e => setLicenceExpiry(e.target.value)} /></label>
    <label className="licence-field">Proof / reference<input className="text-input" value={licenceProof} onChange={e => setLicenceProof(e.target.value)} placeholder="Order no, licence ID, invoice…" maxLength={2000} /></label>
    <label className="licence-field">Proof file path<input className="text-input" value={licenceProofPath} onChange={e => setLicenceProofPath(e.target.value)} placeholder="/path/to/licence.pdf" maxLength={4096} /></label>
    <button className="button subtle" onClick={() => void onUpdate({ licenceProvider, licenceType, licenceExpiry: licenceExpiry || null, licenceProof, licenceProofPath })}>Save licence</button>
    </section><section className="detail-section"><label className="field-label" htmlFor="source">SOURCE URL</label><input id="source" className="text-input" value={source} onChange={e => setSource(e.target.value)} onBlur={() => void onUpdate({ sourceUrl: source })} placeholder="https://" /></section><section className="detail-section"><label className="field-label" htmlFor="notes">NOTES</label><textarea id="notes" value={note} onChange={e => setNote(e.target.value)} onBlur={() => void onUpdate({ notes: note })} placeholder="Add a note about this asset…" rows={4} /></section><section className="detail-section usage-section"><div className="usage-heading"><label className="field-label">USAGE HISTORY</label><span>{usages.length}</span></div>{usageList.map(usage => <div className="usage-row" key={usage.id}><div className="usage-icon"><Clock3 size={14} /></div><div><strong>{usage.client || usage.project || 'Usage'}</strong><small>{usage.project && usage.client ? `${usage.project} · ` : ''}{new Date(usage.usedAt).toLocaleDateString()}{usage.commercial ? ' · commercial' : ''}</small></div><button className="icon-button" onClick={() => { setUsageError(''); setEditingUsage(usage) }} aria-label="Edit usage"><Pencil size={13} /></button><button className="icon-button" onClick={() => void onDeleteUsage(usage.id)} aria-label="Remove usage"><X size={13} /></button></div>)}<form className="usage-form" onSubmit={e => { e.preventDefault(); const form = new FormData(e.currentTarget); void onAddUsage(form); e.currentTarget.reset() }}><input name="client" aria-label="Client" placeholder="Client" /><input name="project" aria-label="Project" placeholder="Project" /><input name="usedAt" type="date" aria-label="Date used" defaultValue={new Date().toISOString().slice(0, 10)} /><label className="commercial-check"><input name="commercial" type="checkbox" checked={commercialUse} onChange={e => setCommercialUse(e.target.checked)} /> Commercial use</label>{commercialUse && asset.licenceType === 'editorial' && <p className="licence-warning" role="alert">This asset is editorial-only — commercial use may breach its licence.</p>}<button className="button subtle" type="submit">Mark used</button></form></section><section className="detail-section ai-action">{isVideo(asset) ? <small>AI descriptions and tag suggestions are available for images, not videos.</small> : <><div className="ai-buttons"><button className="button subtle" disabled={!aiEnabled || !hasAiSecret} onClick={() => { setAiMode('describe'); setAiConsent(false); setShowAiConsent(true) }}>Describe image with AI</button><button className="button subtle" disabled={!aiEnabled || !hasAiSecret} onClick={() => { setAiMode('tags'); setAiConsent(false); setShowAiConsent(true) }}>Suggest tags with AI</button></div>{!aiEnabled && <small>Enable AI in settings first. Nothing is sent without your consent for this image.</small>}{aiDescription && <p className="ai-description">{aiDescription}</p>}{suggestedTags.length > 0 && <div className="suggested-tags"><p>Suggested tags — tap to add, or apply all:</p><div className="tags">{suggestedTags.map(tag => <button className="tag-chip suggested" key={tag} onClick={() => { void onUpdate({ tags: [...new Set([...tags, tag])] }); setSuggestedTags(current => current.filter(t => t !== tag)) }}>+ {tag}</button>)}</div><div className="ai-buttons"><button className="button subtle" onClick={() => { void onUpdate({ tags: [...new Set([...tags, ...suggestedTags])] }); setSuggestedTags([]) }}>Apply all</button><button className="md3-text-button" onClick={() => setSuggestedTags([])}>Dismiss</button></div></div>}{aiError && <p role="alert" className="ai-error">{aiError}</p>}</>}</section><button className="remove-button" onClick={() => void onTrash()}><Trash2 size={14} />Move to trash</button></div>{editingUsage && <div className="md3-scrim"><form role="dialog" aria-modal="true" className="md3-dialog" onSubmit={event => { event.preventDefault(); const data = new FormData(event.currentTarget); void window.stocky.assets.updateUsage({ ...editingUsage, client: String(data.get('client') ?? ''), project: String(data.get('project') ?? ''), usedAt: String(data.get('usedAt') ?? ''), note: String(data.get('note') ?? ''), commercial: data.get('commercial') === 'on' }).then(async ({ warning }) => { setUsageList(await window.stocky.assets.usages(asset.id)); setEditingUsage(null); setUsageError(warning ?? '') }).catch(error => setUsageError(message(error))) }}><h2>Edit usage</h2>{usageError && <p role="alert" className="md3-error">{usageError}</p>}<label className="md3-field">Client<input name="client" defaultValue={editingUsage.client} maxLength={120} /></label><label className="md3-field">Project<input name="project" defaultValue={editingUsage.project} maxLength={120} /></label><label className="md3-field">Date used<input name="usedAt" type="date" defaultValue={editingUsage.usedAt.slice(0, 10)} required /></label><label className="md3-field">Note<input name="note" defaultValue={editingUsage.note} maxLength={2000} /></label><label className="commercial-check"><input name="commercial" type="checkbox" defaultChecked={editingUsage.commercial} /> Commercial use</label>{asset.licenceType === 'editorial' && <p className="licence-warning">Editorial-only asset: ticking commercial use will warn.</p>}<footer><button type="button" className="md3-text-button" onClick={() => setEditingUsage(null)}>Cancel</button><button type="submit" className="md3-filled-button">Save usage</button></footer></form></div>}{showAiConsent && <div className="md3-scrim" role="presentation"><section className="md3-dialog" role="dialog" aria-modal="true" aria-labelledby="ai-consent-title"><h2 id="ai-consent-title">Share this image for AI {aiMode === 'tags' ? 'tag suggestions' : 'description'}?</h2><p><strong>{asset.name}</strong> will be sent to:</p><p className="endpoint-value">{aiEndpoint}</p><p>The image data leaves this device and is sent to the configured AI provider. The provider may process or retain it under its own terms. The request is limited to this selected image.</p><label className="consent-check"><input type="checkbox" checked={aiConsent} onChange={event => setAiConsent(event.target.checked)} /> I consent to sending this image to my configured AI provider.</label>{aiError && <p role="alert" className="md3-error">{aiError}</p>}<footer><button className="md3-text-button" onClick={() => setShowAiConsent(false)}>Cancel</button><button className="md3-filled-button" disabled={!aiConsent || !aiEnabled || !hasAiSecret || aiBusy} onClick={() => { setAiBusy(true); setAiError(''); const request = aiMode === 'tags' ? window.stocky.assets.suggestTags(asset.id, aiConsent).then(suggestions => { const fresh = suggestions.filter(tag => !tags.includes(tag)); if (aiAutoApplyTags && fresh.length) { void onUpdate({ tags: [...new Set([...tags, ...fresh])] }); setSuggestedTags([]) } else setSuggestedTags(fresh) }) : window.stocky.assets.describeImage(asset.id, aiConsent).then(result => setAiDescription(result)); void request.then(() => setShowAiConsent(false)).catch(error => setAiError(message(error))).finally(() => setAiBusy(false)) }}>{aiBusy ? 'Sending…' : 'Send image'}</button></footer></section></div>}</aside>
}
function formatSize(size: number): string { if (size < 1024) return `${size} B`; if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} KB`; return `${(size / 1024 / 1024).toFixed(1)} MB` }
function message(error: unknown): string { return error instanceof Error ? error.message : 'Something went wrong. Please try again.' }
export default App
