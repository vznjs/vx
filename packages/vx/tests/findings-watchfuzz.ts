// `vx watch` over random workspaces with dev servers and random edits.
// bun tests/findings-watchfuzz.ts <seed> <count>   (GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1; SHOW=1 prints each step)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { rng } from './helpers/rng.js'
import { lock } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/orchestrator-fixture.js'

type Kind = 'server' | 'cached' | 'uncached' | 'group'
const [from, count] = [Number(process.argv[2]), Number(process.argv[3])]
const BIN = path.join(import.meta.dir, '../src/bin.ts')
let steps = 0
for (let seed = from; seed < from + count; seed++) {
  const r = rng(seed * 104729 + 11)
  const f = await makeWorkspace('vx-watchfuzz-')
  const state = mkdtempSync('/tmp/vx-watchstate-')
  process.env['VX_CACHE_DIR'] = path.join(state, 'cache')
  const n = 2 + Math.floor(r() * 5)
  const kind: Kind[] = [],
    deps: number[][] = [],
    dir: string[] = [],
    src: string[] = []
  for (let i = 0; i < n; i++) {
    const k = r()
    kind.push(k < 0.35 ? 'server' : k < 0.8 ? 'cached' : k < 0.92 ? 'uncached' : 'group')
    deps.push(Array.from({ length: i }, (_, j) => j).filter(() => r() < 0.45))
  }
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
  const all = Array.from({ length: n }, (_, i) => i)
  let asked = all.filter(() => r() < 0.5)
  if (asked.length === 0) asked = [n - 1]
  // A server asked for, or one such a server or a group asked for reaches, keeps running over an edit.
  const kept = new Set<number>()
  const reach = (i: number): void => {
    if (kind[i] === 'server') kept.add(i)
    if (kind[i] === 'server' || kind[i] === 'group') deps[i]!.forEach(reach)
  }
  asked.forEach(reach)
  const feeds = (i: number) =>
    deps[i]!.filter(
      (d) =>
        kind[d] === 'cached' ||
        kind[d] === 'uncached' ||
        (kind[d] === 'server' && !kept.has(d) && !kept.has(i)),
    )
  for (const i of all) {
    const read = feeds(i)
      .map(
        (d) =>
          `printf '('; cat ${kind[d] === 'server' ? `${state}/seen.p${d}` : `../p${d}/out.txt`}; printf ')'; `,
      )
      .join('')
    const up = deps[i]!.filter((d) => kind[d] === 'server')
      .map(
        (d) =>
          `test -f ${state}/up.p${d} || { echo "p${i}: p${d} down" >> ${state}/down; exit 9; }; `,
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
      `grep -q FAIL src.txt && exit 1\n${up}\n{ cat src.txt; ${read}} > ${state}/seen.p${i}\ntrap 'rm -f ${state}/up.p${i}; exit 0' TERM INT\necho x >> ${state}/started.p${i}\nsleep 0.0${Math.floor(r() * 9)}\necho $$ > ${state}/up.p${i}\necho READY\nwhile :; do sleep 0.05; done\n`,
    )
    writeFileSync(
      path.join(dir[i]!, 'task.sh'),
      `grep -q FAIL src.txt && exit 1\n${up}sleep 0.${Math.floor(r() * 30)}\n{ cat src.txt; ${read}} > out.tmp && mv out.tmp out.txt\n`,
    )
  }
  writeFileSync(path.join(f.root, '.gitignore'), 'out.txt\nout.tmp\n')
  await lock(f.root)
  for (const a of [
    ['add', '-A'],
    ['commit', '-qm', 'i'],
  ])
    Bun.spawnSync(['git', ...a], { cwd: f.root })
  const expected = (i: number): string =>
    src[i]! +
    feeds(i)
      .map((d) => `(${expected(d)})`)
      .join('')
  const failing = (i: number) =>
    [...closure([i])].some((x) => src[x]!.startsWith('FAIL') && kind[x] !== 'group')
  const shape = `${all.map((i) => `p${i}:${kind[i]}[${deps[i]}]`).join(' ')} asked ${asked.map((i) => `p${i}`)}`
  if (process.env['SHOW']) console.log(seed, shape, f.root, state)
  const out = Bun.file(path.join(state, 'log'))
  const p = Bun.spawn(['bun', BIN, 'watch', ...asked.map((i) => `p${i}#t`)], {
    cwd: f.root,
    env: process.env,
    stdin: 'ignore',
    stdout: out,
    stderr: Bun.file(path.join(state, 'err')),
  })
  const log: string[] = ['start']
  const wrong = (): string[] => {
    const w: string[] = []
    for (const i of closure(asked)) {
      if (failing(i)) continue
      if (kind[i] === 'server') {
        // One only hits need may stay down.
        if (kept.has(i) && !existsSync(path.join(state, `up.p${i}`))) w.push(`server p${i} is down`)
      } else if (kind[i] !== 'group') {
        const at = path.join(dir[i]!, 'out.txt'),
          got = existsSync(at) ? readFileSync(at, 'utf8') : '(none)'
        if (got !== expected(i)) w.push(`p${i} holds ${got}, want ${expected(i)}`)
      }
    }
    return w
  }
  const settle = async (): Promise<string[]> => {
    let w: string[] = []
    for (let t = 0; t < 250; t++) {
      w = wrong()
      if (w.length === 0 || p.exitCode !== null) break
      await Bun.sleep(60)
    }
    return p.exitCode !== null ? [`watch exited ${p.exitCode}`, ...w] : w
  }
  const say = (m: string) =>
    console.log(
      `${seed} step ${log.length - 1}: ${m}\n   ${shape}\n   ${log.join('\n   ')}\n   ${f.root} ${state}`,
    )
  let broke = false
  // An undo during the first run is D12.
  let settled = false
  for (let step = 0; step < 9; step++) {
    if (step > 0) {
      const did: string[] = []
      for (let k = r() < 0.3 ? 2 : 1; k > 0; k--) {
        const i = Math.floor(r() * n)
        src[i] = r() < 0.2 ? `FAIL${step}` : `s${i}.${Math.floor(r() * 4) + (settled ? 0 : 1)}`
        writeFileSync(path.join(dir[i]!, 'src.txt'), src[i]!)
        did.push(`p${i}=${src[i]}`)
        if (r() < 0.5) await Bun.sleep(Math.floor(r() * 400))
      }
      log.push(did.join(' '))
    }
    // Some edits land while the last cycle runs.
    if (r() < 0.35 && step < 8) continue
    const w = await settle()
    steps++
    settled ||= readFileSync(path.join(state, 'log'), 'utf8').includes('watching ')
    if (process.env['SHOW']) console.log('  ', log.at(-1), w.length === 0 ? 'ok' : w)
    if (w.length > 0) {
      say(w.join('; '))
      broke = true
      break
    }
  }
  p.kill('SIGINT')
  const ended = await Promise.race([p.exited, Bun.sleep(10_000).then(() => 'HUNG' as const)])
  if (ended === 'HUNG') {
    say('SIGINT did not end watch')
    p.kill('SIGKILL')
    broke = true
  }
  for (const i of all)
    if (existsSync(path.join(state, `up.p${i}`))) {
      say(`server p${i} left running`)
      broke = true
      try {
        process.kill(Number(readFileSync(path.join(state, `up.p${i}`), 'utf8')), 'SIGKILL')
      } catch {}
    }
  if (existsSync(path.join(state, 'down'))) {
    say(
      `ran without a server: ${readFileSync(path.join(state, 'down'), 'utf8').trim().split('\n').slice(0, 3).join(', ')}`,
    )
    broke = true
  }
  if (!broke) {
    rmSync(f.root, { recursive: true, force: true })
    rmSync(state, { recursive: true, force: true })
  }
}
console.log('ok', steps)
process.exit(0)
