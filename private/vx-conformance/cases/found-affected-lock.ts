import { defineCase, type ProjectSpec, type WorkspaceSpec } from '../src/spec.ts'

const leaf = (files: Record<string, string> = { 'src/a.txt': 'a\n' }): ProjectSpec => ({
  tasks: { build: { command: 'true', inputs: ['src/**'], outputs: [] } },
  files,
})

/** app builds on lib's group, which waits for `edges` of core. */
function group(edges: string[], extra: boolean, linked: boolean): WorkspaceSpec {
  const task = { command: 'true', inputs: ['src/**'], outputs: [] }
  return {
    projects: {
      core: { tasks: { build: task, types: task }, files: { 'src/a.txt': 'core\n' } },
      lib: {
        deps: linked ? ['core'] : [],
        tasks: { build: { dependsOn: edges }, ...(extra ? { docs: task } : {}) },
        files: { 'src/a.txt': 'lib\n' },
      },
      app: {
        deps: linked ? ['lib'] : [],
        tasks: { build: { ...task, dependsOn: ['lib#build'] } },
        files: { 'src/a.txt': 'app\n' },
      },
    },
  }
}

/** app → mid → lib; app's check waits for every codegen below it. */
function codegen(lib: boolean): WorkspaceSpec {
  const task = { command: 'true', inputs: ['src/**'], outputs: [] }
  const files = { 'src/a.txt': 'a\n' }
  return {
    projects: {
      lib: { tasks: { build: task, ...(lib ? { codegen: task } : {}) }, files },
      mid: { deps: ['lib'], tasks: { build: task }, files },
      app: { deps: ['mid'], tasks: { check: { ...task, dependsOn: ['^codegen'] } }, files },
      other: { tasks: { codegen: task }, files },
    },
  }
}

/** The repository starts one folder above the workspace. */
const REPO_ABOVE = [
  'mv .git ../.git',
  'mkdir -p ../packages/app/src',
  'cp packages/app/src/a.txt ../packages/app/src/a.txt',
  'cd ..',
  'git add packages repo',
  'git -c user.name=c -c user.email=c@c commit -qm "the workspace is a subfolder"',
].join(' && ')

/** `outside`: the workspace gets a folder of its own to stand in, the repository's root. */
const below = (): WorkspaceSpec => ({
  projects: { app: leaf(), docs: leaf() },
  outside: { 'backend.txt': 'backend\n' },
})

export default [
  defineCase({
    id: 'affected/group-gains-an-edge-as-its-project-loses-a-task',
    category: 'affected',
    kind: 'correctness',
    title:
      'A group that gains a dependency still selects its dependants when its project lost a task',
    why: 'A task built on a group is built on everything the group waits for. When the group gains a dependency, that task’s result can change, so an affected run must select it. Removing an unrelated task from the same project in the same commit changes nothing about that.',
    from: ['affected-config-tasks'],
    needs: ['affected'],
    workspace: group(['core#build'], true, false),
    steps: [
      { configure: () => group(['core#build', 'core#types'], false, false) },
      { commit: 'the group waits for types, docs is gone' },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/linked-group-gains-an-edge-as-its-project-loses-a-task',
    category: 'affected',
    kind: 'correctness',
    title: 'The same with the packages linked: a changed group selects its dependants',
    why: 'Here the packages also depend on each other in their manifests, as most workspaces do. The group’s new dependency reaches every task built on it. An affected run that skips them passes a change nobody built.',
    from: ['affected-config-tasks'],
    needs: ['affected'],
    workspace: group(['core#build'], true, true),
    steps: [
      { configure: () => group(['core#build', 'core#types'], false, true) },
      { commit: 'the group waits for types, docs is gone' },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/upstream-task-deleted-selects-dependant',
    category: 'affected',
    kind: 'correctness',
    title: 'Deleting a dependency’s task selects the task that waited for it',
    why: 'A check that waited for code generation in its dependencies no longer gets it once that task is deleted. Its result can change or break, so an affected run must select it. Otherwise the pull request that removes the generator is green.',
    from: ['affected-pass-through'],
    needs: ['affected'],
    workspace: codegen(true),
    steps: [
      { configure: () => codegen(false) },
      { commit: 'lib has no codegen' },
      { affected: 'check', base: 'HEAD~1', expect: { exit: 0, ran: ['app#check'] } },
    ],
  }),
  defineCase({
    id: 'cache/unordered-read-of-ignored-output-saves-nothing-stale',
    category: 'cache',
    kind: 'correctness',
    title:
      'A task keyed on another task’s ignored output, with no order between them, is refused or right',
    why: 'The report names the build’s output as an input but never says it runs after the build. Run together, it can read a missing file and save that. A tool should refuse the setup or order the two, because a saved wrong report comes back on every later run.',
    from: ['input-overlap'],
    needs: ['multi-task'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'sleep 1; mkdir -p dist && cat src/a.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            report: {
              command:
                'mkdir -p rep; cat dist/o.txt > rep/r.txt 2>/dev/null || echo none > rep/r.txt',
              inputs: ['**/*', '!rep/**'],
              rootInputs: ['packages/a/dist/**'],
              outputs: ['rep/**'],
            },
          },
          files: { 'src/a.txt': 'one\n', '.gitignore': 'dist/\nrep/\n' },
        },
      },
    },
    steps: [
      {
        run: 'build',
        also: ['report'],
        expect: { exit: 0, orRefused: true, files: { 'packages/a/rep/r.txt': 'one\n' } },
      },
    ],
  }),
  defineCase({
    id: 'affected/edit-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'correctness',
    title: 'An uncommitted edit counts though the repository root holds a file of the same path',
    why: 'Many repositories keep the workspace in a subfolder, next to a backend. An edited file there must be judged by its own bytes, never by those of a file with the same relative path at the repository root. Mixing them up skips the task the edit changed.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: REPO_ABOVE },
      { write: { 'packages/app/src/a.txt': 'edited\n' } },
      {
        affected: 'build',
        base: 'HEAD',
        expect: { exit: 0, ran: ['app#build'], notRan: ['docs#build'] },
      },
    ],
  }),
  defineCase({
    id: 'affected/same-bytes-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'efficiency',
    title: 'A file rewritten with the same bytes selects nothing in a subfolder workspace',
    why: 'A formatter or generator often writes a file back unchanged. Only its time moved, so no task’s result can differ. Selecting it runs work nobody asked for.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: REPO_ABOVE },
      { sh: 'rm ../packages/app/src/a.txt; touch -d "2001-01-01" packages/app/src/a.txt' },
      {
        affected: 'build',
        base: 'HEAD',
        expect: { exit: 0, notRan: ['app#build', 'docs#build'] },
      },
    ],
  }),
  defineCase({
    id: 'affected/assume-unchanged-file-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'correctness',
    title: 'A file marked assume-unchanged does not stop an affected run in a subfolder workspace',
    why: 'Developers mark a local settings file this way so git leaves it alone. The affected run must still pick what the other edits reach. An error about a file nobody touched blocks all work.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: `${REPO_ABOVE} && git update-index --assume-unchanged repo/packages/docs/src/a.txt` },
      { write: { 'packages/app/src/a.txt': 'edited\n' } },
      { affected: 'build', base: 'HEAD', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
]
