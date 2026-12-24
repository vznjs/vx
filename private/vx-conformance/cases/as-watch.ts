// WATCHED=1: each case that only edits files between runs of one task, said as one watch whose phases are those edits.
import type { Case, Step, WatchPhase } from '../src/spec.ts'

export function asWatch(cases: readonly Case[]): Case[] {
  return cases.flatMap((c) => {
    const first = c.steps.findIndex((s) => 'run' in s)
    if (first < 0) return []
    const head = c.steps.slice(0, first)
    if (!head.every((s) => 'write' in s || 'sh' in s || 'link' in s || 'chmod' in s || 'commit' in s)) return []
    const run = c.steps[first] as Extract<Step, { run: string }>
    const same = (s: Step): boolean =>
      'run' in s &&
      Object.keys(s).every((k) => ['run', 'projects', 'expect'].includes(k)) &&
      s.run === run.run &&
      JSON.stringify(s.projects) === JSON.stringify(run.projects) &&
      s.expect.exit !== 'fail'
    if (!same(run)) return []
    if (Object.values(c.workspace.projects).some((p) => Object.values(p.tasks ?? {}).some((t) => t.persistent))) return []
    const phases: WatchPhase[] = []
    let write: Record<string, string | null> = {}
    let sh: string[] = []
    for (const s of c.steps.slice(first)) {
      if ('run' in s) {
        if (!same(s)) break
        // A deleted or edited output starts no cycle (documented): the next edit or the last run judges it.
        const outputsOnly =
          Object.entries(write).every(([f, v]) => v === null || /(^|\/)(dist|out|lib|gen|build|target)\//.test(f)) &&
          sh.every((x) => /\b(rm|mv|touch|chmod|dist|out|gen|build)\b/.test(x)) && phases.length > 0
        const { files, filesNot } = outputsOnly ? ({} as Step & { files?: undefined; filesNot?: undefined }) : s.expect
        phases.push({
          ...(Object.keys(write).length > 0 ? { write } : {}),
          ...(sh.length > 0 ? { sh: sh.join(' && ') } : {}),
          expect: { ...(files ? { files } : {}), ...(filesNot ? { filesNot } : {}) },
        })
        write = {}
        sh = []
      } else if ('write' in s && sh.length === 0) write = { ...write, ...s.write }
      else if ('sh' in s) sh.push(`( ${s.sh}\n)`)
      else if ('commit' in s) sh.push('git add -A && git -c user.name=c -c user.email=c@c commit -q --allow-empty -m w')
      else if ('chmod' in s)
        for (const [f, m] of Object.entries(s.chmod)) sh.push(`chmod ${m.toString(8)} '${f}'`)
      else break
    }
    if (phases.length < 2) return []
    // An edit phase that says nothing of files proves nothing.
    if (!phases.slice(1).some((p) => p.expect.files || p.expect.filesNot)) return []
    return [{ ...c, id: c.id, needs: [...(c.needs ?? []), 'watch'], steps: [...head, { watch: run.run, ...(run.projects ? { projects: run.projects } : {}), phases }, { ...run, expect: { exit: 0, ...phases.at(-1)!.expect } } as Step] }]
  })
}
