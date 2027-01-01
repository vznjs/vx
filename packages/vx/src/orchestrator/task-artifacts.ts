// Task entries by key for an executor that runs a task on another machine
// (`ExecutorContext.artifacts`, `CommandContext.artifacts`): the machine
// that ran it saves its outputs and output under the key the order named,
// and the one that needs them restores them, through the workspace's own
// cache (design packages/vx/docs/design/dte-2026-10.md, "Files").

import { without } from './miss-save.js'
import path from 'node:path'
import {
  type CacheLayer,
  type ResolvedRemote,
  cleanOutputPaths,
  committedFiles,
  resolveOutputTree,
  resolveWorkspaceOutputTree,
  sayRemoteFault,
  taskEntryHashes,
} from '../cache/index.js'
import type { CapturedChunk } from '../exec/index.js'
import { lstatOrAbsent, relPosix, secretMask, thrownMessage } from '../util/index.js'
import { LINK_MODE, WORKSPACE_OUTPUT_PREFIX } from '../memo/index.js'

import { laidRows, noteLaid } from './laid-rows.js'
import { decodeOutputLog, encodeOutputLog, maskedOutputLog } from './output-log.js'

/** The task a `TaskArtifacts` call names: where its outputs are and what ran. */
export interface ArtifactTask {
  /** `project#task`. */
  readonly id: string
  /** Absolute. */
  readonly projectDir: string
  readonly command: string
  /** Its `outputs`: project-relative `files`, root-relative `workspaceFiles`. */
  readonly outputs: {
    readonly files: readonly string[]
    readonly workspaceFiles: readonly string[]
  }
  /** The projects inside `projectDir` (absolute), whose files are not its outputs. */
  readonly nestedProjectDirs?: readonly string[]
  /** Its environment, `define` included: a restore masks a secret value in it out of the row's command. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Its `exec.env.secret`: names in `env` whose values are masked whatever the name. */
  readonly secret?: readonly string[]
  /**
   * Files under its outputs it found and left as they were (absolute): an
   * upstream's, which a task may build on, not its entry's.
   */
  readonly others?: ReadonlySet<string>
  /** `ExecuteResult.foreignOutputs`: files and folders its entry leaves out. */
  readonly foreign?: readonly string[] | undefined
  /** `outputs.clean: false`: a restore leaves its earlier entries' files. */
  readonly keep?: boolean
  /** `ExecuteRequest.upstreamHolds`: files a restore leaves, though an earlier entry of the task held them. */
  readonly upstreamHolds?: ((abs: string) => boolean) | undefined
  /** The copy a restore lays (`TaskArtifacts.copyOf`), and no other build of the key: null when no cache holds it. */
  readonly copy?: string
  /** Called once a restore holds the entry, before it lays a file: what must be read or cleared here first. */
  readonly before?: () => Promise<void>
}

/** What a task's run left besides its files: its output, and its time and usage. */
export interface ArtifactRun {
  /** Both streams in the order they were written, as a `BoundedCapture` keeps them. */
  readonly output: readonly CapturedChunk[]
  readonly durationMs: number
  readonly cpuMs?: number
  readonly peakRssBytes?: number
  /** Its environment: a secret value in it is masked out of the stored output. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Its `exec.env.secret`: names in `env` whose values are masked whatever the name. */
  readonly secret?: readonly string[]
  /** No remote held the key when the run asked: its upload asks none first. */
  readonly absent?: boolean
}

