// A member's script that chains its own scripts (`check: pnpm run build &&
// pnpm run lint`) was mapped verbatim with no word: `vx run check` ran
// `build` as its dependency and again inside the command, and `lint`
// outside the graph (M-41). Its parts that run a task of this package are
// named; the chain's order may matter, so it is not turned into a group.
import { expect, it } from 'bun:test'
import { migrateScripts } from '../src/migrate-scripts.js'

it("names the parts of a script that run this package's own tasks", () => {
  const scripts: Record<string, string> = {
    build: 'tsc',
    lint: 'eslint .',
    check: 'pnpm run build && pnpm run lint',
    ci: 'npm run lint; vitest',
    release: 'bun run build || exit 1',
    // CONTROLS: a lone delegation is a group, a script no task names, a
    // bare manager command (`bun test` is Bun's runner), and a plain one.
    verify: 'pnpm run lint',
    setup: 'npm run prepare && tsc',
    unit: 'bun test && pnpm run lint',
    plain: 'vite build',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const own = Object.fromEntries(
    a.tasks.map((t) => [t.name, t.todos.filter((s) => s.includes("this package's own task"))]),
  )
  expect(own).toEqual({
    build: [],
    lint: [],
    check: [
      "`pnpm run build`, `pnpm run lint` run this package's own tasks again inside the command, beside those tasks: name them under dependsOn and drop them from the command",
    ],
    ci: [
      "`npm run lint` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
    ],
    release: [
      "`bun run build` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
    ],
    verify: [],
    setup: [],
    unit: [
      "`pnpm run lint` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
    ],
    plain: [],
  })
  // The lone delegation stays a group over its target.
  expect(a.tasks.find((t) => t.name === 'verify')!.task).toEqual({ dependsOn: ['lint'] })
})

it('names a run-s / run-p / npm-run-all part by every task it runs (M-48)', () => {
  const scripts: Record<string, string> = {
    'build:js': 'tsc',
    'build:css': 'postcss x',
    lint: 'eslint .',
    build: 'run-p build:*',
    ci: 'npm-run-all -s lint "build:js"',
    one: 'run-s lint && vitest',
    // CONTROLS: a persistent runner (its own TODO says what to do), a
    // runner over no script of this package, and a plain command.
    'watch:js': 'tsc -w',
    dev: 'run-p watch:*',
    other: 'run-p missing',
    plain: 'vite build',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const own = Object.fromEntries(
    a.tasks
      .map((t) => [t.name, t.todos.filter((s) => s.includes("this package's own task"))] as const)
      .filter(([, todos]) => todos.length > 0),
  )
  expect(own).toEqual({
    build: [
      "`run-p build:*` runs this package's own tasks again inside the command, beside those tasks: name them under dependsOn and drop it from the command",
    ],
    ci: [
      '`npm-run-all -s lint "build:js"` runs this package\'s own tasks again inside the command, beside those tasks: name them under dependsOn and drop it from the command',
    ],
    one: [
      "`run-s lint` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
    ],
  })
  // The controls are tasks, so their silence is the rule's, not a gap.
  for (const n of ['dev', 'other', 'plain']) expect(a.tasks.some((t) => t.name === n)).toBe(true)
})

// `prebuild: npm run clean` rides inside build's command, and ran clean
// again there with no word: only the script's own text was read.
it('names a folded hook that runs an own task', () => {
  const scripts: Record<string, string> = {
    clean: 'rm -rf dist',
    prebuild: 'npm run clean',
    build: 'tsc',
    // CONTROL: a hook that runs no task of this package.
    pretest: 'echo hi',
    test: 'vitest',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const own = (n: string) =>
    a.tasks.find((t) => t.name === n)!.todos.filter((s) => s.includes("this package's own task"))
  expect(own('build')).toEqual([
    "`npm run clean` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
  ])
  expect(own('test')).toEqual([])
})

// Node's own runner, `node --run gen`, runs a script by name as a package
// manager does: `build: node --run gen && tsc` ran `gen` twice with no
// word, and `verify: node --run lint` ran it as a subprocess, not a group.
it('reads `node --run x` as running script x', () => {
  const scripts: Record<string, string> = {
    gen: 'echo gen',
    lint: 'eslint .',
    build: 'node --run gen && tsc',
    verify: 'node --run lint',
    // CONTROL: a script node --run names that is no script.
    other: 'node --run nope && tsc',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const own = (n: string) =>
    a.tasks.find((t) => t.name === n)!.todos.filter((s) => s.includes("this package's own task"))
  expect(own('build')).toEqual([
    "`node --run gen` runs this package's own task again inside the command, beside that task: name it under dependsOn and drop it from the command",
  ])
  expect(own('other')).toEqual([])
  expect(a.tasks.find((t) => t.name === 'verify')!.task).toEqual({ dependsOn: ['lint'] })
})

// start-server-and-test runs its server and test arguments as this package's
// scripts (`npm run preview`, `npm run test:e2e`): `e2e:ci` started both
// again inside its command with no word, and it ends with the tests.
it('reads start-server-and-test as running its scripts, and as ending with the tests', () => {
  const scripts: Record<string, string> = {
    preview: 'vite preview',
    'test:e2e': 'playwright test',
    'e2e:ci': 'start-server-and-test preview http://localhost:4173 test:e2e',
    'e2e:short': 'start-test preview 4173 "playwright test --project chromium"',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const a = plan.projects.find((p) => p.name === 'a')!
  const task = (n: string) => a.tasks.find((t) => t.name === n)!
  const own = (n: string) => task(n).todos.filter((s) => s.includes("this package's own task"))
  expect(own('e2e:ci')).toEqual([
    "`start-server-and-test preview http://localhost:4173 test:e2e` runs this package's own tasks again inside the command, beside those tasks: name them under dependsOn and drop it from the command",
  ])
  expect(own('e2e:short')).toEqual([
    '`start-test preview 4173 "playwright test --project chromium"` runs this package\'s own task again inside the command, beside that task: name it under dependsOn and drop it from the command',
  ])
  // It ends when the tests end: no server task.
  expect(
    (task('e2e:ci').task as { exec: { persistent?: unknown } }).exec.persistent,
  ).toBeUndefined()
  expect((task('preview').task as { exec: { persistent?: unknown } }).exec.persistent).toEqual({})
})

it('names a part whose only flags are quiet ones or the script arguments', () => {
  const scripts: Record<string, string> = {
    build: 'tsc',
    lint: 'eslint .',
    check: 'npm run lint --silent && npm run build -- --pretty',
    // CONTROL: `-w` runs another member's lint, not this package's.
    other: 'npm run lint -w b && vite build',
  }
  const plan = migrateScripts([
    {
      name: 'a',
      dir: '/w/packages/a',
      packageJson: { name: 'a', scripts } as never,
      configPath: null,
    },
  ])
  const own = (n: string) =>
    plan.projects[0]!.tasks.find((t) => t.name === n)!.todos.filter((s) =>
      s.includes("this package's own task"),
    )
  expect(own('check')).toEqual([
    "`npm run lint --silent`, `npm run build -- --pretty` run this package's own tasks again inside the command, beside those tasks: name them under dependsOn and drop them from the command",
  ])
  expect(own('other')).toEqual([])
})
