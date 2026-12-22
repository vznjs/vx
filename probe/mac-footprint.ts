// mac-footprint.ts PID: the tree's memory on a Mac from libproc in this process (no `ps`, no `footprint`): resident and physical footprint added up, and what one look costs.
import { dlopen, ptr } from 'bun:ffi'
const c = dlopen('/usr/lib/libSystem.B.dylib', {
  proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' },
  proc_listchildpids: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
}).symbols
const info = new BigUint64Array(64) // rusage_info_v4: uuid, then u64s: [8] resident, [9] phys_footprint, [30] its highest ever
const kids = new Int32Array(4096)
function look(root: number) {
  let n = 0, rss = 0n, foot = 0n, top = 0n
  const stack = [root]
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (c.proc_pid_rusage(pid, 4, ptr(info)) === 0) { n++; rss += info[8]!; foot += info[9]!; if (info[30]! > top) top = info[30]! }
    const k = c.proc_listchildpids(pid, ptr(kids), kids.byteLength)
    for (let i = 0; i < k; i++) if (kids[i]! > 0) stack.push(kids[i]!)
  }
  return { n, rss, foot, top }
}
const root = Number(process.argv[2]); const r = look(root); const t: number[] = []
for (let i = 0; i < 20; i++) { const s = performance.now(); look(root); t.push(performance.now() - s) }
t.sort((a, b) => a - b); const mb = (b: bigint) => Math.round(Number(b) / 2 ** 20)
console.log(`libproc: ${r.n} processes, resident ${mb(r.rss)} MB, footprint added up ${mb(r.foot)} MB, largest ever of one ${mb(r.top)} MB, a look ${t[10]!.toFixed(2)} ms`)
