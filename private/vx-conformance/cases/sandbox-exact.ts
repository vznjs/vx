// An isolated task gives what the same command gives outside: the files, the
// links and the ports it was granted are as they are, however many there are.
import { defineCase, type TaskSpec } from '../src/spec.ts'
import { one, out } from './shapes.ts'

const iso = (command: string, sandbox: TaskSpec['sandbox'] = {}): TaskSpec => ({
  command,
  inputs: ['src/**'],
  outputs: ['dist/**'],
  sandbox,
})

/** `lib` builds `dist` without its `.map` files; `app` depends on it and reads it. */
const beside = (build: string, use: string) => ({
  projects: {
    lib: {
      tasks: {
        build: { command: build, inputs: ['src/**'], outputs: ['dist/**', '!dist/**/*.map'] },
      },
      files: { 'src/a.txt': 'a\n' },
    },
    app: {
      deps: ['lib'],
      tasks: { build: { ...iso(use), dependsOn: ['lib#build'] } },
      files: { 'src/a.txt': 'a\n' },
    },
  },
})

export default [
  defineCase({
    id: 'sandbox/root-generator-into-a-package-rebuilds-it',
    category: 'sandbox',
    needs: ['sandbox', 'dependency-inputs-off'],
    kind: 'correctness',
    title: 'A build that reads what an isolated root generator writes is not the old one',
    why: 'A generator at the root of the repository writes a source file of a package, and the build of that package reads it. After the schema changes, the generator writes a new file, and the build must be made from it. A build looked up before the generator ran is the old one, under a green run.',
    from: ['undeclared-writes'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            gen: {
              command: 'cat schema.txt > packages/app/src/gen/o.txt',
              inputs: ['schema.txt'],
              cache: false,
              sandbox: { write: ['packages/app/src/gen/'] },
            },
          },
          files: { 'schema.txt': 's1\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt src/gen/o.txt > dist/out.txt',
              dependsOn: ['root#gen'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
              dependencyInputs: false,
            },
          },
          files: { 'src/a.txt': 'a\n', 'src/gen/o.txt': 's1\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'a\ns1\n' } } },
      { write: { 'schema.txt': 's2\n' } },
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'a\ns2\n' } } },
    ],
  }),

  defineCase({
    id: 'sandbox/file-checks-beside-background-jobs-hold',
    category: 'sandbox',
    needs: ['sandbox'],
    kind: 'correctness',
    title: 'A script that runs jobs in the background still finds its files in isolation',
    why: 'A build script starts jobs in the background and meanwhile checks which files are there. If isolation breaks off a check when a job ends, the script takes a file for missing, leaves it out and passes. The wrong build is then saved and replayed for everyone.',
    from: ['observe-helper.unsafe'],
    workspace: one(
      iso(
        'mkdir -p dist && n=0; for r in $(seq 30); do for j in 1 2 3 4 5 6; do /bin/true & done; ' +
          'for i in $(seq 40); do [ -f src/a.txt ] || n=$((n+1)); done; wait; done; echo "missing $n" > dist/out.txt',
      ),
    ),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('a')]: 'missing 0\n' } } }],
  }),

  defineCase({
    id: 'sandbox/dependency-folder-link-beside-excluded-files-readable',
    category: 'sandbox',
    needs: ['sandbox'],
    kind: 'correctness',
    title: 'An isolated task sees a folder link in the output of a build that leaves files out',
    why: 'A build keeps its source maps out of its outputs and links one folder of them to another, as a release folder with a link to the latest version does. The task that packs that output must find the link. Without it the package is short of files, passes, and is saved.',
    from: ['sandbox-dependency-outputs.unsafe'],
    workspace: beside(
      'mkdir -p dist/v2 && echo two > dist/v2/x.js && echo map > dist/v2/x.js.map && ln -sfn v2 dist/latest',
      'mkdir -p dist && { ls ../lib/dist; cat ../lib/dist/latest/x.js; } > dist/out.txt',
    ),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('app')]: 'latest\nv2\ntwo\n' } } }],
  }),

  defineCase({
    id: 'sandbox/dependency-output-of-many-files-beside-excluded-ones-readable',
    category: 'sandbox',
    needs: ['sandbox'],
    kind: 'correctness',
    title: 'An isolated task reads a dependency’s 1,500 files beside as many it leaves out',
    why: 'A library builds one file and one source map a module, and declares only the files as outputs. The task that bundles it needs all of them. A tool whose isolation is short of room for so many files refuses a task that is declared right, and the only way out is to open the whole folder.',
    from: ['sandbox-request', 'sandbox-grants-hold.unsafe'],
    workspace: beside(
      'mkdir -p dist && for i in $(seq 1500); do echo $i > dist/m$i.js; : > dist/m$i.js.map; done',
      'mkdir -p dist && cat ../lib/dist/*.js | wc -l | tr -d " " > dist/out.txt',
    ),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('app')]: '1500\n' } } }],
  }),

  defineCase({
    id: 'sandbox/granted-port-without-a-server-is-closed',
    category: 'sandbox',
    needs: ['sandbox'],
    kind: 'correctness',
    title: 'A granted port of this machine is closed for an isolated task while no server listens',
    why: 'A test waits for its server by dialling the port until it answers, and a download falls back when the server is down. Both need a closed port to be closed. If isolation answers in the server’s place, the test starts too early, or an empty download is saved as a good one.',
    from: ['sandbox-grants-hold.unsafe', 'sandbox-loopback-reach.unsafe'],
    workspace: one(
      iso(
        `mkdir -p dist && if bash -c 'exec 3<>/dev/tcp/127.0.0.1/47123' 2>/dev/null; then echo open; else echo closed; fi > dist/out.txt`,
        { network: ['localhost:47123'] },
      ),
    ),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('a')]: 'closed\n' } } }],
  }),
]
