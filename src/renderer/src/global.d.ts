import type { Bridge } from '../../shared/types'
declare global { interface Window { stocky: Bridge & { assets: Bridge['assets'] & { pathsFromFiles(files: File[]): string[] } } } }
export {}
