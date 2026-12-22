// mac-fence.mjs: how long after a task ends has the macOS log told everything? A fence is one refusal vx makes itself after the task: once its record arrives, all earlier ones have.
// Prints ms from starting the fence to reading it, idle and beside 8 busy sandboxed loops, and whether the 5 refusals made just before it were all read first.
import { spawn, spawnSync } from 'node:child_process'
const tag = '_FENCE' + process.pid
const log = spawn('log', ['stream', '--predicate', `(eventMessage CONTAINS "${tag}")`, '--style', 'compact'])
let seen = '', wake = () => {}
log.stdout.on('data', (d) => { seen += d; wake() })
await new Promise((r) => setTimeout(r, 1500))
const deny = (id, n) => ['-p', `(version 1)(allow default)(deny file-read-data (subpath "/private/etc/x${n}") (with message "${id}"))(deny file-read-data (literal "/private/etc/hosts") (with message "${id}"))`, '/bin/sh', '-c', `for i in $(seq ${n}); do cat /etc/hosts; done 2>/dev/null; exit 0`]
const round = async (i) => {
  spawnSync('sandbox-exec', deny(`T${i}x${tag}`, 5))
  const t0 = performance.now(); const f = `F${i}x${tag}`
  spawn('sandbox-exec', ['-p', `(version 1)(allow default)(deny file-read-data (literal "/private/etc/hosts") (with message "${f}"))`, '/bin/cat', '/etc/hosts'], { stdio: 'ignore' })
  while (!seen.includes(f)) { const ok = await new Promise((r) => { wake = () => r(true); setTimeout(() => r(false), 3000) }); if (!ok && !seen.includes(f)) return [NaN, -1] }
  const ms = performance.now() - t0; const before = seen.slice(0, seen.indexOf(f)).split(`T${i}x${tag}`).length - 1
  await new Promise((r) => setTimeout(r, 300)); return [ms, before, seen.split(`T${i}x${tag}`).length - 1]
}
for (const mode of ['idle', 'busy']) {
  const kids = mode === 'busy' ? Array.from({ length: 8 }, () => spawn('sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/sh', '-c', 'while :; do :; done'], { stdio: 'ignore' })) : []
  const R = []; for (let i = 0; i < 20; i++) R.push(await round(mode + i)); kids.forEach((k) => k.kill('SIGKILL'))
  const ms = R.map((r) => r[0]).sort((a, b) => a - b); console.log(mode, 'fence ms: min', ms[0]?.toFixed(0), 'median', ms[10]?.toFixed(0), 'max', ms[19]?.toFixed(0), '| lost fences', R.filter((r) => r[1] < 0).length, '| task records before the fence', R.map((r) => r[1]).join(','), '| after 300 ms more', R.map((r) => r[2]).join(','))
}
log.kill()