export interface TaskArtifacts {
  /**
   * Keeps the files `task`'s outputs match, and its output, as entry
   * `key`: here, and on each remote the workspace writes. Resolves once
   * its own uploads have settled, not another entry's; a remote that fails degrades as a run's
   * upload does. Resolves the output as the entry holds it, secrets masked.
   */
  save(key: string, task: ArtifactTask, run: ArtifactRun): Promise<readonly CapturedChunk[] | void>
  /**
   * Lays entry `key`'s files into the workspace, from the local store or
   * else the first remote holding it, and resolves its output, both streams
   * in the order written; null when
   * none holds it. A key restored here and then saved is not uploaded
   * again.
   */
  restore(key: string, task: ArtifactTask): Promise<CapturedChunk[] | null>
  /**
   * Entry `key`'s output alone, laying no file; null when no cache holds
   * it. An `exec.remote: 'only'` task's files stay off this disk. An entry
   * read off a remote is kept in the local store, so a later `restore`
   * downloads nothing; naming no task, its row reads `<key>#unknown` with
   * no command, and its file names are not checked against any outputs.
   */
  output(key: string): Promise<CapturedChunk[] | null>
  /**
   * True once a remote the run reads holds entry `key`, this machine's
   * entry uploaded to those it writes when none does: another machine of
   * the run reads the remotes alone. False when none holds it and none took it.
   */
  share(key: string): Promise<boolean>
  /**
   * This machine's entry `key` uploaded as entry `as`, whatever the run's
   * policy says of the remotes: where `share` finds none it may write, the
   * run's other machines restore it under `as`, a key only this run knows.
   */
  shareAs?(key: string, as: string): Promise<boolean>
  /**
   * Names the copy of entry `key` this machine holds, the same on every
   * machine that took it: two builds of one key differ. Undefined when it
   * holds none.
   */
  copyOf?(key: string): Promise<string | undefined>
  /**
   * This machine's entry `key` uploaded over each written remote's copy,
   * which another machine of the run found corrupt. True when one took it.
   */
  resend(key: string): Promise<boolean>
  /**
   * Another machine of the run saved entry `key`, its upload took, and this one
   * reads none of it: the run's save of it here sends no second copy.
   */
  savedElsewhere?(key: string): void
  /**
   * Whether a remote the workspace writes took entry `key` when `save`
   * uploaded it; undefined when it writes none. Another machine of the
   * run reads the remotes alone, so false there means only this one has it, and
   * `'held'` that it reads the copy the remote had, maybe another build's.
   */
  uploaded?(key: string): Promise<boolean | 'held' | undefined>
  /**
   * Once `uploaded` said false: why no remote can ever take entry `key` (its
   * size, over a limit), or undefined where the upload only failed.
   */
  refused?(key: string): Promise<string | undefined>
  /**
   * Whether the entry `restore` laid for `task` this run holds `file`
   * (absolute); undefined when it laid none. A folder a task keeps
   * (`outputs.clean: false`) holds files of older runs beside it.
   */
  laid?(
    task: { readonly id: string; readonly projectDir: string },
    file: string,
  ): boolean | undefined
}

