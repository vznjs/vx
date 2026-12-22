// A FAKE `nx` for the suites that must not install the real one: the
// `nx/src` modules `nx-exec` and `nx-env` require, recording what the bin hands
// `runExecutor` into `<root>/record.json` and yielding the results the
// injected options ask for; and a `node_modules/.bin/nx` whose only verb
// is `graph --file=<path>` (it copies `<root>/graph.json` there and into
// Nx's own cache path, the side effect the real one has, and counts the
// call in `<root>/nx-calls`). Real Nx is `nx-exec-live.test.ts`.
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

const NX_EXEC_BIN = path.resolve(import.meta.dir, '..', '..', 'src', 'nx-exec.cjs')
const NX_ENV_BIN = path.resolve(import.meta.dir, '..', '..', 'src', 'nx-env.cjs')

export async function fakeNx(root: string): Promise<void> {
  const nx = path.join(root, 'node_modules', 'nx')
  const src = path.join(nx, 'src')
  await mkdir(path.join(src, 'project-graph'), { recursive: true })
  await mkdir(path.join(src, 'config'), { recursive: true })
  await mkdir(path.join(src, 'command-line', 'run'), { recursive: true })
  await mkdir(path.join(src, 'utils'), { recursive: true })
  await mkdir(path.join(src, 'tasks-runner'), { recursive: true })
  // Nx's is dotenv + dotenv-expand; the fake knows `NAME=value` lines, the
  // first file to define a name winning and the environment over all.
  await writeFile(
    path.join(src, 'tasks-runner', 'task-env.js'),
    `const fs = require('node:fs')
function parse(text) {
  const out = {}
  for (const line of text.split('\\n')) {
    const m = /^\\s*([\\w.-]+)\\s*=\\s*(.*)$/.exec(line)
    if (m && !(m[1] in out)) out[m[1]] = m[2].trim()
  }
  return out
}
exports.loadAndExpandDotEnvFile = (file, env) => {
  const all = {}
  let error
  for (const f of Array.isArray(file) ? file : [file]) {
    try {
      const p = parse(fs.readFileSync(f, 'utf8'))
      for (const k in p) if (!(k in all)) all[k] = p[k]
    } catch (e) {
      error = e
    }
  }
  // Nx's expansion fills a name that is set but empty.
  for (const k in all) if (!env[k]) env[k] = all[k]
  return error ? { parsed: all, error } : { parsed: all }
}
exports.unloadDotEnvFile = (file, env) => {
  const p = {}
  exports.loadAndExpandDotEnvFile(file, p)
  for (const k in p) if (env[k] === p[k]) delete env[k]
}
`,
  )
  await writeFile(
    path.join(nx, 'package.json'),
    JSON.stringify({ name: 'nx', version: '0.0.0-fake', main: 'index.js' }),
  )
  await writeFile(path.join(nx, 'index.js'), 'module.exports = {}\n')
  await writeFile(
    path.join(src, 'utils', 'workspace-root.js'),
    `const path = require('node:path')
exports.workspaceRoot = path.resolve(__dirname, '..', '..', '..', '..')
`,
  )
  // Nx's own is yargs-parser; the fake knows `--k=v` with numbers, enough
  // to show what the bin handed it.
  await writeFile(
    path.join(src, 'utils', 'command-line-utils.js'),
    `exports.createOverrides = (unparsed = []) => {
  const o = {}
  for (const t of unparsed) {
    const m = /^--([^=]+)=(.*)$/.exec(t)
    if (m) o[m[1]] = /^\\d+$/.test(m[2]) ? Number(m[2]) : m[2]
  }
  o.__overrides_unparsed__ = unparsed
  return o
}
`,
  )
  // Nx's own, as `combineOptionsForExecutor` names an override: kebab-case
  // to the schema's camelCase property, an alias to its property.
  await writeFile(
    path.join(src, 'utils', 'params.js'),
    `function camelCase(s) {
  return s.indexOf('-') > 1 ? s.toLowerCase().replace(/-(.)/g, (_, c) => c.toUpperCase()) : s
}
function find(k, schema) {
  if (k in schema.properties) return k
  const f = Object.entries(schema.properties).find(([, d]) => d.alias === k || (Array.isArray(d.aliases) && d.aliases.includes(k)))
  return f ? f[0] : null
}
exports.convertToCamelCase = (o, schema) => Object.fromEntries(Object.entries(o).map(([k, v]) => [schema.properties[camelCase(k)] ? camelCase(k) : k, v]))
exports.convertAliases = (o, schema) => Object.fromEntries(Object.entries(o).map(([k, v]) => [find(k, schema) ?? k, v]))
`,
  )
  // The executor's schema is `<root>/executor-schema.json` when there is one.
  await writeFile(
    path.join(src, 'command-line', 'run', 'executor-utils.js'),
    `const fs = require('node:fs'); const path = require('node:path')
const { workspaceRoot } = require('../../utils/workspace-root')
exports.parseExecutor = (s) => s.split(':')
exports.getExecutorInformation = () => {
  const f = path.join(workspaceRoot, 'executor-schema.json')
  return { schema: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { properties: {} } }
}
`,
  )
  await writeFile(
    path.join(src, 'config', 'nx-json.js'),
    `const fs = require('node:fs'); const path = require('node:path')
exports.readNxJson = (root) => JSON.parse(fs.readFileSync(path.join(root, 'nx.json'), 'utf8'))
`,
  )
  await writeFile(
    path.join(src, 'project-graph', 'project-graph.js'),
    `const fs = require('node:fs'); const path = require('node:path')
const { workspaceRoot } = require('../utils/workspace-root')
const cache = path.join(workspaceRoot, '.nx', 'workspace-data', 'project-graph.json')
exports.readCachedProjectGraph = () => {
  if (!fs.existsSync(cache)) throw new Error('[readCachedProjectGraph] ERROR: No cached ProjectGraph is available.')
  return JSON.parse(fs.readFileSync(cache, 'utf8'))
}
exports.createProjectGraphAsync = async () => {
  fs.writeFileSync(path.join(workspaceRoot, 'computed.marker'), String(process.env.NX_DAEMON))
  return JSON.parse(fs.readFileSync(path.join(workspaceRoot, 'fallback-graph.json'), 'utf8'))
}
exports.readProjectsConfigurationFromProjectGraph = (g) => ({
  version: 2,
  projects: Object.fromEntries(Object.entries(g.nodes).map(([k, v]) => [k, v.data])),
})
`,
  )
  await writeFile(
    path.join(src, 'command-line', 'run', 'run.js'),
    `const fs = require('node:fs'); const path = require('node:path')
exports.runExecutor = async (description, overrides, context) => {
  const node = context.projectGraph.nodes[description.project]
  const target = node.data.targets[description.target]
  // \`throws\`: the executor (or its resolution) throws, as a missing package does.
  if (typeof target.options.throws === 'string') throw new Error(target.options.throws)
  fs.writeFileSync(path.join(context.root, 'record.json'), JSON.stringify({
    description, overrides, target,
    context: {
      root: context.root, cwd: context.cwd, projectName: context.projectName,
      targetName: context.targetName, configurationName: context.configurationName,
      nxJson: context.nxJsonConfiguration,
      projects: Object.keys(context.projectsConfigurations.projects),
      taskGraph: context.taskGraph === undefined ? 'absent' : 'present',
      verbose: context.isVerbose,
      targets: Object.keys(node.data.targets),
      graph: [typeof context.projectGraph.externalNodes, typeof context.projectGraph.dependencies],
    },
    env: { NX_DAEMON: process.env.NX_DAEMON, FROM_DOTENV: process.env.FROM_DOTENV },
  }))
  if (typeof target.options.writeFile === 'string') {
    // From the project root, as an executor does: never process.cwd(),
    // which Nx (and nx-exec) leave at the workspace root.
    const projectRoot = context.projectsConfigurations.projects[context.projectName].root
    const file = path.resolve(context.root, projectRoot, target.options.writeFile)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, target.options.content ?? 'executor wrote this')
  }
  const results = target.options.results ?? [{ success: true }]
  // \`returns\`: the generator's return value, which \`nx run\` prefers to the last yield.
  const returns = target.options.returns
  return (async function* () { for (const r of results) yield r; return returns })()
}
`,
  )
}

