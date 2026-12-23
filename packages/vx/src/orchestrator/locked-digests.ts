// A run keys a claimed file from what `vx lock` recorded of it in
// `.vx/dependencies.lock`, as it takes configs from the config lock. The
// record holds no hash of the file (each change would rewrite that line and
// conflict on GitHub), so the run proves it against the claimant's own
// digests of the file as it is now: `lockfile_memos` keeps them by the
// file's hash, so after `vx lock` (which writes them) or one earlier run a
// warm run parses nothing, and a cold one parses once. A record that is not
// what the file resolves to (an install, a merge of two pull requests that
// each changed it) refuses the run before any key is folded, naming the file
// and `vx lock`. A present file with no record, or no lock at all, refuses
// when a claimant asks for it: an absent record is never read as "no
// dependencies". The other files the digests read (`extras`: a `link:`
// directory, a patch) are handed to the claimant with their recorded hashes:
// a linked directory is edited with no install, so one that moved is the
// claimant's to digest anew, not a refusal; the file is then proved by
// the claimant's digests under the recorded hashes. A claimant that cannot
// digest so (not `lockfileClaim`) is held to its digests now.

import {
  DEPENDENCIES_LOCK_NAME,
  type DependenciesLock,
  lockKey,
  recordedDigests,
} from '../workspace/index.js'
import { UserError } from '../util/index.js'
import type { KeyHookContext, LockedFile } from './plugin.js'

const refused = (message: string): UserError => new UserError(message, 'VX_E_LOCK')

/**
 * `KeyHookContext.locked` for one run, over the claimed files' bytes as
 * the run read them (`readClaimedFiles`; absent ones are missing) and the
 * dependencies lock the run's discovery read (`lockedDependencies`). Each
 * recorded claimed file is checked first: one whose bytes moved, or that
 * is gone, throws here.
 */
export async function lockedFiles(
  workspaceRoot: string,
  claimed: readonly string[],
  bytes: ReadonlyMap<string, Uint8Array>,
  /** Null when the run claims no file. */
  lock: DependenciesLock | null,
  /** The run's projects, by which a project directory names its record. */
  projects: readonly { name: string; dir: string }[],
  /**
   * The claimant's digests of `file` as it is now, each extra file with its
   * hash now; with `asOf`, as if each extra held that hash (`asRecorded`
   * when the claimant answered so).
   */
  now: (
    file: string,
    asOf?: Readonly<Record<string, string>>,
  ) => Promise<
    | {
        projects: Readonly<Record<string, string>>
        extras?: Readonly<Record<string, string>>
        asRecorded?: true
      }
    | undefined
  >,
): Promise<KeyHookContext['locked']> {
  const records = new Map<string, LockedFile>()
  const nameAt = new Map(projects.map((p) => [lockKey(workspaceRoot, p.dir), p.name]))
  for (const file of claimed) {
    const rec = lock === null ? undefined : recordedDigests(lock, file)
    if (rec === undefined) continue
    const stale = (): UserError => refused(`${file} changed since \`vx lock\`: run \`vx lock\``)
    if (!bytes.has(file)) throw stale()
    const live = await now(file)
    if (live === undefined) throw stale()
    // An extra file that moved since is the claimant's to digest anew, but
    // the file itself must still be what was locked: digested under the
    // recorded extras, it gives the recorded digests. Such a claimant's
    // extras are named by the file, so another set is the file's change.
    let digests = live.projects
    const extras = live.extras ?? {}
    if (!Bun.deepEquals(extras, rec.extras)) {
      const asOf = await now(file, rec.extras)
      // A claimant that cannot answer so has only its digests now to be held to.
      if (asOf?.asRecorded === true) digests = asOf.projects
      const named = (r: Readonly<Record<string, string>>) => Object.keys(r).sort()
      if (asOf?.asRecorded === true && !Bun.deepEquals(named(extras), named(rec.extras)))
        throw stale()
    }
    for (const p of projects)
      if (rec.has(p.name) && (digests[p.name] || undefined) !== rec.of(p.name)) throw stale()
    records.set(file, {
      extras: rec.extras,
      digest(projectDir) {
        const dir = lockKey(workspaceRoot, projectDir)
        const name = nameAt.get(dir)
        if (name === undefined || !rec.has(name))
          throw refused(`${dir} is not in ${DEPENDENCIES_LOCK_NAME}: run \`vx lock\``)
        return rec.of(name)
      },
    })
  }
  return async (file) => {
    const rec = records.get(file)
    if (rec !== undefined || !bytes.has(file)) return rec
    throw refused(`${file} is not in ${DEPENDENCIES_LOCK_NAME}: run \`vx lock\``)
  }
}
