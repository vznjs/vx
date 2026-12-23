// What a module's exports hold, to tell whether a config changed a module
// other configs import. The functions of state are self-contained: the config
// worker embeds them by their source (config-eval.ts), as it does
// `nonJsonPaths`, and a minified build renames only what each one holds.

/**
 * One entry per export: every value reachable from it, in walk order,
 * compared by identity. `kept` holds those reached only through an object of
 * a package's class.
 */
export type ExportState = Map<PropertyKey, { own: unknown[]; kept: unknown[] }>

/**
 * Every value each export of `ns` reaches through own properties and Map
 * and Set entries, without calling a getter. Functions and typed arrays are
 * compared by identity only. What an object of a package's class holds is kept
 * apart: a schema fills a cache of its own as it is used, which no config
 * reads, and a flag builder holds what every config reads. `classes` names
 * those the workspace's own files define. State a module keeps unexported,
 * behind a function, is not reached.
 */
export function exportState(ns: object, classes: readonly string[]): ExportState {
  const ownKeys = Reflect.ownKeys
  const describe = Object.getOwnPropertyDescriptor
  const protoOf = Object.getPrototypeOf
  const state: ExportState = new Map()
  for (const name of ownKeys(ns)) {
    const own: unknown[] = []
    const kept: unknown[] = []
    let out = own
    const packaged: object[] = []
    const seen = new Set<object>()
    const walk = (v: unknown): void => {
      out.push(v)
      if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v)) return
      const proto = protoOf(v)
      out.push(proto)
      if (
        out === own &&
        proto !== null &&
        proto !== Object.prototype &&
        !Array.isArray(v) &&
        !(v instanceof Map) &&
        !(v instanceof Set)
      ) {
        const name: unknown = describe(proto, 'constructor')?.value?.name
        const local = typeof name !== 'string' || name === '' || classes.includes(name)
        // A built-in's object (a `RegExp`, an `Error`) keeps no cache of its own.
        if (!local && (globalThis as Record<string, any>)[name]?.prototype !== proto) {
          packaged.push(v)
          return
        }
      }
      seen.add(v)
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
      // Last, so what is reached both ways counts as the module's own.
      out = kept
      for (const v of packaged) walk(v)
    } catch {
      // A binding not yet initialized, or a Proxy's trap that throws.
      out.push('\0threw')
    }
    state.set(name, { own, kept })
  }
  return state
}

/**
 * Puts what `states` reached back as it is now, each time it is called: own
 * properties and Map and Set entries. What refuses stays changed, so a caller
 * compares again. Undefined where a class keeps private fields, natively or as
 * a compiler writes them: nothing outside sees those or puts them back.
 */
export function undoTo(states: readonly ExportState[]): (() => void) | undefined {
  const describe = Object.getOwnPropertyDescriptor
  const held = new Map<object, { props: Map<PropertyKey, PropertyDescriptor>; has?: unknown[] }>()
  for (const state of states)
    for (const { own, kept } of state.values())
      for (const v of [...own, ...kept]) {
        if (v === null || typeof v !== 'object' || held.has(v) || ArrayBuffer.isView(v)) continue
        const props = new Map(Reflect.ownKeys(v).map((k) => [k, describe(v, k)!]))
        const has = v instanceof Map || v instanceof Set ? [...v] : undefined
        held.set(v, has === undefined ? { props } : { props, has })
      }
  const classes = new Set<object>()
  for (const o of held.keys())
    for (let p = Object.getPrototypeOf(o); p !== null && !classes.has(p);) {
      classes.add(p)
      const made: unknown = describe(p, 'constructor')?.value
      if (
        typeof made === 'function' &&
        /#[\w$]|private(?:Field|Get|Set|Add)/i.test(Function.prototype.toString.call(made))
      )
        return undefined
      p = Object.getPrototypeOf(p)
    }
  return () => {
    for (const [o, { props, has }] of held) {
      for (const k of Reflect.ownKeys(o)) if (!props.has(k)) Reflect.deleteProperty(o, k)
      for (const [k, d] of props) {
        const now = describe(o, k)
        if (
          now === undefined ||
          !Object.is(now.value, d.value) ||
          now.get !== d.get ||
          now.set !== d.set ||
          now.writable !== d.writable
        )
          Reflect.defineProperty(o, k, d)
      }
      if (has === undefined) continue
      const c = o as Map<unknown, unknown> & Set<unknown>
      c.clear()
      for (const x of has) {
        if (o instanceof Map) c.set((x as [unknown, unknown])[0], (x as [unknown, unknown])[1])
        else c.add(x)
      }
    }
  }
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

/** The exports whose `part` differs between `before` and `after`. */
export function changedExports(
  before: ExportState,
  after: ExportState,
  part: 'own' | 'kept',
): string[] {
  const out: string[] = []
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name)?.[part]
    const b = after.get(name)?.[part]
    let same = a !== undefined && b !== undefined && a.length === b.length
    for (let i = 0; same && i < a!.length; i++) same = Object.is(a![i], b![i])
    if (!same) out.push(String(name))
  }
  return out
}
