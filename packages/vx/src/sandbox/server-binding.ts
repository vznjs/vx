// A sandboxed server with no `allow.localBinding` port list binds in its own
// network namespace on Linux: it boots, says ready, and nothing outside can
// reach it. Its sandboxed client fails with its own tool's error (curl's 52
// or 7), and nothing named the cause.

import type { SandboxConfig } from '../config.js'
import { portsHeld } from './bridges.js'
import { loopbackPorts } from './paths.js'

/** A server a task ran beside: its id and its own sandbox, if any. */
export interface ServerBeside {
  readonly id: string
  readonly sandbox?: SandboxConfig
}

/**
 * The line beside a failed sandboxed task that reaches a loopback port no
 * server it ran beside exposes: every server is sandboxed (an unsandboxed
 * one binds the host's loopback itself), none lists the port in
 * `localBinding` (`true` bridges nothing on Linux), and nothing on the host
 * holds it. Linux only: on macOS the host sees a sandboxed bind.
 */
export function unboundServerLine(
  taskId: string,
  network: true | readonly string[] | undefined,
  servers: readonly ServerBeside[],
  platform: NodeJS.Platform = process.platform,
  held: (ports: readonly number[]) => number[] = portsHeld,
): string | undefined {
  if (platform !== 'linux' || servers.length === 0) return undefined
  if (servers.some((s) => s.sandbox === undefined)) return undefined
  const exposed = new Set(
    servers.flatMap((s) => {
      const lb = s.sandbox?.allow?.localBinding
      return Array.isArray(lb) ? lb : []
    }),
  )
  const wanted = loopbackPorts(network).filter((p) => !exposed.has(p))
  const taken = new Set(held(wanted))
  const ports = wanted.filter((p) => !taken.has(p))
  if (ports.length === 0) return undefined
  const ids = servers.map((s) => s.id)
  const list = `[${ports.join(', ')}]`
  const where =
    ids.length === 1
      ? `its server ${ids[0]} runs sandboxed`
      : `its servers ${ids.join(', ')} run sandboxed`
  return (
    `vx: ${taskId} reaches localhost:${ports.join(', localhost:')}, but ${where} and binds in ` +
    `its own network, which nothing outside reaches. Expose the port: ` +
    `exec.sandbox.allow.localBinding: ${list} on ${ids.length === 1 ? ids[0] : 'the one that serves it'}.`
  )
}