export function taskArtifacts(cache: CacheLayer, workspaceRoot: string): TaskArtifacts {
  const laidNames = new WeakMap<object, ReadonlySet<string>>()
  return {
    laid(task, file) {
      const rows = laidRows(cache, task.id)
      if (rows === undefined) return undefined
      let names = laidNames.get(rows)
      if (names === undefined) laidNames.set(rows, (names = new Set(rows.map((r) => r.path))))
      const has = (base: string, prefix: string): boolean => {
        // Under a folder's link, it is the link the entry holds.
        for (let at = file; at.startsWith(base + path.sep); at = path.dirname(at))
          if (names.has(prefix + relPosix(base, at))) return true
        return false
      }
      return has(task.projectDir, '') || has(workspaceRoot, WORKSPACE_OUTPUT_PREFIX)
    },

    async save(key, task, run) {
      const [ownTree, rootTree] = await Promise.all([
        resolveOutputTree({
          projectDir: task.projectDir,
          outputs: task.outputs.files,
          nestedProjectDirs: [...(task.nestedProjectDirs ?? [])],
        }),
        resolveWorkspaceOutputTree({ workspaceRoot, outputs: task.outputs.workspaceFiles }),
      ])
      const folders = (task.others?.size ?? 0) === 0
      const tree = without(task.foreign, ownTree, folders)
      const wsTree = without(task.foreign, rootTree, folders)
      const mine = (f: string) => task.others?.has(f) !== true
      const files = tree.files.filter(mine)
      const ws = wsTree.files.filter(mine)
      const mask = secretMask([process.env, run.env ?? {}], run.secret)
      const log = mask === null ? encodeOutputLog(run.output) : maskedOutputLog(run.output, mask)
      await cache.save({
        hash: key,
        projectDir: task.projectDir,
        outputFiles: files,
        ...(tree.emptyDirs.length > 0 ? { outputDirs: tree.emptyDirs } : {}),
        workspaceRoot,
        ...(ws.length > 0 ? { workspaceOutputFiles: ws } : {}),
        ...(wsTree.emptyDirs.length > 0 ? { workspaceOutputDirs: wsTree.emptyDirs } : {}),
        ...(run.absent === true ? { absent: true } : {}),
        entry: {
          taskId: task.id,
          command: mask?.mask(task.command) ?? task.command,
          durationMs: run.durationMs,
          stdout: log,
          ...(run.cpuMs !== undefined ? { cpuMs: run.cpuMs } : {}),
          ...(run.peakRssBytes !== undefined ? { peakRssBytes: run.peakRssBytes } : {}),
        },
      })
      // Its own upload alone: draining them all, a lint's save waited 3 s
      // for a docs build's beside it on its worker (main b5e0826).
      if (cache.uploaded !== undefined) await cache.uploaded(key)
      else await cache.drainUploads?.()
      return mask === null ? run.output : decodeOutputLog(log)
    },

    async restore(key, task) {
      // The task names the row a remote read writes, and the files its
      // artifact may carry (`CacheGetContext.outputs`). Its command is
      // masked as a save's is, read only by that write.
      const ctx = {
        taskId: task.id,
        get command() {
          return (
            secretMask([process.env, task.env], task.secret)?.mask(task.command) ?? task.command
          )
        },
        outputs: task.outputs,
        ...(task.copy === undefined ? {} : { copy: task.copy }),
      }
      const entry = await (cache.getSaved ? cache.getSaved(key, ctx) : cache.get(key, ctx))
      if (entry === null) return null
      // The remote held another build too.
      if (task.copy !== undefined && (await cache.copyOf?.(key)) !== task.copy) return null
      await task.before?.()
      await cache.restoreOutputs(key, task.projectDir, workspaceRoot, task.outputs)
      // Stamped as a hit's restore stamps them: the landing leaves one it
      // finds current as it lies.
      const stamped = cache.memo.recordOutputStamps?.(key, task.projectDir, workspaceRoot)
      if (stamped !== undefined) await stamped
      noteLaid(
        cache,
        task.id,
        entry.outputRows ??
          // A remote entry names paths only: a linked directory holds what lies under it.
          entry.outputFiles.map((p) => {
            const abs = p.startsWith(WORKSPACE_OUTPUT_PREFIX)
              ? path.join(workspaceRoot, p.slice(WORKSPACE_OUTPUT_PREFIX.length))
              : path.join(task.projectDir, p)
            return lstatOrAbsent(abs)?.isSymbolicLink() === true
              ? { path: p, mode: LINK_MODE }
              : { path: p }
          }),
      )
      // A restore lays files and removes none. A file another entry of the
      // task left here is not this one's, as with a hit.
      if (task.keep === true) return decodeOutputLog(entry.stdout)
      const prefix = WORKSPACE_OUTPUT_PREFIX
      const left = ownLeftovers(cache, task, workspaceRoot, key, new Set(entry.outputFiles))
      const own = (root: string) => (rel: string) =>
        task.upstreamHolds?.(path.join(root, rel)) !== true
      const rels = left.rels.filter(own(task.projectDir))
      const wsRels = left.wsRels.filter(own(workspaceRoot))
      const keep = new Set(
        entry.outputFiles
          .filter((p) => p.endsWith('/'))
          .map((p) =>
            p.startsWith(prefix)
              ? path.join(workspaceRoot, p.slice(prefix.length, -1))
              : path.join(task.projectDir, p.slice(0, -1)),
          ),
      )
      // Nor an empty folder a dependency holds, as the last file in it goes.
      for (const [root, gone] of [
        [task.projectDir, rels],
        [workspaceRoot, wsRels],
      ] as const)
        for (const rel of gone)
          for (let d = path.posix.dirname(rel); d !== '.'; d = path.posix.dirname(d))
            if (task.upstreamHolds?.(path.join(root, d)) === true) keep.add(path.join(root, d))
      if (rels.length > 0)
        await cleanOutputPaths({
          projectDir: task.projectDir,
          rels,
          outputs: task.outputs.files,
          keep,
        })
      if (wsRels.length > 0)
        await cleanOutputPaths({
          projectDir: workspaceRoot,
          rels: wsRels,
          outputs: task.outputs.workspaceFiles,
          keep,
        })
      return decodeOutputLog(entry.stdout)
    },

    async output(key) {
      const entry = await (cache.getSaved ? cache.getSaved(key) : cache.get(key))
      return entry === null ? null : decodeOutputLog(entry.stdout)
    },

    share: (key) => cache.share?.(key) ?? Promise.resolve(false),
    shareAs: (key, as) => cache.shareAs?.(key, as) ?? Promise.resolve(false),
    copyOf: (key) => cache.copyOf?.(key) ?? Promise.resolve(undefined),
    refused: async (key) => cache.refused?.(key),
    savedElsewhere: (key) => cache.savedElsewhere?.(key),
    resend: (key) => cache.resend?.(key) ?? Promise.resolve(false),
    uploaded: (key) => cache.uploaded?.(key) ?? Promise.resolve(undefined),
  }
}

