// No import from ../api: the Node-only test project loads this file without the DOM types.

/** What a server left at the destination next to its copy; `info` is missing when it could not be read. */
export interface CopyInstall {
  folder: string
  info?: {
    installName?: string
    hardware?: string
    lastUpdated?: string
  }
}

const time = (install: CopyInstall): number => Date.parse(install.info?.lastUpdated ?? '') || 0

/** Most recently updated copy first: after a move, that is the server the user is looking for. */
export function sortInstalls(installs: CopyInstall[]): CopyInstall[] {
  return [...installs].sort((a, b) => time(b) - time(a) || a.folder.localeCompare(b.folder))
}

export function installLabel(install: CopyInstall, formatDate: (date: string) => string): string {
  const { installName, hardware, lastUpdated } = install.info ?? {}
  return [
    installName ? `${installName} (${install.folder})` : install.folder,
    hardware,
    lastUpdated ? `last copy ${formatDate(lastUpdated)}` : undefined
  ]
    .filter(Boolean)
    .join(' · ')
}
