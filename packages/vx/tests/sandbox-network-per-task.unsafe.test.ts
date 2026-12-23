// The proxy is the run's and reads its allowlist from the run's init, the
// union of every task's (`initSandbox`): a task could reach a host only
// another task of the same run declared.
import { rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { machineProxy, resetSandbox, sayUnusableProxy } from '@vzn/vx-sandbox/testing'
import { onNotice } from '../src/util/index.js'
import { makeBox } from './helpers/box.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox per-task network test')
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
const fetching = (host: string) => `"bun -e \\"await fetch('https://${host}').catch(() => {})\\""`

describe.skipIf(!available)('a network grant', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-net-per-task-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('reaches only its own task, not another task of the same run', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'true', sandbox: { allow: { read: ['.'], network: ['a.example.com'] } } } },
        b: { exec: { command: ${fetching('a.example.com')}, sandbox: { allow: { read: ['.'], network: ['b.example.com'] } } } },
      } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['a', 'b'], log: quiet })
    const b = r.outcomes.find((o) => o.node.id.endsWith('#b'))
    expect([b?.status, b?.sandbox?.lines]).toEqual([
      'failed',
      ['deny network-outbound a.example.com:443 (host is not on the allow list)'],
    ])
  })

  // The runtime hands a networked task its proxy's session token in the
  // env (CLOUDSDK_PROXY_PASSWORD, the proxy URLs' password); a task that
  // printed its env put it in the terminal, the cached log and `vx last`.
  it("masks the proxy's token in what the task prints", async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'echo "P=$CLOUDSDK_PROXY_PASSWORD U=$HTTPS_PROXY"', sandbox: { allow: { read: ['.'], network: ['a.example.com'] } } } },
      } }\n`,
    })
    let out = ''
    const r = await run({
      cwd: root,
      tasks: ['a'],
      log: { ...quiet, taskStdout: (_n, c) => void (out += c) },
    })
    expect(r.outcomes[0]?.status).toBe('success')
    expect(out).toMatch(/^P=\*\*\* U=http:\/\/[^:@\s]+:\*\*\*@localhost:\d+\n$/)
  })

  it('reaches nothing from a task that lists no network', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'true', sandbox: { allow: { read: ['.'], network: ['a.example.com'] } } } },
        b: { exec: { command: ${fetching('a.example.com')}, sandbox: { allow: { read: ['.'] } } } },
      } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['a', 'b'], log: quiet })
    const b = r.outcomes.find((o) => o.node.id.endsWith('#b'))
    expect(b?.status).toBe('failed')
  })

  it('lets an ignored refusal of its own front pass', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'true', sandbox: { allow: { read: ['.'], network: ['a.example.com'] } } } },
        b: { exec: { command: ${fetching('a.example.com')}, sandbox: { allow: { read: ['.'], network: ['b.example.com'] }, ignore: { network: ['a.example.com:443'] } } } },
      } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['a', 'b'], log: quiet })
    const b = r.outcomes.find((o) => o.node.id.endsWith('#b'))
    expect(b?.status).toBe('success')
  })

  it("is not refused by another task's deny", async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'true', sandbox: { allow: { read: ['.'], network: ['a.example.com'] }, deny: { network: ['b.example.com'] } } } },
        b: { exec: { command: ${fetching('b.example.com')}, sandbox: { allow: { read: ['.'], network: ['b.example.com'] } } } },
      } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['a', 'b'], log: quiet })
    const b = r.outcomes.find((o) => o.node.id.endsWith('#b'))
    expect([b?.status, b?.sandbox?.lines ?? []]).toEqual(['success', []])
  })

  it('refuses its own deny under network: true', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'true', sandbox: { allow: { read: ['.'], network: ['*.example.com'] } } } },
        b: { exec: { command: ${fetching('b.example.com')}, sandbox: { allow: { read: ['.'], network: true }, deny: { network: ['b.example.com'] } } } },
      } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['a', 'b'], log: quiet })
    const b = r.outcomes.find((o) => o.node.id.endsWith('#b'))
    expect([b?.status, b?.sandbox?.lines]).toEqual([
      'failed',
      ['deny network-outbound b.example.com:443 (host is on the deny list)'],
    ])
  })
})

describe('the proxy this machine sits behind', () => {
  it.each([
    [{ ALL_PROXY: 'http://p:1' }, { http: 'http://p:1', https: 'http://p:1' }],
    [{ all_proxy: 'p:1' }, { http: 'http://p:1', https: 'http://p:1' }],
    [{ ALL_PROXY: 'http://p:1', HTTP_PROXY: 'http://q:1' }, { https: 'http://p:1' }],
    [{ ALL_PROXY: 'http://p:1', http_proxy: 'q:1', https_proxy: 'q:1' }, undefined],
    [{ ALL_PROXY: 'socks5h://p:1', HTTP_PROXY: 'http://q:1' }, undefined],
    [{ HTTPS_PROXY: 'http://q:1' }, undefined],
    [
      { ALL_PROXY: 'http://p:1', HTTP_PROXY: 'socks5://q:1', HTTPS_PROXY: 'q:1' },
      { http: 'http://p:1' },
    ],
    [
      { ALL_PROXY: 'socks5://q:1', all_proxy: 'http://p:1', http_proxy: 'q:1' },
      { https: 'http://p:1' },
    ],
  ])('%j adds %j', (env, add) => {
    expect(machineProxy(env)).toEqual(add)
  })

  it('is said once when it is SOCKS alone', () => {
    const said: string[] = []
    const back = onNotice((n) => said.push(n.text))
    try {
      sayUnusableProxy({})
      sayUnusableProxy({ ALL_PROXY: 'socks5://p:1', HTTPS_PROXY: 'http://q:1' })
      expect(said).toEqual([])
      for (let i = 0; i < 2; i++) sayUnusableProxy({ all_proxy: 'socks5h://me:pw@p:1' })
      expect(said).toEqual([
        "[vx] sandbox: all_proxy names a socks5h proxy, which the sandbox cannot use, so a sandboxed task's granted hosts are reached without it. Set HTTPS_PROXY to an HTTP proxy.\n",
      ])
    } finally {
      back()
    }
  })

  // Only the proxy knows the name: the client got "Bad Gateway".
  it.skipIf(!available)('is used when ALL_PROXY alone names it', async () => {
    const asked: string[] = []
    const proxy = http.createServer((q, r) => {
      asked.push(q.url!)
      r.end('through\n')
    })
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
    const names = Object.keys(process.env).filter((n) => /^(https?|all|no)_proxy$/i.test(n))
    const before = Object.fromEntries(names.map((n) => [n, process.env[n]]))
    for (const n of names) delete process.env[n]
    process.env['ALL_PROXY'] = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    // The runtime reads it as it starts, and the check above started it.
    await resetSandbox()
    const b = await makeBox()
    try {
      const r = await b.task('curl -sS -m 5 http://registry.corp.test:8080/x', {
        network: ['registry.corp.test:8080'],
      })
      expect([r.status, r.out, asked]).toEqual([
        'success',
        'through\n',
        ['http://registry.corp.test:8080/x'],
      ])
    } finally {
      delete process.env['ALL_PROXY']
      Object.assign(process.env, before)
      await resetSandbox()
      proxy.close()
      await rm(b.root, { recursive: true, force: true })
    }
  })
})
