// The proxy this machine reaches the network through, where the runtime
// does not find it: it reads HTTP_PROXY and HTTPS_PROXY alone, and dialed
// each granted host itself on a machine that sets ALL_PROXY.

import { sandboxHost } from '@vzn/vx'

const { notify } = sandboxHost

const scheme = (url: string): string => /^([a-z][a-z\d+.-]*):\/\//i.exec(url)?.[1] ?? 'http'
const usable = (url: string): boolean => /^https?$/i.test(scheme(url))

let said = false

/** What the runtime is told beside its own reading of the environment; undefined adds nothing. */
export function machineProxy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { http?: string; https?: string } | undefined {
  const http = (name: string): string | undefined =>
    [env[name], env[name.toLowerCase()]].find((url) => url && usable(url))
  const all = http('ALL_PROXY')
  if (all === undefined) return undefined
  const url = /^https?:\/\//i.test(all) ? all : `http://${all}`
  const add = {
    ...(http('HTTP_PROXY') === undefined ? { http: url } : {}),
    ...(http('HTTPS_PROXY') === undefined ? { https: url } : {}),
  }
  return Object.keys(add).length === 0 ? undefined : add
}

/** Says once that a machine with nothing but a SOCKS proxy has its granted hosts dialed without it. */
export function sayUnusableProxy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (said) return
  const set = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']
    .flatMap((n) => [n, n.toLowerCase()])
    .flatMap((name) => (env[name] ? [{ name, url: env[name] }] : []))
  const [first] = set
  if (first === undefined || set.some((v) => usable(v.url))) return
  said = true
  notify({
    kind: 'line',
    tone: 'warn',
    text:
      `[vx] sandbox: ${first.name} names a ${scheme(first.url)} proxy, which the sandbox cannot use, ` +
      `so a sandboxed task's granted hosts are reached without it. Set HTTPS_PROXY to an HTTP proxy.\n`,
  })
}
