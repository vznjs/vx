// The machine as if it had started anew since the last run.
import { Database } from 'bun:sqlite'
import { readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** `cut`: a test emptied files as a power cut does, which leaves their change time as it was. */
export function anotherBoot(root: string, cut = false): void {
  const db = new Database(path.join(root, '.vx/cache/cache.db'))
  db.exec("UPDATE schema_meta SET value = 'another' WHERE key = 'boot'")
  db.close()
  if (!cut) return
  const kept = path.join(root, '.vx/cache/kept')
  for (const f of readdirSync(kept))
    if (f.endsWith('.wrote')) writeFileSync(path.join(kept, f), String(Date.now() + 1000))
}
