// What the sandbox reads off the machine before a task starts: which reached
// ports have a server, and which devices a grant names.
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { expect, it } from 'bun:test'
import { portsDown, resolveSandboxConfig } from '@vzn/vx-sandbox/testing'

const linux = process.platform === 'linux'

it.skipIf(!existsSync('/proc/net/tcp6') || Bun.which('socat') === null)(
  'a server on an IPv6 socket that holds 127.0.0.1 is up',
  async () => {
    const free = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const { port } = free
    free.stop(true)
    expect(await portsDown([port])).toEqual([port])
    // As every Java server binds it; Bun takes no such address.
    const server = Bun.spawn([
      'socat',
      `TCP6-LISTEN:${port},bind=[::ffff:127.0.0.1],ipv6only=0`,
      '-',
    ])
    try {
      const table = `FFFF00000100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
      for (let i = 0; i < 500 && !readFileSync('/proc/net/tcp6', 'utf8').includes(table); i++)
        await Bun.sleep(10)
      expect(await portsDown([port])).toEqual([])
    } finally {
      server.kill()
      await server.exited
    }
  },
)

// A port the kernel forwards (a Kubernetes NodePort) is in no table of
// listeners: the task waited for a server that was there all along.
it.skipIf(!linux)('a port that answers is up, listed or not', async () => {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = server
  expect(await portsDown([port], new Set())).toEqual([])
  server.stop(true)
  expect(await portsDown([port], new Set())).toEqual([port])
})

it.skipIf(!linux || !existsSync('/dev/null'))('a read pattern names the devices it matches', () => {
  const { allowRead } = resolveSandboxConfig({ allow: { read: ['/dev/nul*'] } }, os.tmpdir())
  expect(allowRead).toContain('/dev/null')
})
