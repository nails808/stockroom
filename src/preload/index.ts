import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AssetUpdate, Bridge, BulkUpdate, ExportOptions, ExportProgress, ImportProgress, LicenceStatus, ListQuery, Usage } from '../shared/types'

export function pathsFromFiles(files: File[]): string[] {
  return files.map(file => webUtils.getPathForFile(file)).filter(path => path.length > 0)
}

const bridge: Bridge & { assets: Bridge['assets'] & { pathsFromFiles(files: File[]): string[] } } = {
  licence: {
    status: () => ipcRenderer.invoke('licence:status'),
    activate: (serial: string) => ipcRenderer.invoke('licence:activate', serial),
    deactivate: () => ipcRenderer.invoke('licence:deactivate'),
    openPurchase: () => ipcRenderer.invoke('licence:open-purchase'),
    onChanged: (callback: (status: LicenceStatus) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, status: LicenceStatus): void => callback(status)
      ipcRenderer.on('licence:changed', listener)
      return () => ipcRenderer.removeListener('licence:changed', listener)
    },
  },
  library: {
    choose: () => ipcRenderer.invoke('library:choose'),
    current: () => ipcRenderer.invoke('library:current'),
  },
  assets: {
    list: (query: ListQuery) => ipcRenderer.invoke('assets:list', query),
    importFiles: (paths: string[] | undefined, jobId: string, onProgress: (progress: ImportProgress) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: ImportProgress): void => { if (progress.jobId === jobId) onProgress(progress) }
      ipcRenderer.on('assets:import:progress', listener)
      return ipcRenderer.invoke('assets:import', paths, jobId).finally(() => ipcRenderer.removeListener('assets:import:progress', listener))
    },
    cancelImport: (jobId: string) => ipcRenderer.invoke('assets:import:cancel', jobId),
    imageUrl: (id: number) => `stocky://thumb/${id}`,
    originalUrl: (id: number) => `stocky://original/${id}`,
    setVideoMetadata: input => ipcRenderer.invoke('assets:set-video-metadata', input),
    update: (input: AssetUpdate) => ipcRenderer.invoke('assets:update', input),
    trash: (ids: number[]) => ipcRenderer.invoke('assets:trash', ids),
    trashPermanently: (ids: number[], confirmed: boolean) => ipcRenderer.invoke('assets:trash-permanent', { ids, confirmed }),
    restore: (ids: number[]) => ipcRenderer.invoke('assets:restore', ids),
    purge: (ids: number[]) => ipcRenderer.invoke('assets:purge', ids),
    duplicates: () => ipcRenderer.invoke('assets:duplicates'),
    usages: (id: number) => ipcRenderer.invoke('assets:usages', id),
    addUsage: (input: Omit<Usage, 'id'> & { assetId: number }) => ipcRenderer.invoke('assets:addUsage', input),
    deleteUsage: (id: number) => ipcRenderer.invoke('assets:deleteUsage', id),
    updateUsage: (input: Usage) => ipcRenderer.invoke('assets:updateUsage', input),
    palette: (id: number) => ipcRenderer.invoke('assets:palette', id),
    describeImage: (id: number, consent: boolean) => ipcRenderer.invoke('assets:describe', { id, consent }),
    suggestTags: (id: number, consent: boolean) => ipcRenderer.invoke('assets:suggest-tags', { id, consent }),
    exportAssets: (options: ExportOptions, onProgress: (progress: ExportProgress) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: ExportProgress): void => onProgress(progress)
      ipcRenderer.on('assets:export:progress', listener)
      return ipcRenderer.invoke('assets:export', options).finally(() => ipcRenderer.removeListener('assets:export:progress', listener))
    },
    move: (ids, destination, previewOnly, approvalToken) => ipcRenderer.invoke('assets:move', { ids, destination, previewOnly, approvalToken }),
    bulkUpdate: (input: BulkUpdate) => ipcRenderer.invoke('assets:bulk-update', input),
    licenceSummary: () => ipcRenderer.invoke('assets:licence-summary'),
    onChanged: (callback: () => void) => {
      const listener = (): void => callback()
      ipcRenderer.on('assets:changed', listener)
      return () => ipcRenderer.removeListener('assets:changed', listener)
    },
    pathsFromFiles,
  },
  folders: {
    list: () => ipcRenderer.invoke('folders:list'),
    create: input => ipcRenderer.invoke('folders:create', input),
    updateSmart: input => ipcRenderer.invoke('folders:update-smart', input),
    assign: (assetId, folderId) => ipcRenderer.invoke('folders:assign', { assetId, folderId }),
    unassign: (assetId, folderId) => ipcRenderer.invoke('folders:unassign', { assetId, folderId }),
    assetFolders: assetId => ipcRenderer.invoke('folders:asset', assetId),
    remove: folderId => ipcRenderer.invoke('folders:remove', folderId),
  },
  watchFolders: {
    list: () => ipcRenderer.invoke('watch:list'),
    add: () => ipcRenderer.invoke('watch:add'),
    remove: (path: string) => ipcRenderer.invoke('watch:remove', path),
    setEnabled: (path: string, enabled: boolean) => ipcRenderer.invoke('watch:set-enabled', { path, enabled }),
  },
  backup: {
    exportCatalogue: (format: 'json' | 'csv') => ipcRenderer.invoke('backup:export', format),
    importCatalogue: (dryRun: boolean) => ipcRenderer.invoke('backup:import', { dryRun }),
  },
  settings: {
    onOpen: (callback: () => void) => {
      const listener = (): void => callback()
      ipcRenderer.on('settings:open', listener)
      return () => ipcRenderer.removeListener('settings:open', listener)
    },
    get: () => ipcRenderer.invoke('settings:get'),
    update: input => ipcRenderer.invoke('settings:update', input),
    setSecretFromFile: () => ipcRenderer.invoke('settings:set-secret-file'),
    clearSecret: () => ipcRenderer.invoke('settings:clear-secret'),
    regenerateBridgeToken: () => ipcRenderer.invoke('settings:bridge-token'),
    openExtensionFolder: () => ipcRenderer.invoke('settings:open-extension-folder'),
  },
}
contextBridge.exposeInMainWorld('stocky', bridge)
