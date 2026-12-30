// Days in which pages move between three steps of one `dist`, the last one uncached and with a record.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'bun:test'
import { change, start } from './joined-steps.js'
import { app, holds, root } from './kept-shared-dist.js'
import { lib, step } from './recorded-steps.js'
import { vx } from './vx.js'
import { gitIn } from './workspace.js'

/**
 * Each word but an edit (`c=`), a plain build (`-`), `rm` or an order of the steps (`>132`) tells
 * which step makes a, b, c and d from there on; `+` does two at once. `!records`: the second is
 * uncached too. A word with `!` fails in `one` first, one with `.` runs `one` alone first.
 * `--force` builds all, `mid` names the second step so from there on.
 * `forget` deletes `.vx/cache`, the entries in the home folder stay; with `-saved` nothing is left unsaved.
 * `lists`: as `records`, but a file tells which pages, so the script stays as it is.
 * `asks`: as `finds`, but a file beside the config tells which pages, as a Makefile;
 * `v` changes another one there. `reads`: a variable of the shell tells, `defines`: one of the config.
 * `+records`: the third is cached; with a `~` behind it a step starts clean. `finds`: a tool that leaves a page that is up to date.
 */
export async function days(kinds: string, acts: string): Promise<void> {
  const pages = ['a', 'b', 'c', 'd'].slice(0, acts.indexOf(' '))
  const names = ['one', 'two', 'three']
  const tools = kinds.replace(/[!+~]/g, '').split(' ')
  if (tools.length < 3) tools.push('records')
  const told: Record<string, string> = {}
  const scripts = async (who: string): Promise<void> => {
    for (const [i, name] of names.entries()) {
      const its = pages.filter((_p, n) => who[n] === String(i + 1))
      const rec = `dist/.${name}`
      const make = (n: string): string =>
        tools[i] === 'copies'
          ? `cp lib/${n} dist/${n}`
          : tools[i] === 'finds'
            ? `cmp -s lib/${n} dist/${n} || cp lib/${n} dist/${n}`
            : `grep -qx "${n} $(cat lib/${n})" ${rec} 2>/dev/null || { cp lib/${n} dist/${n}
grep -v '^${n} ' ${rec} > .t 2>/dev/null; echo "${n} $(cat lib/${n})" >> .t; cat .t > ${rec}; rm .t; }`
      if (['asks', 'reads', 'defines'].includes(tools[i]!)) {
        told[`ITS_${name}`] = its.join(' ')
        if (tools[i] === 'asks') await writeFile(path.join(app, `its${name}`), its.join(' '))
        const all = tools[i] === 'asks' ? `$(cat its${name})` : `$ITS_${name}`
        await writeFile(
          path.join(app, `${name}.sh`),
          `mkdir -p dist\n[ -e dist/z${name} ] || echo 1 > dist/z${name}\nfor n in ${all}; do cmp -s lib/$n dist/$n || cp lib/$n dist/$n; done\n`,
        )
        continue
      }
      if (tools[i] === 'lists') {
        await lib(`its${name}`, its.join(' '))
        await writeFile(
          path.join(app, `${name}.sh`),
          `mkdir -p dist
[ -e dist/z${name} ] || echo 1 > dist/z${name}
for n in $(cat lib/its${name}); do
  grep -qx "$n $(cat lib/$n)" ${rec} 2>/dev/null && continue
  cp lib/$n dist/$n; { grep -v "^$n " ${rec} 2>/dev/null; echo "$n $(cat lib/$n)"; } > .t; cat .t > ${rec}; rm .t
done\n`,
        )
        continue
      }
      // What it no longer makes leaves the record.
      const own =
        tools[i] !== 'records'
          ? ''
          : `[ ! -e ${rec} ] || { grep '^[${its.join('') || '-'}] ' ${rec} > .t; cmp -s .t ${rec} || cat .t > ${rec}; rm .t; }`
      await writeFile(
        path.join(app, `${name}.sh`),
        `mkdir -p dist\necho ${name} > dist/z${name}\n${own}\n${its.map(make).join('\n')}\n[ ! -e stop${name} ]\n`,
      )
    }
  }
  await start('one: { exec: { command: "true" } }')
  for (const f of ['x', 'y']) await rm(path.join(app, 'lib', f), { force: true })
  const text: Record<string, string> = {}
  for (const f of pages) await lib(f, (text[f] = `${f}0`))
  let second = 'two'
  const called = (name: string): string => (name === 'two' ? second : name)
  let steps: readonly string[] = names
  const order = (now: readonly string[]): Promise<void> => {
    steps = now
    return change(
      [
        ...steps.map((name, i) =>
          step(
            called(name),
            `sh ${name}.sh`,
            `'lib/**', '${name}.sh'${kinds.includes('asks') ? ", 'its*'" : ''}`,
            `${i === 0 ? '' : `dependsOn: ['${called(steps[i - 1]!)}'], `}cache: ${name === 'one' || (name === 'two' ? !kinds.includes('!') : kinds.includes('+'))}`,
          )
            .replace(
              'inputs: {',
              `inputs: { ${kinds.includes('reads') ? `env: ['ITS_${name}'],` : ''}`,
            )
            .replace(
              kinds.split(' ')[names.indexOf(name)]?.endsWith('~') ? ', clean: false' : '',
              '',
            )
            .replace(
              'exec: {',
              `exec: { ${kinds.includes('defines') ? `env: { define: { ITS_${name}: '${told[`ITS_${name}`] ?? ''}' } },` : ''}`,
            ),
        ),
        `use: { exec: { command: 'mkdir -p out; cat ${pages.map((p) => `dist/${p}`).join(' ')} > out/all' }, inputs: { files: [] },
           outputs: { files: ['out/**'] }, cache: true, dependsOn: ['${called(steps.at(-1)!)}'] }`,
      ].join(', '),
    )
  }
  await order(names)
  if (kinds.includes('asks')) {
    await scripts('123'.padEnd(pages.length, '3'))
    await writeFile(path.join(app, 'its'), '')
    gitIn(root)('add', '-A')
  }
  const home = path.join(root, '.vx', 'tmp')
  const away = acts.includes('forget')
    ? { VX_CACHE_DIR: undefined, HOME: home, XDG_CACHE_HOME: home }
    : {}
  for (const [n, words] of acts.split(' ').entries()) {
    for (const act of words.replace(/[!.]$/, '').split('+')) {
      if (act === 'rm') await rm(path.join(app, 'dist'), { recursive: true })
      else if (act === 'forget') await rm(path.join(root, '.vx', 'cache'), { recursive: true })
      else if (act.endsWith('=')) await lib(act[0]!, (text[act[0]!] = `${act[0]}${n}`))
      else if (act.startsWith('>'))
        await order(['1', '2', '3'].map((_n, i) => names[Number(act[i + 1]) - 1]!))
      else if (act === 'v') await writeFile(path.join(app, 'its'), `${n}`)
      else if (act === 'mid') {
        second = act
        await order(steps)
      } else if (!act.startsWith('-')) {
        await scripts(act)
        if (kinds.includes('defines')) await order(steps)
      }
    }
    // Its first run after the change fails once it has written, or it runs by itself.
    if (words.endsWith('!')) {
      await writeFile(path.join(app, 'stopone'), '')
      expect((await vx(root, ['run', 'use', '--all'])).code).toBe(1)
      await rm(path.join(app, 'stopone'))
    }
    if (words.endsWith('.')) await vx(root, ['run', 'packages/app#one'])
    const flags = words.startsWith('--') ? [words] : []
    const r = await vx(root, ['run', 'use', '--all', ...flags], {
      env: { ...away, ...(kinds.includes('reads') && told) },
    })
    expect(r.code, r.text).toBe(0)
    if (words === '-saved') expect(r.text).not.toContain('not saved')
    expect(
      pages.map((p) => holds(p)),
      `${n} ${words}`,
    ).toEqual(pages.map((p) => text[p]!))
  }
}
