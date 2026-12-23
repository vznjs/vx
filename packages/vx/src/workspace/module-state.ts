// What a module's exports hold, to tell whether a config changed a module
// other configs import. Both functions are self-contained: the config
// worker embeds them by their source (config-eval.ts), as it does
// `nonJsonPaths`, and a minified build renames only what each one holds.

/** One entry per export: every value reachable from it, in walk order, compared by identity. */
export type ExportState = Map<PropertyKey, unknown[]>

/**
 * Every value each export of `ns` reaches through own properties and Map
 * and Set entries, without calling a getter. Functions, typed arrays and
 * objects of a package's class are compared by identity only: a schema fills
 * a cache of its own as it is used, which no config reads. `classes` names
 * those the workspace's own files define, whose objects are walked. State a
 * module keeps unexported, behind a function, is not reached.
 */
export function exportState(ns: object, classes: readonly string[]): ExportState {
  const ownKeys = Reflect.ownKeys
  const describe = Object.getOwnPropertyDescriptor
  const protoOf = Object.getPrototypeOf
  const state: ExportState = new Map()
  for (const name of ownKeys(ns)) {
    const out: unknown[] = []
    const seen = new Set<object>()
    const walk = (v: unknown): void => {
      out.push(v)
      if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v)) return
      seen.add(v)
      const proto = protoOf(v)
      out.push(proto)
      if (
        proto !== null &&
        proto !== Object.prototype &&
        !Array.isArray(v) &&
        !(v instanceof Map) &&
        !(v instanceof Set)
      ) {
        const name: unknown = describe(proto, 'constructor')?.value?.name
        const own = typeof name !== 'string' || name === '' || classes.includes(name)
        // A built-in's object (a `RegExp`, an `Error`) keeps no cache of its own.
        if (!own && (globalThis as Record<string, any>)[name]?.prototype !== proto) return
      }
      if (v instanceof Map)
        for (const [k, x] of v) {
          out.push(k)
          walk(x)
        }
      else if (v instanceof Set) for (const x of v) walk(x)
      for (const k of ownKeys(v)) {
        const d = describe(v, k)!
        out.push(k, d.get, d.set, d.writable)
        if ('value' in d) walk(d.value)
      }
    }
    try {
      walk((ns as Record<PropertyKey, unknown>)[name])
    } catch {
      // A binding not yet initialized, or a Proxy's trap that throws.
      out.push('\0threw')
    }
    state.set(name, out)
  }
  return state
}

/** The class names, and the functions that may stand for one, that a source defines. */
export function classNames(source: string): string[] {
  const defined =
    /\b(?:class|function)\s+(?!extends\b)([\w$]+)|([\w$]+)\s*=\s*\(?\s*(?:class|function)\b/g
  const names = [...source.matchAll(defined)].map((m) => (m[1] ?? m[2])!)
  // What Bun names a class exported with none.
  if (/\bexport\s+default\s+(?:class\s*(?:extends\b|\{)|function\s*\()/.test(source))
    names.push('default')
  return names
}

/** The exports whose state differs between `before` and `after`. */
export function changedExports(before: ExportState, after: ExportState): string[] {
  const out: string[] = []
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name)
    const b = after.get(name)
    let same = a !== undefined && b !== undefined && a.length === b.length
    for (let i = 0; same && i < a!.length; i++) same = Object.is(a![i], b![i])
    if (!same) out.push(String(name))
  }
  return out
}
