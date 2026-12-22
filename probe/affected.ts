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
const less = changed.filter((t) => !aff.has(t.id))
const needed = new Set<string>()
const walk = (id: string): void => { for (const d of cur.get(id)?.deps ?? []) if (!needed.has(d)) { needed.add(d); walk(d) } }
for (const t of changed) walk(t.id)
const more = [...aff.values()].filter((t) => t.cacheStatus !== 'group' && t.hash === prev.get(t.id)?.hash && t.hash !== undefined && !needed.has(t.id))
const diffKey = [...aff.values()].filter((t) => cur.has(t.id) && cur.get(t.id)!.hash !== t.hash)
const f = (l: T[]) => `${l.length} (${l.slice(0, 3).map((t) => t.id).join(', ')})`
console.log(`${I} ${C.slice(0, 9)} of ${cur.size}: key changed ${changed.length}, affected ${aff.size}${less.length ? ` | NOT AFFECTED ${f(less)}` : ''}${more.length ? ` | same key ${f(more)}` : ''}${diffKey.length ? ` | OTHER KEY ${f(diffKey)}` : ''}`)
