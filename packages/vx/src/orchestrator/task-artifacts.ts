// Task entries by key for an executor that runs a task on another machine
// (`ExecutorContext.artifacts`, `HostedRun.artifacts`), through the
// workspace's own cache: what a run saves and restores by itself needs none
// of this (design packages/vx/docs/design/dte-2026-10.md, "Files").

import { without } from './miss-save.js'
import {
  type CacheLayer,
  type ResolvedRemote,
  resolveOutputTree,
  resolveWorkspaceOutputTree,
  sayRemoteFault,
} from '../cache/index.js'
import type { CapturedChunk } from '../exec/index.js'
import { secretMask, thrownMessage } from '../util/index.js'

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
  /** `ExecuteResult.foreignOutputs`: files and folders its entry leaves out. */
  readonly foreign?: readonly string[] | undefined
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
   * Entry `key`'s output alone, laying no file; null when no cache holds
   * it. An `exec.remote: 'only'` task's files stay off this disk. An entry
   * read off a remote is kept in the local store; naming no task, its row
   * reads `<key>#unknown` with no command, and its file names are not
   * checked against any outputs.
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
}

export function taskArtifacts(cache: CacheLayer, workspaceRoot: string): TaskArtifacts {
  return {
    async save(key, task, run) {
      const [ownTree, rootTree] = await Promise.all([
        resolveOutputTree({
          projectDir: task.projectDir,
          outputs: task.outputs.files,
          nestedProjectDirs: [...(task.nestedProjectDirs ?? [])],
        }),
        resolveWorkspaceOutputTree({ workspaceRoot, outputs: task.outputs.workspaceFiles }),
      ])
      const tree = without(task.foreign, ownTree)
      const wsTree = without(task.foreign, rootTree)
      const mask = secretMask([process.env, run.env ?? {}], run.secret)
      const log = mask === null ? encodeOutputLog(run.output) : maskedOutputLog(run.output, mask)
      await cache.save({
        hash: key,
        projectDir: task.projectDir,
        outputFiles: tree.files,
        ...(tree.emptyDirs.length > 0 ? { outputDirs: tree.emptyDirs } : {}),
        workspaceRoot,
        ...(wsTree.files.length > 0 ? { workspaceOutputFiles: wsTree.files } : {}),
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

    async output(key) {
      const entry = await (cache.getSaved ? cache.getSaved(key) : cache.get(key))
      return entry === null ? null : decodeOutputLog(entry.stdout)
    },

    share: (key) => cache.share?.(key) ?? Promise.resolve(false),
    shareAs: (key, as) => cache.shareAs?.(key, as) ?? Promise.resolve(false),
    copyOf: (key) => cache.copyOf?.(key) ?? Promise.resolve(undefined),
    refused: async (key) => cache.refused?.(key),
    resend: (key) => cache.resend?.(key) ?? Promise.resolve(false),
    uploaded: (key) => cache.uploaded?.(key) ?? Promise.resolve(undefined),
  }
}

/**
 * What a run's cache is read under, for a machine that runs its tasks
 * (`ExecutorContext.cacheFacts`, `HostRunOptions.facts`): the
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
