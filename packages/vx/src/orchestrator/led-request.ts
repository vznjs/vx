// What a machine that runs this run's tasks (`hostRun`) is told of it: what
// was asked, and the variables its tasks read.

import type { TaskNode } from '../graph/index.js'
import { runSalt } from './task-hash.js'
import {
  ESSENTIAL_ENV,
  expandEnvNames,
  HOST_ENV,
  type LeadEnv,
  ownEnv,
  taskEnvSource,
} from '../util/index.js'

/** The run as another machine's `hostRun` joins it. */
export interface LedRequest {
  /** The tasks asked for, by id. */
  readonly tasks: readonly string[]
  readonly forwardArgs?: readonly string[] | undefined
  readonly excludeDependencies?: 'all' | readonly string[] | undefined
  readonly timeout?: number | undefined
  /** This checkout, as vx spells it. */
  readonly root: string
  /** Each variable set here that a task may see or key. */
  readonly env: LeadEnv['env']
  /** What the key of a task with no `inputs` folds: this run's alone. */
  readonly salt: string
}

export function ledRequest(
  nodes: ReadonlyMap<string, TaskNode>,
  options: Pick<LedRequest, 'forwardArgs' | 'excludeDependencies' | 'timeout'>,
  root: string,
): LedRequest {
  const source = taskEnvSource()
  const names = new Set<string>(ESSENTIAL_ENV.filter((n) => n !== 'PATH' && !HOST_ENV.includes(n)))
  const tasks: string[] = []
  for (const node of nodes.values()) {
    if (node.requested) tasks.push(node.id)
    const keyed = node.config.inputs?.env ?? []
    for (const n of expandEnvNames(keyed)) names.add(n)
    // A name that is the machine's own stays so, unless a key holds it.
    for (const n of expandEnvNames(node.config.exec?.env?.passThrough ?? []))
      if (n !== 'PATH' && !HOST_ENV.includes(n)) names.add(n)
  }
  // No prototype: on `{}`, a name `__proto__` hit the setter and was not sent.
  const env: Record<string, string> = Object.create(null)
  for (const n of names) {
    const value = ownEnv(source, n)
    if (value !== undefined) env[n] = value
  }
  const { forwardArgs, excludeDependencies, timeout } = options
  return {
    tasks,
    ...(forwardArgs === undefined ? {} : { forwardArgs }),
    ...(excludeDependencies === undefined ? {} : { excludeDependencies }),
    ...(timeout === undefined ? {} : { timeout }),
    root,
    env,
    salt: runSalt(),
  }
}
