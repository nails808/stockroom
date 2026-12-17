/**
 * Pure keyboard-navigation logic for the asset grid (unit-tested).
 * App.tsx wires these to real key events; shortcuts are ignored while
 * typing in inputs/textareas/selects/contentEditable (existing pattern).
 */

export type GridKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

/**
 * Next focused index for an arrow/Home/End key, respecting the grid's
 * column count and clamping at both ends (no wrap). `current` may be -1
 * (nothing focused yet): any navigation key lands on the first asset.
 */
export function nextGridIndex(current: number, key: GridKey, columns: number, count: number): number {
  if (count <= 0) return -1
  const cols = Math.max(1, Math.floor(columns) || 1)
  if (current < 0 || current >= count) return 0
  switch (key) {
    case 'ArrowLeft': return Math.max(0, current - 1)
    case 'ArrowRight': return Math.min(count - 1, current + 1)
    case 'ArrowUp': return Math.max(0, current - cols)
    case 'ArrowDown': return Math.min(count - 1, current + cols)
    case 'Home': return 0
    case 'End': return count - 1
  }
}

/** True when the event target is a text-entry element (skip shortcuts). */
export function isTypingTarget(target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!target) return false
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
    || target.tagName === 'SELECT' || target.isContentEditable === true
}

export const shortcutHelp: Array<{ keys: string; action: string }> = [
  { keys: '← → ↑ ↓', action: 'Move through the grid' },
  { keys: 'Home / End', action: 'First / last loaded asset' },
  { keys: 'Enter', action: 'Open detail for the focused asset' },
  { keys: 'Space', action: 'Toggle detail panel for the focused asset' },
  { keys: 'F', action: 'Favourite / unfavourite selected asset' },
  { keys: 'T', action: 'Jump to the tag box (opens detail if needed)' },
  { keys: '0–5', action: 'Rate selected asset (0 clears)' },
  { keys: '⌘/Ctrl+A', action: 'Select all loaded assets' },
  { keys: 'Esc', action: 'Close detail / clear selection / close dialog' },
  { keys: '⌘/Ctrl+,', action: 'Open Settings' },
  { keys: '?', action: 'This shortcut help' },
]
