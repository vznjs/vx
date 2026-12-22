// Follows vx-migrate's own todo: each package's inputs '**', its outputs what its build was seen to write.
import { readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
const made = readFileSync(process.env.OUT + '/own2', 'utf8').split('\n').filter(Boolean).map((l) => l.slice(0, l.lastIndexOf(' ')))
const cfgs = execSync("git ls-files '*vx.config.*'").toString().split('\n').filter(Boolean)
const dirs = cfgs.map((c) => c.split('/').slice(0, -1).join('/')).sort((a, b) => b.length - a.length)
const outs = new Map<string, Set<string>>()
for (const f of made) {
  const d = dirs.find((x) => x !== '' && f.startsWith(x + '/'))
  if (!d) { console.log('outside every project: ' + f); continue }
  const r = f.slice(d.length + 1).split('/')
  const s = outs.get(d) ?? new Set(); outs.set(d, s)
  s.add(r.length === 1 ? r[0]! : r[0] === 'src' ? r.join('/') : r[0] + '/**')
}
let n = 0
for (const c of cfgs) {
  const o = [...(outs.get(c.split('/').slice(0, -1).join('/')) ?? [])]
  if (o.length === 0 || o.length > 60) { if (o.length) console.log('too many outputs: ' + c); continue }
  const t = readFileSync(c, 'utf8'); let hit = false
  const u = t.replace(/^    build: \{\n((?:.*\n)*?)    \},/m, (w) => w.replace(/^      \/\/ inputs: .*$/m, () => { hit = true; return "      inputs: { files: ['**'] }, outputs: { files: " + JSON.stringify(o) + ' }, cache: true,' }))
  if (hit) { writeFileSync(c, u); n++ }
}
console.log(n + ' of ' + cfgs.length + ' builds cached')
