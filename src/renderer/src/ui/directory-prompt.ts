/**
 * First-load asset-directory prompt logic (unit-tested).
 * There is no default library directory: one only counts as set when the
 * user previously chose it (persisted library root) and it still opens.
 */
export type DirectoryPromptState = {
  licensed: boolean
  /** True once the saved-directory lookup has finished. */
  libraryChecked: boolean
  hasLibrary: boolean
  dismissed: boolean
}

export function shouldPromptForDirectory(state: DirectoryPromptState): boolean {
  return state.licensed && state.libraryChecked && !state.hasLibrary && !state.dismissed
}

export function directoryStatusLabel(root: string | null | undefined): string {
  return root && root.trim().length > 0 ? root : 'Not set'
}