/**
 * What a run's cache is read under, for a machine that runs its tasks
 * (`ExecutorContext.cacheFacts`, `CommandContext.artifactsFor`): the
 * refs the run worked out, so that machine reads as the run would, and
 * the access each remote lent, by plugin.
 */
export interface CacheFacts {
  /** `CacheContext.refs`. */
  readonly refs: readonly string[]
  /** Plugin name → the token its remote's `lend` gave. */
  readonly lent: Readonly<Record<string, string>>
  /** Whether the run has a remote at all, the one way another machine's files come back. */
  readonly remote?: boolean
  /** Epoch ms: the first lent token's end, before which to ask again. */
  readonly expiresAt?: number
}

/**
 * The run's `CacheFacts`: each remote's `lend`, asked now; one that throws
 * lends nothing, said. One the policy keeps from being read (`--force`) too:
 * what the run's own machines make still travels through it.
 */
export async function cacheFacts(
  remotes: readonly ResolvedRemote[],
  refs: readonly string[],
): Promise<CacheFacts> {
  const lent: Record<string, string> = {}
  let expiresAt: number | undefined
  await Promise.all(
    remotes.map(async (r) => {
      if (r.plugin === undefined || r.remote.lend === undefined) return
      // Through a promise, and checked: a plugin's synchronous throw skipped
      // the catch and rejected every remote's answer, and a `null` or a
      // numeric token met `.token` as a TypeError.
      const got = await Promise.resolve()
        .then(() => r.remote.lend!())
        .then((answer: unknown) => {
          if (answer === undefined) return undefined
          if (typeof answer !== 'object' || answer === null)
            throw new Error(
              `it answered ${answer === null ? 'null' : typeof answer}, not { token, expiresAt? }`,
            )
          const { token, expiresAt: ends } = answer as { token?: unknown; expiresAt?: unknown }
          if (typeof token !== 'string') throw new Error('it answered a token that is not a string')
          if (ends !== undefined && !(typeof ends === 'number' && Number.isFinite(ends)))
            throw new Error('it answered an expiresAt that is not a time in ms')
          return { token, ...(ends === undefined ? {} : { expiresAt: ends }) }
        })
        .catch((err: unknown) => {
          // Said: unsaid, the run's workers went without this remote and no line said why.
          const message = thrownMessage(err)
          sayRemoteFault(
            r,
            new Error(`lend of ${r.plugin}'s access failed: ${message}`, { cause: err }),
          )
          return undefined
        })
      if (got === undefined) return
      lent[r.plugin] = got.token
      if (got.expiresAt !== undefined) expiresAt = Math.min(expiresAt ?? Infinity, got.expiresAt)
    }),
  )
  return {
    refs,
    lent,
    remote: remotes.length > 0,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

/**
 * The files the task's other entries hold that `key`'s, which holds `held`, does not, where they
 * lie as that entry left them (the proof a hit trusts).
 */
function ownLeftovers(
  cache: CacheLayer,
  task: ArtifactTask,
  workspaceRoot: string,
  key: string,
  held: ReadonlySet<string>,
): { rels: string[]; wsRels: string[] } {
  const rels = new Set<string>()
  const wsRels = new Set<string>()
  const others = taskEntryHashes(cache, task.id).filter((h) => h !== key)
  const inProject = committedFiles(undefined, task.projectDir)
  const inRoot = committedFiles(undefined, workspaceRoot)
  for (const rows of cache.memo.loadOutputFilesBatch(others).values()) {
    for (const row of rows) {
      if (row.ino === undefined || held.has(row.path)) continue
      const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
      const found = ws ? wsRels : rels
      if (found.has(rel)) continue
      const root = ws ? workspaceRoot : task.projectDir
      // No clean deletes a committed one.
      if ((ws ? inRoot : inProject)(path.join(root, rel))) continue
      if (cache.memo.isOutputsCurrent(root, [{ ...row, path: rel }])) found.add(rel)
    }
  }
  return { rels: [...rels], wsRels: [...wsRels] }
}
