// One task's own proxy: the runtime's proxy is the run's and judges every
// connection by the union of all tasks' network lists, so a task reached a
// host only another task of the run declared. Each networked task gets this
// front on its own socket, which judges by the task's lists and hands what
// it allows to the run's proxy as its parent (that proxy still applies the
// union and its address guard). A task names itself to a proxy by a
// username it writes, so only the socket it was given says which task it is.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP, isIPv6, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { machineProxy } from './machine-proxy.js'

/** The deep modules of the runtime the front is built from: its own proxy code, not a copy. */
async function loadProxyParts() {
  // Literal specifiers: `bun build --compile` embeds only what it can see.
  const [http, socks, mux, pattern, parent, address] = await Promise.all([
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'),
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/socks-proxy.js'),
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/mux-proxy.js'),
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/domain-pattern.js'),
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/parent-proxy.js'),
    import('@anthropic-ai/sandbox-runtime/dist/sandbox/address.js'),
  ])
  return { http, socks, mux, pattern, parent, address }
}

/** Whether these are the headers of the runtime's own "Bad Gateway" (`respondUpstreamError`). */
function ownBadGateway(headers: unknown): boolean {
  if (typeof headers !== 'object' || headers === null) return false
  const own = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return (
    own.get('content-type') === 'text/plain' &&
    [...own.keys()].every((k) => ['content-type', 'content-length', 'date'].includes(k))
  )
}

export interface TaskProxy {
  close(): Promise<void>
}

/**
 * Listen at `endpoint` (a unix socket path, or 0 for a localhost port) for
 * one task. Returns the bound port when `endpoint` is 0.
 */
