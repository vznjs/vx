import path from 'node:path'

/**
 * Where vx keeps every repository's store under `home`: the platform's cache
 * folder (`~/Library/Caches` on macOS, `~/.cache` elsewhere), `vx/stores`.
 * Spelled out, not read from `storesHome()`, so a row proves the place.
 */
export function storesUnder(home: string): string {
  const caches = process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']
  return path.join(home, ...caches, 'vx', 'stores')
}
