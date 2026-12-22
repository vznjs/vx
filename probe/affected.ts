import { readFileSync } from 'node:fs'
const { OUT, I, C, R } = process.env as Record<string, string>
type T = { id: string; hash?: string; cacheStatus: string; deps: string[] }
const rd = (f: string): Map<string, T> => {
  const s = readFileSync(`${OUT}/${f}`, 'utf8').trim()
  return new Map(s ? (JSON.parse(s).tasks as T[]).map((t) => [t.id, t]) : [])
}
const prev = rd('prev.json'), cur = rd('new.json')
let aff = new Map<string, T>()
try { aff = rd('aff.json') } catch (e) { console.log(`${I} aff unreadable: ${String(e).slice(0, 80)}`) }
const err = readFileSync(`${OUT}/aff.err`, 'utf8').trim().split('\n')[0] ?? ''
if (R !== '0') console.log(`${I} ${C.slice(0, 9)} --affected exit ${R}: ${err.slice(0, 200)}`)
const changed = [...cur.values()].filter((t) => t.cacheStatus !== 'group' && t.hash !== prev.get(t.id)?.hash)
const less = changed.filter((t) => !aff.has(t.id) && t.cacheStatus !== 'no-cache')
const needed = new Set<string>()
const walk = (id: string): void => { for (const d of cur.get(id)?.deps ?? []) if (!needed.has(d)) { needed.add(d); walk(d) } }
for (const t of changed) walk(t.id)
// A group or no-op stands for its dependencies: with one of them changed it is needed whole.
const moved = new Set(changed.map((t) => t.id))
for (let grew = true; grew; ) { grew = false; for (const t of cur.values()) if (!moved.has(t.id) && (t.hash !== prev.get(t.id)?.hash || t.deps.some((d) => moved.has(d)))) { moved.add(t.id); walk(t.id); grew = true } }
const more = [...aff.values()].filter((t) => t.cacheStatus !== 'group' && t.hash === prev.get(t.id)?.hash && t.hash !== undefined && !needed.has(t.id))
const diffKey = [...aff.values()].filter((t) => cur.has(t.id) && cur.get(t.id)!.hash !== t.hash && t.cacheStatus !== 'no-cache')
const f = (l: T[]) => `${l.length} (${l.slice(0, 3).map((t) => t.id).join(', ')})`
console.log(`${I} ${C.slice(0, 9)} of ${cur.size}: key changed ${changed.length}, affected ${aff.size}${less.length ? ` | NOT AFFECTED ${f(less)}` : ''}${more.length ? ` | same key ${f(more)}` : ''}${diffKey.length ? ` | OTHER KEY ${f(diffKey)}` : ''}`)

if (process.env.EXPLAIN && less.length + more.length + diffKey.length) {
  const sh = (c: string) => Bun.spawnSync(['sh', '-c', c]).stdout.toString()
  const n = Number(sh(`cat ${OUT}/explained 2>/dev/null | wc -l`))
  if (n < 8) {
    sh(`echo ${I} >> ${OUT}/explained`)
    console.log('   files: ' + sh('git diff --name-only HEAD~1 | head -14').split('\n').join(' '))
    for (const t of [less[0], more[0], diffKey[0]]) if (t) {
      const [p, k] = t.id.split('#')
      console.log(`   ${t.id} prev ${prev.get(t.id)?.hash} all ${cur.get(t.id)?.hash} aff ${aff.get(t.id)?.hash} status ${cur.get(t.id)?.cacheStatus}/${aff.get(t.id)?.cacheStatus} alldeps ${cur.get(t.id)?.deps.length} affdeps ${aff.get(t.id)?.deps.length}`)
      const again = JSON.parse(sh(`${process.env.VXBIN} run ${t.id} --dry --format json`)).tasks.find((x: T) => x.id === t.id)
      const again2 = JSON.parse(sh(`${process.env.VXBIN} run ${t.id} --dry --format json`)).tasks.find((x: T) => x.id === t.id)
      console.log(`   alone ${again?.hash} ${again2?.hash}`)
      if (n < 3) console.log(sh(`${process.env.VXBIN} show ${t.id} | cut -c1-300 | head -40`))
      console.log(sh(`git diff HEAD~1 -- .vx/dependencies.lock | grep '^[-+]' | grep -F '${p}' | cut -c1-240 | head -6`))
      console.log(sh(`git diff HEAD~1 -- .vx/projects.lock | grep '^[-+]' | cut -c1-240 | head -8`))
    }
  }
}
