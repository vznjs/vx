import { existsSync, readFileSync } from 'node:fs'
const { OUT, I, C } = process.env as Record<string, string>
const text = (f: string) => (existsSync(`${OUT}/${f}`) ? readFileSync(`${OUT}/${f}`, 'utf8') : '')
const vx = (f: string) => { const m = new Map<string, string>(); const b = text(f).split('\n\n').slice(1); for (const e of b) { const [n, l] = e.split('\n'); m.set(n!, (l ?? '').split('\t').at(2) ?? '') } return m }
const tb = (f: string) => { const m = new Map<string, string>(); const t = text(f).trim(); if (!t) return m; const j = JSON.parse(t.slice(t.indexOf('{'))); m.set('//', j.globalCacheInputs?.hashOfExternalDependencies ?? ''); m.set('//int', j.globalCacheInputs?.hashOfInternalDependencies ?? ''); for (const x of j.tasks) m.set(x.package, x.hashOfExternalDependencies); return m }
// Turborepo keys a package on its own dependencies and reaches the rest through the packages it depends on; vx's digest holds both.
const near = new Map(text('vx.now').split('\n\n').slice(1).map((e) => { const [n, l] = e.split('\n'); return [n!, (l ?? '').split('\t')[0]!.split(',').filter(Boolean)] as const }))
const wide = (u: string[]): string[] => { const s = new Set(u); for (let g = true; g; ) { g = false; for (const [n, d] of near) if (!s.has(n) && d.some((x) => s.has(x))) { s.add(n); g = true } } return [...s] }
const a = vx('vx.prev'), b = vx('vx.now'), s = tb('turbo.prev'), t = tb('turbo.json')
if (a.size && s.size && b.size && t.size) {
  const both = [...b.keys()].filter((k) => a.has(k) && s.has(k) && t.has(k))
  const v = both.filter((k) => a.get(k) !== b.get(k)), g = s.get('//') !== t.get('//'), u = both.filter((k) => g || s.get(k) !== t.get(k))
  const miss = u.filter((k) => !v.includes(k)), w = new Set(wide(u)), extra = s.get('//int') !== t.get('//int') ? [] : v.filter((k) => !w.has(k))
  const f = (l: string[]) => `${l.length} (${l.slice(0, 4).join(', ')})`
  console.log(`${I} ${C.slice(0, 9)} of ${both.length} (vx ${b.size}, turbo ${t.size}): vx ${v.length} turbo ${u.length}${g ? ' (root)' : ''}${miss.length ? ` | ONLY TURBO ${f(miss)}` : ''}${extra.length ? ` | only vx ${f(extra)}` : ''}`)
} else console.log(`${I} ${C.slice(0, 9)} sizes vx ${a.size}/${b.size} turbo ${s.size}/${t.size}`)
