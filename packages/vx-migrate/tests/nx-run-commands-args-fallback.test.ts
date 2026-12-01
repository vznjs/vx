// Nx 24.1 reads `??` fallbacks in a run-commands `{args.name}` token
// (`{args.port ?? env.PORT ?? 8080}`): the first set, non-empty value of
// another argument, a variable of the command's env, or a last literal.
// Split at the first `}`, the token read as the argument
// `port ?? env.PORT ?? 8080` and the line ran `--port=` with nothing.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { mapRunCommands } from '../src/nx-command.js'
import { mapNxWorkspace, parseNxGraph } from '../src/nx/nx-map.js'

const CTX = { projectRel: '.', projectName: 'a' }
const map = (options: Record<string, unknown>) => {
  const todos: string[] = []
  return { out: mapRunCommands(options, CTX, todos), todos }
}
const run = (command: string, args = '', env: Record<string, string> = {}) =>
  Bun.spawnSync(['sh', '-c', `${command} ${args}`], {
    env: { PATH: process.env['PATH']!, ...env },
  }).stdout.toString()

describe('{args.name} with ?? fallbacks', () => {
  it('takes the forwarded argument, else the env variable, else the literal', () => {
    const { out, todos } = map({ command: 'echo --port={args.port ?? env.PORT ?? 8080}' })
    expect(todos).toEqual([])
    expect(out?.envReads).toEqual(['PORT'])
    expect([
      run(out!.command),
      run(out!.command, '', { PORT: '3000' }),
      run(out!.command, '--port=1', { PORT: '3000' }),
      run(out!.command, '--port=', { PORT: '3000' }),
    ]).toEqual(['--port=8080\n', '--port=3000\n', '--port=1\n', '--port=3000\n'])
  })

  it('reads another argument, an option value, and tokens inside the literal', () => {
    const { out } = map({
      command: 'echo {args.a ?? args.b ?? {projectRoot}x-{args.c}}',
      c: 'opt',
    })
    expect(out?.envReads).toBeUndefined()
    expect([run(out!.command, '--a=1'), run(out!.command, '--b=2'), run(out!.command)]).toEqual([
      '1\n',
      '2\n',
      // `{projectRoot}` is the root's own, `.`.
      '.x-opt\n',
    ])
  })

  it('refuses a fallback after a literal, as Nx does', () => {
    expect(map({ command: 'echo {args.a ?? 1 ?? env.B}' })).toEqual({
      out: null,
      todos: [
        'nx:run-commands: Nx refuses "{args.a ?? 1 ?? env.B}": a fallback after the literal "1" can never be used',
      ],
    })
  })

  it('keys the variable a fallback reads, but not one the target sets', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-nx-args-fallback-'))
    try {
      await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}')
      const rc = (options: Record<string, unknown>) => ({ executor: 'nx:run-commands', options })
      const graph = {
        nodes: {
          a: {
            name: 'a',
            data: {
              root: 'libs/a',
              targets: {
                serve: rc({ command: 'serve --port={args.port ?? env.PORT ?? 8080}' }),
                set: rc({ command: 'serve {args.p ?? env.HOST}', env: { HOST: 'h' } }),
              },
            },
          },
        },
        dependencies: {},
      }
      const mapped = await mapNxWorkspace(
        root,
        [
          {
            name: 'a',
            dir: path.join(root, 'libs/a'),
            packageJson: { name: 'a' },
            configPath: null,
          },
        ],
        parseNxGraph(JSON.stringify(graph), 'g'),
        { cacheable: new Set(), migration: true },
      )
      const env = (t: string) =>
        (mapped.projects[0]!.tasks.find((x) => x.name === t)!.task as { inputs: { env?: unknown } })
          .inputs.env
      expect([env('serve'), env('set')]).toEqual([['PORT'], undefined])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