/** `node_modules/.bin/nx` (graph export only), and the real `nx-exec` and `nx-env` bins. */
export async function fakeNxCli(root: string): Promise<void> {
  const bin = path.join(root, 'node_modules', '.bin')
  await mkdir(bin, { recursive: true })
  const nx = path.join(bin, 'nx')
  await writeFile(
    nx,
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(path.join(root, 'nx-calls'))}
case "$1 $2" in
  "graph --file="*)
    cp ${JSON.stringify(path.join(root, 'graph.json'))} "\${2#--file=}"
    mkdir -p ${JSON.stringify(path.join(root, '.nx', 'workspace-data'))}
    cp ${JSON.stringify(path.join(root, 'graph.json'))} ${JSON.stringify(path.join(root, '.nx', 'workspace-data', 'project-graph.json'))} ;;
  *) echo "fake nx: unsupported: $*" >&2; exit 1 ;;
esac
`,
  )
  await chmod(nx, 0o755)
  await symlink(NX_EXEC_BIN, path.join(bin, 'nx-exec'))
  await symlink(NX_ENV_BIN, path.join(bin, 'nx-env'))
}

/** How many times the fake `nx` ran. */
export async function nxCalls(root: string): Promise<number> {
  const f = Bun.file(path.join(root, 'nx-calls'))
  return (await f.exists()) ? (await f.text()).trim().split('\n').length : 0
}
