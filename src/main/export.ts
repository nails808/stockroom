import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import sharp from 'sharp'
import type { AltTextMode, ExportFileResult, ExportFormat, ExportProgress, ExportReport } from '../shared/types'

export type ExportItem = {
  id: number
  name: string
  path: string
  mimeType: string
  /** Alt text: AI description if present, else notes. */
  altText: string
}

export type ExportSettings = {
  format: ExportFormat
  /** Longest edge in pixels; 0 = original size. Never enlarges. */
  maxDimension: number
  /** 1-100, JPEG/WebP only (PNG is lossless). */
  quality: number
  altTextMode: AltTextMode
}

const formatExtension: Record<ExportFormat, string> = { jpeg: '.jpg', png: '.png', webp: '.webp' }

/** Turn alt text into a safe, readable filename stem (max ~60 chars). */
export function altTextFilenameStem(altText: string): string {
  const slug = altText
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return slug
}

/** First free path for stem+ext in dir; never overwrites an existing file. */
export function uniqueOutputPath(dir: string, stem: string, extension: string): string {
  let candidate = join(dir, `${stem}${extension}`)
  let suffix = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${suffix++})${extension}`)
  }
  return candidate
}

/**
 * Export assets to a folder, optimised for web use.
 *
 * Images go through sharp: EXIF orientation applied, resized so the longest
 * edge is at most maxDimension (never enlarged), converted to the chosen
 * format. Animated GIFs export as their first frame in the chosen format.
 * Videos are copied as the original file unchanged (no ffmpeg is bundled,
 * so transcoding/poster export is not offered; format/size/quality settings
 * apply to images only) — the report still lists them per file.
 *
 * Alt text (AI description, else notes) can be written as a .txt sidecar
 * next to each export and/or used as the filename. Existing files are never
 * overwritten: collisions get a numbered suffix. Per-file errors are
 * collected in the report instead of aborting the batch.
 */
export async function exportAssets(
  items: ExportItem[],
  destination: string,
  settings: ExportSettings,
  onProgress: (progress: ExportProgress) => void = () => undefined,
): Promise<ExportReport> {
  mkdirSync(destination, { recursive: true })
  const quality = Math.max(1, Math.min(100, Math.round(settings.quality) || 82))
  const maxDimension = Math.max(0, Math.min(20_000, Math.floor(settings.maxDimension) || 0))
  const results: ExportFileResult[] = []

  for (const [index, item] of items.entries()) {
    onProgress({ done: index, total: items.length, currentName: item.name })
    const result: ExportFileResult = { id: item.id, name: item.name, outputPath: null, sidecarPath: null, error: null }
    try {
      const isVideo = item.mimeType.startsWith('video/')
      const originalStem = basename(item.name, extname(item.name)) || `asset-${item.id}`
      const altStem = settings.altTextMode === 'filename' || settings.altTextMode === 'both'
        ? altTextFilenameStem(item.altText)
        : ''
      const stem = altStem || originalStem
      const extension = isVideo ? extname(item.name).toLowerCase() || '.mp4' : formatExtension[settings.format]
      const outputPath = uniqueOutputPath(destination, stem, extension)

      if (isVideo) {
        copyFileSync(item.path, outputPath, 1) // COPYFILE_EXCL: never overwrite
      } else {
        let pipeline = sharp(item.path, { animated: false }).rotate()
        if (maxDimension > 0) {
          pipeline = pipeline.resize({ width: maxDimension, height: maxDimension, fit: 'inside', withoutEnlargement: true })
        }
        if (settings.format === 'jpeg') pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true })
        else if (settings.format === 'png') pipeline = pipeline.png({ compressionLevel: 9 })
        else pipeline = pipeline.webp({ quality })
        await pipeline.toFile(outputPath)
      }
      result.outputPath = outputPath

      if ((settings.altTextMode === 'sidecar' || settings.altTextMode === 'both') && item.altText.trim()) {
        const sidecarStem = basename(outputPath, extname(outputPath))
        const sidecarPath = uniqueOutputPath(destination, sidecarStem, '.txt')
        writeFileSync(sidecarPath, `${item.altText.trim()}\n`, { encoding: 'utf8', flag: 'wx' })
        result.sidecarPath = sidecarPath
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message.slice(0, 240) : 'Export failed'
    }
    results.push(result)
  }
  onProgress({ done: items.length, total: items.length, currentName: '' })

  return {
    destination,
    exported: results.filter(r => r.error === null).length,
    failed: results.filter(r => r.error !== null).length,
    results,
  }
}
