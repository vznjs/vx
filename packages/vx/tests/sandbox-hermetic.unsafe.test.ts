// `sandbox.hermetic`: the read wall moves from the workspace root to `/`.
// Without it a sandboxed task reads any path outside the workspace (the
// system toolchain, `~/.cache`) and folds none of it into its key (item
// 966), so a build can depend on the machine and nobody knows. A hermetic
// task reads outside the workspace only what `allow.read` names, plus the
// shell it runs in.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { realpathSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox hermetic test')

describe.skipIf(!available)(
  'a hermetic sandbox reads outside the workspace only what it names',
  () => {
    let fixture: Fixture
    let outside = ''

    beforeEach(async () => {
      fixture = await makeWorkspace()
      outside = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-hermetic-out-')))
      await writeFile(path.join(outside, 'tool.txt'), 'HOSTTOOL\n')
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    })

    const peek = async (sandbox: string): Promise<string[]> => {
      const file = path.join(outside, 'tool.txt')
      await addProject(fixture.root, 'app', {
        files: { 'src/x.txt': 'OWN\n' },
        config: `
        export default {
          tasks: {
            peek: {
              exec: {
                command: ${JSON.stringify(
                  // Builtins only: a hermetic task reads no binary it did not name.
                  `read l < src/x.txt; echo "$l"; read t 2>/dev/null < ${file} && echo "$t" || echo NOTOOL; { [ -e /etc/passwd ] || [ -e /usr/bin/xargs ]; } && echo USR || echo NOUSR`,
                )},
                sandbox: ${sandbox},
              },
            },
          },
        }
      `,
      })
      const r = await run({ cwd: fixture.root, tasks: ['peek'], log: collectingLogger(fixture) })
      if (!r.ok) throw new Error(`run failed:\n${fixture.log.join('\n')}`)
      // The runtime's own socket sat under the host temp directory the deny hid.
      expect(fixture.log.join('\n')).not.toContain('observe_init_error')
      return fixture.log
        .flatMap((l) => l.split('\n'))
        .map((l) => l.trim())
        .filter((l) => /^(OWN|HOSTTOOL|NOTOOL|USR|NOUSR)$/.test(l))
    }

    it(
      'CONTROL: without it, a path outside the workspace is readable',
      async () => {
        expect(await peek(`{ allow: { read: ['.'] } }`)).toEqual(['OWN', 'HOSTTOOL', 'USR'])
      },
      TIMEOUT,
    )

    it(
      'with it, nothing outside the workspace is, and the task still runs',
      async () => {
        expect(await peek(`{ hermetic: true, allow: { read: ['.'] } }`)).toEqual([
          'OWN',
          'NOTOOL',
          'NOUSR',
        ])
      },
      TIMEOUT,
    )

    it(
      'with it, a path allow.read names is readable',
      async () => {
        expect(await peek(`{ hermetic: true, allow: { read: ['.', '${outside}'] } }`)).toEqual([
          'OWN',
          'HOSTTOOL',
          'NOUSR',
        ])
      },
      TIMEOUT,
    )

    it(
      'with it, a command of many quoted words runs, and its status is the task’s',
      async () => {
        const words = Array.from({ length: 400 }, (_, i) => `'w${i}'`).join(' ')
        await addProject(fixture.root, 'app', {
          config: `export default { tasks: { peek: { exec: {
            command: ${JSON.stringify(`set -- ${words}; echo "OWN $#"; exit 3`)},
            sandbox: { hermetic: true, allow: { read: ['.'] } } } } } }`,
        })
        const r = await run({ cwd: fixture.root, tasks: ['peek'], log: collectingLogger(fixture) })
        expect(r.outcomes[0]).toMatchObject({ exitCode: 3 })
        expect(fixture.log.join('\n')).toContain('OWN 400')
      },
      TIMEOUT,
    )

    // A host tool is a link more often than not (`/usr/bin/python3 ->
    // python3.12`, a version manager's `node`). The runtime binds a grant at
    // the path it resolves to, so the link the task runs was not there: the
    // shell said "not found" and vx blamed the file's missing #! line.
    // `/bin/sh` is a link vx binds for itself already (to dash on Debian).
    it.skipIf(process.platform !== 'linux')(
      'with it, a grant spelled through links outside the workspace is there as granted',
      async () => {
        await writeFile(path.join(outside, 'real.txt'), 'LINKED\n')
        await mkdir(path.join(outside, 'v1'))
        await writeFile(path.join(outside, 'v1', 'f.txt'), 'DIRLINK\n')
        symlinkSync('real.txt', path.join(outside, 'tool'))
        symlinkSync('v1', path.join(outside, 'cur'))
        await addProject(fixture.root, 'app', {
          files: {},
          config: `
          export default {
            tasks: {
              peek: {
                exec: {
                  command: ${JSON.stringify(`read a < ${outside}/tool; echo "$a"; read b < ${outside}/cur/f.txt; echo "$b"`)},
                  sandbox: { hermetic: true, allow: { read: ['${outside}/tool', '${outside}/cur/', '/bin/sh'] } },
                },
              },
            },
          }
        `,
        })
        const r = await run({ cwd: fixture.root, tasks: ['peek'], log: collectingLogger(fixture) })
        const said = fixture.log.join('\n')
        expect([r.ok, said.includes('LINKED'), said.includes('DIRLINK')]).toEqual([
          true,
          true,
          true,
        ])
      },
      TIMEOUT,
    )

    // A project's `.venv/bin/python3 -> /usr/local/bin/python3 ->
    // python3.13`: the grant of the venv's link bound the last target, and
    // the hop outside the workspace between was not there, so the venv's
    // python was "not found".
    it.skipIf(process.platform !== 'linux')(
      'with it, a granted link inside the project reaches through a link outside',
      async () => {
        await writeFile(path.join(outside, 'real.txt'), 'THROUGH\n')
        symlinkSync('real.txt', path.join(outside, 'tool'))
        const app = await addProject(fixture.root, 'app', {
          files: {},
          config: `
          export default {
            tasks: {
              peek: {
                exec: {
                  command: 'read a < venv/tool; echo "$a"',
                  sandbox: { hermetic: true, allow: { read: ['venv/tool', '/bin/sh'] } },
                },
              },
            },
          }
        `,
        })
        await mkdir(path.join(app, 'venv'))
        symlinkSync(path.join(outside, 'tool'), path.join(app, 'venv', 'tool'))
        const r = await run({ cwd: fixture.root, tasks: ['peek'], log: collectingLogger(fixture) })
        expect([r.ok, fixture.log.join('\n').includes('THROUGH')]).toEqual([true, true])
      },
      TIMEOUT,
    )

    it(
      'with it, a host program no grant reads is named as hidden, not as one to install',
      async () => {
        await addProject(fixture.root, 'app', {
          files: {},
          config: `export default { tasks: { mk: { exec: { command: 'mkdir -p dist', sandbox: { hermetic: true, allow: { read: ['.'], write: ['dist/'] } } } } } }`,
        })
        const r = await run({ cwd: fixture.root, tasks: ['mk'], log: collectingLogger(fixture) })
        expect([r.ok, fixture.log.join('\n')]).toEqual([
          false,
          expect.stringContaining(
            `mkdir is ${Bun.which('mkdir')} on the host, but no sandbox grant reads it`,
          ),
        ])
      },
      TIMEOUT,
    )

    // Linux only: there the proxy is a socket bridged into the task's own
    // network namespace, and the probe reads /proc. macOS hands the task the
    // host's loopback proxy, which no read wall touches.
    it.skipIf(process.platform !== 'linux')(
      "with it and a domain, the task still reaches the runtime's proxy",
      async () => {
        // The proxy's socket and the wait for its bridge (grep, sleep) are
        // the runtime's, outside the workspace.
        await addProject(fixture.root, 'app', {
          files: {},
          config: `
            export default {
              tasks: {
                net: {
                  exec: {
                    command: "grep -qsE ':0C38 [0-9A-F]+:0000 0A' /proc/net/tcp /proc/net/tcp6 && echo PROXY || echo NOPROXY",
                    sandbox: { hermetic: true, allow: { read: ['.'], network: ['example.com'] } },
                  },
                },
              },
            }
          `,
        })
        const r = await run({ cwd: fixture.root, tasks: ['net'], log: collectingLogger(fixture) })
        if (!r.ok) throw new Error(`run failed:\n${fixture.log.join('\n')}`)
        const out = fixture.log.join('\n')
        expect(out).toContain('PROXY')
        expect(out).not.toContain('NOPROXY')
        expect(out).not.toContain('not found')
      },
      TIMEOUT,
    )
  },
)
