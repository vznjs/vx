// A member's script that runs another member's work gets a TODO naming
// that part: mapped verbatim it ran the sibling's task again outside the
// graph (pinia's online-playground `build`).
import { expect, it } from 'bun:test'
import { migrateScripts } from '../src/migrate-scripts.js'

const meta = (name: string, dir: string, scripts: Record<string, string>) => ({
  name,
  dir,
  packageJson: { name, scripts } as never,
  configPath: null,
})

it("names the part of a member's script that runs a sibling's work", () => {
  const scripts: Record<string, string> = {
    // pinia, cal.com/react, kit, headlessui, pnpm/pnpm, a `cd`.
    dashC: 'pnpm -C ../pinia run build && vite build',
    dir: 'pnpm --dir=../pinia build',
    workspace: 'yarn workspace pinia build && tsc',
    recursive: 'pnpm -r --filter="./test/**" test',
    npmWorkspace: 'npm run dev --workspace=play',
    // npm's short `-w` (probed, npm 10.9: run from a member, it runs pinia's build).
    npmDashW: 'npm run build -w pinia && tsc',
    filter: 'pn --filter=pinia compile && pn .test',
    cd: 'cd ../pinia && tsdown',
    // A nested member is another member too (kit's test apps).
    nested: 'cd test/app && vite build',
    // CONTROLS: a fixture inside the member, the root, the member itself,
    // a directory vx cannot read, and a plain script.
    fixture: 'pnpm install -C test/fixture --force',
    root: "yarn --cwd='../..' jest packages/app",
    self: 'pnpm -C . build',
    // pnpm's `-w` is the workspace root, not a member.
    pnpmRoot: 'pnpm -w run lint',
    unread: 'cd $DIR && make',
    plain: 'vite build',
  }
  const plan = migrateScripts([
    meta('pinia', '/w/packages/pinia', { build: 'tsdown' }),
    meta('app', '/w/packages/app', scripts),
    meta('test-app', '/w/packages/app/test/app', { build: 'vite build' }),
  ])
  const app = plan.projects.find((p) => p.name === 'app')!
  const named = Object.fromEntries(
    app.tasks.map((t) => [
      t.name,
      t.todos.map((s) => /^`([^`]*)` runs another member/.exec(s)?.[1]),
    ]),
  )
  expect(named).toEqual({
    dashC: ['pnpm -C ../pinia run build'],
    dir: ['pnpm --dir=../pinia build'],
    workspace: ['yarn workspace pinia build'],
    recursive: ['pnpm -r --filter="./test/**" test'],
    npmWorkspace: ['npm run dev --workspace=play'],
    npmDashW: ['npm run build -w pinia'],
    filter: ['pn --filter=pinia compile'],
    cd: ['cd ../pinia'],
    nested: ['cd test/app'],
    fixture: [],
    root: [],
    self: [],
    pnpmRoot: [],
    unread: [],
    plain: [],
  })
  expect(app.tasks.find((t) => t.name === 'dashC')!.todos[0]).toBe(
    "`pnpm -C ../pinia run build` runs another member's work outside the graph, again beside that member's own task: name that task under dependsOn (`<member>#<task>`) and drop it from the command",
  )
  // The command stays as written.
  expect(app.tasks.find((t) => t.name === 'dashC')!.task).toEqual({
    exec: { command: 'pnpm -C ../pinia run build && vite build' },
  })
})

it("reads a script after a `cd` out of the package as not this package's own", () => {
  const plan = migrateScripts([
    meta('b', '/w/packages/b', { build: 'tsc' }),
    meta('a', '/w/packages/a', {
      build: 'tsc',
      lint: 'eslint .',
      // b's build, after the cd: not a's own build again.
      sibling: 'cd ../b && npm run build',
      // A cd vx cannot read: claimed for no one.
      unread: 'cd $DIR && npm run lint',
      // CONTROLS: a cd inside the package, and a run before the cd.
      inside: 'cd src && npm run lint',
      before: 'npm run lint && cd ../b && npm run build',
    }),
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const own = Object.fromEntries(
    a.tasks.map((t) => [
      t.name,
      t.todos
        .filter((s) => s.includes("this package's own"))
        .map((s) => /^(`[^`]*`(?:, `[^`]*`)*)/.exec(s)?.[1]),
    ]),
  )
  expect(own['sibling']).toEqual([])
  expect(own['unread']).toEqual([])
  expect(own['inside']).toEqual(['`npm run lint`'])
  expect(own['before']).toEqual(['`npm run lint`'])
})
