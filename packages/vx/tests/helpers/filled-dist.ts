// Steps that fill one `dist`, whose pages move between them, and the builds after.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'bun:test'
import { build, change, start } from './joined-steps.js'
import { app, holds, root } from './kept-shared-dist.js'
import { lib, step } from './recorded-steps.js'
import { runsOnWorker } from './runs-elsewhere.js'

/** Steps that fill `dist`, and which makes a, b, c and d: `+` cached, `~` starts clean, `=` names each file, `#` has its command in a script, `*` reads that script but runs its command, `-` alone is out of the config, `!` marks every page after, `>` takes b away, `>>` a too, `<` gives a and b another name for a later `>>`, `@` gives c one for good, `^` its record is no dotfile, `%` its own page has the name of its script, `&` has a new name, `213:` in front of the first is the order they run in, `dates` goes by the date, `lists` by one record of all its files. */
function filled(kinds: string, who: string, scripts = new Map<string, string>()): string {
  const pages = ['a', 'b', 'c', 'd']
  const [steps, order] = [kinds.replace(/^\d+:/, '').split(' '), /^(\d+):/.exec(kinds)?.[1] ?? '']
  const name = (n: number): string => (steps[n - 1]!.includes('&') ? `s${n}new` : `s${n}`)
  return steps
    .map((kind, i) => {
      if (kind === '-') return ''
      const [is, z, rec] = [
        (k: string) => kind.startsWith(k),
        `dist/${kind.includes('%') ? `s${i + 1}.txt` : `z${i}`}`,
        `dist/${kind.includes('^') ? '' : '.'}r${i}`,
      ]
      const all = `dist/${kind.includes('^') ? '' : '.'}all${i}`
      const make = (f: string): string => {
        const copy = `cp lib/${f} dist/${f}`
        if (is('copies')) return copy
        if (is('dates')) return `[ -e dist/${f} ] && [ ! lib/${f} -nt dist/${f} ] || ${copy}`
        if (is('lists')) return `grep -qx "${f} $(cat lib/${f})" ${all} || ${copy}`
        if (is('finds')) return `cmp -s lib/${f} dist/${f} || ${copy}`
        return `cmp -s lib/${f} ${rec}/${f} || { ${copy}; cp lib/${f} ${rec}/${f}; }`
      }
      const its = pages.filter((_p, n) => who[n] === String(i + 1))
      const command = [
        // One that copies makes the folder of the second one's record too.
        `mkdir -p dist ${is('records') ? rec : is('copies') ? 'dist/.r1' : ''}`,
        is('copies') ? `echo > ${z}` : `[ -e ${z} ] || echo > ${z}`,
        // What it no longer makes leaves the record.
        ...(is('records')
          ? pages.filter((f) => !its.includes(f)).map((f) => `rm -f ${rec}/${f}`)
          : []),
        ...(is('lists') ? [`touch ${all}`] : []),
        ...its.map(make),
        ...(is('lists')
          ? [`(true; ${its.map((f) => `echo "${f} $(cat lib/${f})"; `).join('')}) > ${all}`]
          : []),
        ...(kind.includes('!')
          ? ['for f in dist/?; do grep -q made $f || echo made >> $f; done']
          : []),
        ...(kind.includes('<')
          ? ['for f in a b; do [ ! -e dist/$f ] || { cat dist/$f > dist/mid$f; rm dist/$f; }; done']
          : []),
        ...(kind.includes('@')
          ? ['[ ! -e dist/c ] || { cat dist/c > dist/tookc; rm dist/c; }']
          : []),
        ...(kind.includes('>>') && kinds.includes('<')
          ? [
              'for f in a b; do [ ! -e dist/mid$f ] || { cat dist/mid$f > dist/took$f; rm dist/mid$f; }; done',
            ]
          : []),
        ...(kind.includes('>')
          ? ['[ ! -e dist/b ] || { cat dist/b > dist/tookb; rm dist/b; }']
          : []),
        ...(kind.includes('>>')
          ? ['[ ! -e dist/a ] || { cat dist/a > dist/tooka; rm dist/a; }']
          : []),
      ].join('; ')
      const line = steps.map((_k, n) => Number(order[n] ?? n + 1))
      const above = line.slice(0, line.indexOf(i + 1)).findLast((n) => steps[n - 1] !== '-')
      const after = above === undefined ? '' : `dependsOn: ['${name(above)}'], `
      const script = `s${i + 1}.sh`
      if (/[#*]/.test(kind)) scripts.set(script, command)
      const [runs, reads] = scripts.has(script)
        ? [kind.includes('*') ? command : `sh ${script}`, `'lib/**', '${script}'`]
        : [command, "'lib/**'"]
      const task = step(name(i + 1), runs, reads, `${after}cache: ${kind.includes('+')}`)
      const names = [z, is('lists') ? all : `${rec}/**`, ...its.map((f) => `dist/${f}`)].map(
        (f) => `'${f}'`,
      )
      const named = kind.includes('=') ? task.replace("'dist/**'", names.join(', ')) : task
      return kind.includes('~') ? named.replace(', clean: false', '') : named
    })
    .filter((task) => task !== '')
    .join(', ')
}

/** Builds after each word of `acts`: a move (who makes each page, 0 for none), the same `unlocked` (saved in scripts alone), an edit of a page, `rm`, `wait` (a build at once lays a hit again), `set` (the steps are those after the next ` / ` from here on, the first ones after the last). Each page is as its source, and with ` / ` each step's own page lies there too. */
export async function buildsAfterMoves(steps: string, acts: string): Promise<void> {
  const all = steps.split(' / ')
  const kinds = all[0]!
  let [now, whose, sets] = [kinds, '', 0]
  const made = acts
    .split(' ')[0]!
    .split('')
    .map((who) => who !== '0')
  const taken = [
    kinds.includes('>>') ? 'a' : '',
    kinds.includes('>') ? 'b' : '',
    kinds.includes('@') ? 'c' : '',
  ]
  const pages = ['a', 'b', 'c', 'd'].filter((_f, n) => made[n])
  const text = Object.fromEntries(pages.map((p) => [p, p]))
  const scripts = new Map<string, string>()
  for (const [n, words] of acts.split(' ').entries()) {
    for (const act of words.split('+')) {
      if (act === 'far') await runsOnWorker()
      else if (act === 'one') await build('s1')
      else if (act === 'here') await writeFile(path.join(root, '.vx/here'), '')
      else if (act === 'wait') await Bun.sleep(150)
      else if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
      else if (act.startsWith('unlocked')) filled(now, act.slice(8), scripts)
      else if (act.length === 1 && act !== '-') await lib(act, (text[act] = `${act}${n}`))
      else if (n === 0) {
        await start(filled(now, (whose = act), scripts))
        for (const f of ['a', 'b', 'c', 'd']) await lib(f, f)
      } else if (act === 'set')
        await change(filled((now = all[++sets % all.length]!), whose, scripts))
      else if (act !== '-' && act !== 'saved') await change(filled(now, (whose = act), scripts))
    }
    for (const [name, its] of scripts) await writeFile(path.join(app, name), its)
    const last = now.replace(/^\d+:/, '').split(' ')
    const said = await build(`s${last.length}${last.at(-1)!.includes('&') ? 'new' : ''}`)
    if (words.endsWith('saved')) expect(said).not.toContain('not saved')
    expect(
      pages.map((f) => holds(taken.includes(f) ? `took${f}` : f)?.split('\n')[0]),
      `${n} ${words}`,
    ).toEqual(pages.map((f) => text[f]!))
    if (all.length > 1)
      for (const [i, kind] of now.replace(/^\d+:/, '').split(' ').entries())
        if (kind !== '-') expect(holds(`z${i}`), `${n} ${words}: z${i}`).toBeDefined()
  }
}
