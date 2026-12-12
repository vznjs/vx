// A sandboxed server with no `allow.localBinding` port list binds in its own
// network namespace on Linux: it boots, says ready, and nothing outside can
// reach it. Its sandboxed client fails with its own tool's error (curl's 52
// or 7), and nothing named the cause.

import type { SandboxConfig, SandboxGrants } from '../config.js'
import { portsHeld } from './bridges.js'
import { loopbackPorts } from './paths.js'

/** A server a task ran beside: its id and its own sandbox, if any. */
export interface ServerBeside {
  readonly id: string
  readonly sandbox?: SandboxConfig
}

/**
 * The line beside a failed sandboxed task that reaches a loopback port no
 * server it depends on exposes: every such server is sandboxed (an
 * unsandboxed one binds the host's loopback itself), none lists the port in
 * `localBinding` (`true` bridges nothing on Linux), the task does not bind
 * it itself, and nothing on the host holds it. Linux only: on macOS the
 * host sees a sandboxed bind.
 */
export function unboundServerLine(
  taskId: string,
  allow: SandboxGrants | undefined,
  servers: readonly ServerBeside[],
  platform: NodeJS.Platform = process.platform,
  held: (ports: readonly number[]) => number[] = portsHeld,
): string | undefined {
  if (platform !== 'linux' || servers.length === 0) return undefined
  if (servers.some((s) => s.sandbox === undefined)) return undefined
  const ownPorts = (lb: boolean | readonly number[] | undefined) => (Array.isArray(lb) ? lb : [])
  const exposed = new Set([
    ...ownPorts(allow?.localBinding),
    ...servers.flatMap((s) => ownPorts(s.sandbox?.allow?.localBinding)),
  ])
  // One port at a time: a port this run bridges answers alone, unread in /proc/net.
  const ports = loopbackPorts(allow?.network).filter(
    (p) => !exposed.has(p) && held([p]).length === 0,
  )
  if (ports.length === 0) return undefined
  const ids = servers.map((s) => s.id)
  const list = `[${ports.join(', ')}]`
  const where =
    ids.length === 1
      ? `its server ${ids[0]} runs sandboxed and binds in its own network`
      : `its servers ${ids.join(', ')} run sandboxed and bind in their own networks`
  return (
    `vx: ${taskId} reaches localhost:${ports.join(', localhost:')}, but ${where}, which nothing ` +
    `outside reaches. Expose the port: exec.sandbox.allow.localBinding: ${list} on ` +
    `${ids.length === 1 ? ids[0] : 'the one that serves it'}.`
  )
}
