// Random workspaces with dev servers, a remote cache and partly cached dependants, run in sequences.
// bun tests/findings-srvfuzz.ts <seed> <count>   (GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1; SHOW=1 prints each step)
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { rng } from './helpers/rng.js'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace, silentLogger } from './helpers/orchestrator-fixture.js'
process.env['VX_RUN_KILL_GRACE'] ??= '500ms'

type Kind = 'server' | 'cached' | 'uncached' | 'group'
const [from, count] = [Number(process.argv[2]), Number(process.argv[3])]
let steps = 0
for (let seed = from; seed < from + count; seed++) {
  const r = rng(seed * 104729 + 7)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const f = await makeWorkspace('vx-srvfuzz-')
  const n = 3 + Math.floor(r() * 5)
  const kind: Kind[] = [],
    deps: number[][] = [],
    dir: string[] = [],
    src: string[] = []
  for (let i = 0; i < n; i++) {
    const k = r()
    kind.push(k < 0.35 ? 'server' : k < 0.8 ? 'cached' : k < 0.92 ? 'uncached' : 'group')
    deps.push(Array.from({ length: i }, (_, j) => j).filter(() => r() < 0.4))
    const outs = deps[i]!.filter((d) => kind[d] === 'cached' || kind[d] === 'uncached')
    const ups = deps[i]!.filter((d) => kind[d] === 'server')
    const check = ups
      .map(
        (d) =>
          `test -f ../p${d}/up || { echo "server p${d} is down" >&2; echo p${i}-p${d} >> ../../down.log; exit 9; }; `,
      )
      .join('')
    const dl = `dependsOn: [${deps[i]!.map((d) => `'p${d}#t'`).join(', ')}],`
    const task =
      kind[i] === 'group'
        ? `{ ${dl} }`
        : kind[i] === 'server'
          ? `{ ${dl} exec: { command: 'sh srv.sh', persistent: { readyWhen: 'READY' } }, inputs: { files: ['src.txt'] } }`
          : `{ ${dl} exec: { command: 'sh task.sh' }, inputs: { files: ['src.txt'] }, outputs: { files: ['out.txt'] }${kind[i] === 'cached' ? ', cache: true' : ''} }`
    dir.push(
      await addProject(f.root, `p${i}`, `export default { name: 'p${i}', tasks: { t: ${task} } }`),
    )
    src.push(`s${i}.0`)
    writeFileSync(path.join(dir[i]!, 'src.txt'), src[i]!)
    writeFileSync(
      path.join(dir[i]!, 'srv.sh'),
      `${check}grep -q FAIL src.txt && exit 1\ntrap 'rm -f up; exit 0' TERM INT\necho x >> ../../started.p${i}\necho $$ > up\necho READY\nwhile :; do sleep 0.05; done\n`,
    )
    writeFileSync(
      path.join(dir[i]!, 'task.sh'),
      `${check}echo x >> ../../ran.p${i}\nsleep 0.0${Math.floor(r() * 9)}\ngrep -q FAIL src.txt && exit 1\n${check}{ cat src.txt; for d in ${outs.join(' ')}; do printf '('; cat ../p$d/out.txt; printf ')'; done; } > out.txt\n`,
    )
  }
  const store = new Map<string, Uint8Array>()
  const remote: RemoteCacheLayer = {
    has: async (h) => (store.has(h) ? {} : null),
    hasMany: async (hs) => new Map(hs.filter((h) => store.has(h)).map((h) => [h, {}])),
    async get(h) {
      await Bun.sleep(Math.floor(r() * 120))
      const b = store.get(h)
      return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
    },
    async put(h, b) {
      store.set(h, new Uint8Array(await b.arrayBuffer()))
    },
  }
  const expected = (i: number): string =>
    src[i]! +
    deps[i]!.filter((d) => kind[d] === 'cached' || kind[d] === 'uncached')
      .map((d) => `(${expected(d)})`)
      .join('')
  const closure = (is: number[]): Set<number> => {
    const s = new Set<number>(),
      st = [...is]
    while (st.length) {
      const x = st.pop()!
      if (!s.has(x)) {
        s.add(x)
        st.push(...deps[x]!)
      }
    }
    return s
  }
  const log: string[] = []
  const bad = (m: string) => {
    console.log(
      `${seed} step ${log.length}: ${m}\n   ${log.slice(-4).join('\n   ')}\n   ${kind.map((k, i) => `p${i}:${k}[${deps[i]}]`).join(' ')}`,
    )
  }
  let hung = false
  for (let step = 0; step < 7 && !hung; step++) {
    const did: string[] = []
    const e = r()
    if (step > 0) {
      if (e < 0.4) {
        const i = Math.floor(r() * n)
        src[i] = r() < 0.2 ? `FAIL${step}` : `s${i}.${Math.floor(r() * 3)}`
        writeFileSync(path.join(dir[i]!, 'src.txt'), src[i]!)
        did.push(`edit p${i}=${src[i]}`)
      }
      if (r() < 0.4) {
        rmSync(path.join(f.root, '.vx', 'cache'), { recursive: true, force: true })
        did.push('wipe local')
      }
      if (r() < 0.3) {
        for (const h of [...store.keys()]) if (r() < 0.4) store.delete(h)
        did.push('drop some remote')
      }
      if (r() < 0.3) {
        const i = Math.floor(r() * n)
        rmSync(path.join(dir[i]!, 'out.txt'), { force: true })
        did.push(`rm out p${i}`)
      }
    }
    for (let i = 0; i < n; i++) {
      rmSync(path.join(f.root, `started.p${i}`), { force: true })
      rmSync(path.join(f.root, `ran.p${i}`), { force: true })
    }
    rmSync(path.join(f.root, 'down.log'), { force: true })
    const asked = Array.from({ length: n }, (_, i) => i).filter(
      (i) => kind[i] !== 'server' && r() < 0.5,
    )
    if (asked.length === 0) continue
    const useRemote = r() < 0.8,
      concurrency = 1 + Math.floor(r() * 4),
      failFast = r() < 0.2
    log.push(
      `${did.join(', ')} | run ${asked.map((i) => `p${i}`).join(' ')} conc ${concurrency}${useRemote ? ' remote' : ''}${failFast ? ' ff' : ''}`,
    )
    if (process.env['SHOW']) console.log(log.at(-1))
    const ac = new AbortController()
    f.log.length = 0
    f.err.length = 0
    const res = await Promise.race([
      run({
        cwd: f.root,
        tasks: asked.map((i) => `p${i}#t`),
        log: silentLogger(f),
        concurrency,
        failFast,
        signal: ac.signal,
        ...(useRemote ? { remoteCache: remote } : {}),
        handoff: { remoteReadOnlyByDefault: false },
      } as Parameters<typeof run>[0]).catch((x: unknown) => x as Error),
      Bun.sleep(20_000).then(() => 'HUNG' as const),
    ])
    steps++
    if (res === 'HUNG') {
      bad('HUNG')
      ac.abort()
      hung = true
      break
    }
    if (res instanceof Error) {
      bad(`threw ${res.message}`)
      break
    }
    const all = closure(asked)
    const failing = (i: number) =>
      [...closure([i])].some((x) => src[x]!.startsWith('FAIL') && kind[x] !== 'group')
    // A failing server nobody needed may stay unstarted: only real work counts.
    const st = new Map(res.outcomes.map((o) => [Number(o.node.id.slice(1, -2)), o]))
    if (process.env['SHOW'])
      console.log(
        '  ',
        [...st].map(([i, o]) => `p${i}:${o.status}`).join(' '),
        'started',
        kind
          .map((_, i) => i)
          .filter((i) => existsSync(path.join(f.root, `started.p${i}`)))
          .join(),
      )
    if (existsSync(path.join(f.root, 'down.log')))
      bad(
        `ran without a server: ${readFileSync(path.join(f.root, 'down.log'), 'utf8').trim()} ${JSON.stringify([...st].map(([i, o]) => `p${i}:${o.status}`))}`,
      )
    const want = [...all].every((i) => !failing(i))
    if (want && !res.ok)
      bad(
        `not ok: ${[...st].map(([i, o]) => `p${i}:${o.status}`).join(' ')} ${f.err.join('|').slice(0, 300)}`,
      )
    for (const i of all) {
      if (kind[i] === 'server' || kind[i] === 'group') {
        if (existsSync(path.join(dir[i]!, 'up'))) {
          bad(`server p${i} left running`)
          rmSync(path.join(dir[i]!, 'up'))
        }
        if (kind[i] === 'server' && existsSync(path.join(f.root, `started.p${i}`))) {
          const starts = readFileSync(path.join(f.root, `started.p${i}`), 'utf8').length / 2
          if (starts > 1) bad(`server p${i} started ${starts} times`)
          const users = (x: number): number[] =>
            kind
              .map((_, j) => j)
              .filter((j) => all.has(j) && deps[j]!.includes(x))
              .flatMap((j) => (kind[j] === 'server' || kind[j] === 'group' ? users(j) : [j]))
          if (
            want &&
            !asked.includes(i) &&
            !kind.some((k, j) => k === 'group' && asked.includes(j) && closure([j]).has(i)) &&
            users(i).every((j) => (st.get(j)?.status ?? '').startsWith('cache-hit'))
          )
            bad(`server p${i} started for hits only (${users(i)})`)
        }
        continue
      }
      if (!st.has(i)) {
        bad(`p${i} has no outcome`)
        continue
      }
      if (failing(i) && st.get(i)!.status === 'success') {
        const why = [...closure([i])].filter((x) => src[x]!.startsWith('FAIL'))
        bad(`p${i} succeeded over failing ${why}`)
      }
      if (want) {
        const p = path.join(dir[i]!, 'out.txt'),
          got = existsSync(p) ? readFileSync(p, 'utf8') : '(none)'
        if (got !== expected(i)) bad(`p${i} (${st.get(i)!.status}) out ${got} want ${expected(i)}`)
      }
    }
  }
  if (!hung) rmSync(f.root, { recursive: true, force: true })
}
console.log('ok', steps)
process.exit(0)