export async function startTaskProxy(opts: {
  endpoint: string | 0
  allowed: readonly string[]
  denied: readonly string[]
  /** The run's proxy: its port and the session token both legs carry. */
  runProxyPort: number
  token: string
  /** The task's attribution key (`srt.<encodedCommand>`'s suffix). */
  encodedCommand: string
  /** A refusal this front made, in the runtime's own record form. */
  refused(line: string): void
}): Promise<TaskProxy & { port: number | undefined }> {
  const { http, socks, mux, pattern, parent, address } = await loadProxyParts()
  /** The proxy this machine reaches the network through, as the run's proxy reads it. */
  const beyond = parent.resolveParentProxy(machineProxy())
  const resolvedBeyond = (host: string, isHttps: boolean): boolean =>
    beyond !== undefined &&
    !parent.shouldBypassParentProxy(beyond, host) &&
    parent.selectParentProxyUrl(beyond, { isHttps }) !== undefined
  /** A host this front dials on this machine itself: loopback, or the unspecified address, which reaches it too. */
  const local = (h: string): boolean =>
    address.isLoopbackName(h) ||
    address.isLoopbackAddress(h) ||
    /^(?:0\.\d+\.\d+\.\d+|::|::ffff:0:[\da-f]{1,4})$/i.test(h)
  const allows = (host: string, port: number): boolean =>
    opts.allowed.some((a) => pattern.matchesDomainPatternWithPort(host, port, a))
  /** An address of this machine an allowed name leads to and to nothing else. */
  const leads = new Map<string, Promise<string | undefined>>()
  const leadsHere = (host: string): Promise<string | undefined> => {
    let at = leads.get(host)
    if (at === undefined) {
      at = lookup(host, { all: true }).then(
        (found) => {
          const own = new Set(
            Object.values(networkInterfaces())
              .flatMap((i) => i ?? [])
              .map((i) => i.address),
          )
          const here = found.filter(
            (f) => own.has(f.address) || address.isLoopbackAddress(f.address),
          )
          return here.length === found.length ? here[0]?.address : undefined
        },
        () => undefined,
      )
      leads.set(host, at)
    }
    return at
  }
  /** `plain`: an http:// request, which a machine with only HTTPS_PROXY sends past that proxy. */
  const filter = async (port: number, host: string, plain = false): Promise<boolean> => {
    const deny = (reason: string) => {
      opts.refused(`deny network-outbound ${host}:${port} (${reason})`)
      return false
    }
    if (!parent.isValidHost(host)) return deny('malformed host')
    const canonical: string = parent.canonicalizeHost(host) ?? host
    if (opts.denied.some((d) => pattern.matchesDomainPatternWithPort(canonical, port, d)))
      return deny('host is on the deny list')
    // A portless `localhost` reached every port this machine listens on:
    // a loopback host passes only an entry that names its port.
    const named = local(canonical) ? opts.allowed.filter((a) => /:\d+$/.test(a)) : opts.allowed
    if (named.some((a) => pattern.matchesDomainPatternWithPort(canonical, port, a))) {
      // The run's proxy refuses a name that leads to this machine (`/etc/hosts`,
      // GitHub's relay for its own API) unless the address is listed too, and
      // says only that it did: the fix line named the entry the task had.
      if (local(canonical) || isIP(canonical) !== 0 || resolvedBeyond(canonical, !plain))
        return true
      const at = await leadsHere(canonical)
      if (at === undefined || allows(at, port)) return true
      return deny(`resolved to ${isIPv6(at) ? `[${at}]` : at}:${port}, an address of this machine`)
    }
    if (local(canonical)) return deny('a loopback host is reached only on a port the list names')
    return deny('host is not on the allow list')
  }
  const user = encodeURIComponent(`srt.${opts.encodedCommand}`)
  const up = new URL(
    `http://${user}:${encodeURIComponent(opts.token)}@127.0.0.1:${opts.runProxyPort}`,
  )
  // Every allowed connection goes on to the run's proxy, which applies the
  // run's lists and address guard again; only a loopback host, which the
  // runtime never sends to a parent, is dialed from here, and only one the
  // task named.
  const parentProxy = {
    httpUrl: up,
    httpsUrl: up,
    noProxy: { all: false, suffixes: [], cidr: new BlockList() },
  }
  // A socket file is this task's alone, so it needs no token: a client that sends
  // none (Java's HttpClient, rsync) got a 407. A localhost port is anyone's.
  const asked = opts.endpoint === 0 ? { proxyAuthToken: opts.token } : {}
  const httpServer = http.createHttpProxyServer({
    // A CONNECT hands a way to explain a refusal; a plain request hands none.
    filter: (port: number, host: string, _s: unknown, _c: unknown, explain?: unknown) =>
      filter(port, host, explain === undefined),
    parentProxy,
    ...asked,
  })
  // Node's limit ends an upload of over 5 minutes; the server behind has its own.
  httpServer.requestTimeout = 0
  // The runtime answers a plain HTTP request it could not deliver with a 502 of
  // its own, which a client that takes any answer saved as the server's bytes.
  // Without a sandbox that is a failed connection, so it is one here. Its answer
  // is known by its headers: a server's 502 says more than these.
  httpServer.prependListener('request', (_req: IncomingMessage, res: ServerResponse) => {
    const send = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse
    res.writeHead = ((status: number, ...rest: unknown[]) => {
      const headers = rest.at(-1)
      if (status === 502 && ownBadGateway(headers)) {
        res.socket?.destroy()
        return res
      }
      return send(status, ...rest)
    }) as typeof res.writeHead
  })
  const socksServer = socks.createSocksProxyServer({
    filter: (port: number, host: string) => filter(port, host),
    parentProxy,
    ...asked,
  })
  const front = mux.createMuxProxyServer({
    httpServer,
    handleSocksConnection: (s: Socket) => socksServer.handleConnection(s),
  })
  await front.listenHttpBackend()
  await new Promise<void>((resolve, reject) => {
    front.server.once('error', reject)
    if (opts.endpoint === 0) front.server.listen(0, '127.0.0.1', () => resolve())
    else front.server.listen(opts.endpoint, () => resolve())
  })
  front.unref()
  return { port: front.getPort(), close: () => front.close() }
}
