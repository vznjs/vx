// The bounded per-run log capture primitive: per-task tail cap, per-run
// budget with failed-tails prioritized over success, cache-hit drop, and
// the drain ordering (failures first).

import { cpuClock } from './helpers/cpu-clock.js'
import { describe, expect, it } from 'bun:test'
import {
  LOG_WIRE_VERSION,
  RUN_LOG_BUDGET_CHARS,
  type TaskLogBundle,
  TASK_LOG_TAIL_CHARS,
  TaskLogBuffer,
} from '../src/orchestrator/task-log-buffer.js'

function entry(bundle: ReturnType<TaskLogBuffer['drain']>, taskId: string) {
  return bundle.tasks.find((t) => t.taskId === taskId)
}

describe('TaskLogBuffer — per-task tail cap', () => {
  it('retains the last TASK_LOG_TAIL_CHARS across many chunks, dropping the head', () => {
    const buf = new TaskLogBuffer()
    // 200 chunks of 1 KiB = ~200 KiB, over the 128 KiB tail cap.
    for (let i = 0; i < 200; i++) buf.append('p#a', String.fromCharCode(65 + (i % 26)).repeat(1024))
    buf.finish('p#a', 'success', 'miss')
    const e = entry(buf.drain('r', 'ws'), 'p#a')!
    expect(e.charsFull).toBe(200 * 1024)
    expect(e.content.length).toBe(TASK_LOG_TAIL_CHARS)
    expect(e.truncatedHeadChars).toBe(200 * 1024 - e.content.length)
    // The tail is preserved: the last chunk's char is the final content char.
    expect(e.content.at(-1)).toBe(String.fromCharCode(65 + (199 % 26)))
  })

  it('keeps a full tail when a big chunk is followed by a small one', () => {
    // Whole-chunk eviction dropped the big chunk entire: a failure that
    // flushed 128 KiB of output then printed its last line kept that line
    // alone, its reason gone.
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'x'.repeat(TASK_LOG_TAIL_CHARS - 4) + 'WHY\n')
    buf.append('p#a', 'exit 1\n')
    buf.finish('p#a', 'failed', 'miss')
    const e = entry(buf.drain('r', 'ws'), 'p#a')!
    expect(e.content.length).toBe(TASK_LOG_TAIL_CHARS)
    expect(e.content.endsWith('WHY\nexit 1\n')).toBe(true)
    expect(e.truncatedHeadChars).toBe(7)
  })

  it('slices a single over-cap chunk to its tail', () => {
    const buf = new TaskLogBuffer()
    const big = 'x'.repeat(TASK_LOG_TAIL_CHARS) + 'TAIL'
    buf.append('p#a', big)
    buf.finish('p#a', 'failed', 'miss')
    const e = entry(buf.drain('r', 'ws'), 'p#a')!
    expect(e.content.length).toBe(TASK_LOG_TAIL_CHARS)
    expect(e.content.endsWith('TAIL')).toBe(true)
    expect(e.truncatedHeadChars).toBe(4)
  })

  it('merges stdout+stderr in arrival order', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'out1\n')
    buf.append('p#a', 'err1\n')
    buf.append('p#a', 'out2\n')
    buf.finish('p#a', 'success', 'miss')
    expect(entry(buf.drain('r', 'ws'), 'p#a')!.content).toBe('out1\nerr1\nout2\n')
  })

  it('an uncached task that ran keeps its tail', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'out')
    buf.finish('p#a', 'failed', 'no-cache')
    expect(entry(buf.drain('r', 'ws'), 'p#a')!.content).toBe('out')
  })

  it('a task that emitted only EMPTY chunks ships nothing at all', () => {
    // An empty write is a write that happened, not output: creating the
    // in-flight accumulator for one makes a task that printed nothing
    // indistinguishable from one whose output was dropped — the same
    // confusion the stub exists to prevent, in the other direction.
    const buf = new TaskLogBuffer()
    buf.append('p#quiet', '')
    buf.append('p#quiet', '')
    buf.finish('p#quiet', 'success', 'miss')
    expect(buf.size()).toBe(0)
    expect(buf.drain('r', 'ws').tasks).toEqual([])
    // CONTROL: one real char and the task ships.
    buf.append('p#loud', 'x')
    buf.finish('p#loud', 'success', 'miss')
    expect(buf.drain('r', 'ws').tasks.map((t) => t.taskId)).toEqual(['p#loud'])
  })
})

describe('TaskLogBuffer — retention decisions', () => {
  it('DROPS a cache-hit (any non-miss source) — hits resolve by hash', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'replayed stdout')
    buf.finish('p#a', 'cache-hit', 'local', 'hash-a')
    buf.append('p#b', 'remote replay')
    buf.finish('p#b', 'cache-hit-remote', 'remote', 'hash-b')
    expect(buf.size()).toBe(0)
    expect(buf.drain('r', 'ws').tasks).toEqual([])
  })

  it('DROPS skipped / aborted tasks', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'partial')
    buf.finish('p#a', 'skipped', 'none')
    buf.append('p#b', 'torn down')
    buf.finish('p#b', 'aborted', 'none')
    expect(buf.size()).toBe(0)
  })

  it('EITHER guard alone drops a mismatched pair, so a bad caller cannot retain a hit', () => {
    // `finish` takes status and cacheSource as SEPARATE arguments, and in
    // production they always agree: `deriveCacheSource` is a total function
    // from one to the other, so a hit's status is never `success` and a
    // `miss` never carries `skipped`. That makes the two guards each a
    // COMPLETE filter today — measured: removing either one alone changes
    // nothing any reachable input can see. This row is what keeps that
    // true for a caller that passes a mismatched pair.
    const buf = new TaskLogBuffer()
    buf.append('p#hit', 'replayed bytes')
    buf.finish('p#hit', 'success', 'local') // ran? no: restored — the SOURCE says so
    buf.append('p#skip', 'partial')
    buf.finish('p#skip', 'skipped', 'miss') // never ran — the STATUS says so
    expect(buf.size()).toBe(0)
    expect(buf.drain('r', 'ws').tasks).toEqual([])
  })

  it('RETAINS success + failed misses, carries the hash', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#ok', 'built')
    buf.finish('p#ok', 'success', 'miss', 'hash-ok')
    buf.append('p#bad', 'boom')
    buf.finish('p#bad', 'failed', 'miss')
    const bundle = buf.drain('r', 'ws')
    expect(entry(bundle, 'p#ok')!.hash).toBe('hash-ok')
    expect(entry(bundle, 'p#bad')!.hash).toBeUndefined()
  })
})

describe('TaskLogBuffer — run budget with failure priority', () => {
  it('evicts oldest SUCCESS tails first when over budget; failures survive', () => {
    const buf = new TaskLogBuffer()
    const chunk = 'x'.repeat(TASK_LOG_TAIL_CHARS) // 128 KiB each (already tail-sized)
    // ~40 successes ≈ 5 MiB > 4 MiB budget, plus one failure.
    for (let i = 0; i < 40; i++) {
      buf.append(`p#s${i}`, chunk)
      buf.finish(`p#s${i}`, 'success', 'miss')
    }
    buf.append('p#fail', chunk)
    buf.finish('p#fail', 'failed', 'miss')

    const bundle = buf.drain('r', 'ws')
    // The failure keeps its CONTENT — never evicted by successes.
    expect(entry(bundle, 'p#fail')!.content.length).toBeGreaterThan(0)
    // The oldest success (s0) lost its content; a recent one kept it.
    expect(entry(bundle, 'p#s0')!.content).toBe('')
    expect(entry(bundle, 'p#s39')!.content.length).toBeGreaterThan(0)
    // Total retained stays within budget.
    const total = bundle.tasks.reduce((n, t) => n + t.content.length, 0)
    expect(total).toBeLessThanOrEqual(RUN_LOG_BUDGET_CHARS)
  })

  it('charge and release stay symmetric across replace, evict and take', () => {
    // Accounting drift is silent and cumulative: a release that does not
    // match its charge leaves the budget bounding something other than what
    // it reports, and only a long-lived process would notice. Both paths
    // that mutate an entry after charging it are exercised — a task
    // finishing TWICE with a different chunk count (the defensive
    // replacement path), and an entry stubbed by eviction and then taken.
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'x'.repeat(100))
    buf.finish('p#a', 'failed', 'miss')
    for (let i = 0; i < 50; i++) buf.append('p#a', 'y')
    buf.finish('p#a', 'failed', 'miss') // replaces the first retention
    buf.takeEntry('p#a')
    expect(buf.budgetUsed()).toBe(0)

    const big = 'z'.repeat(200 * 1024)
    for (let i = 0; i < 60; i++) {
      buf.append(`p#s${i}`, big)
      buf.finish(`p#s${i}`, 'success', 'miss') // some get stubbed by the budget
    }
    for (let i = 0; i < 60; i++) buf.takeEntry(`p#s${i}`)
    expect(buf.budgetUsed()).toBe(0)
    expect(buf.size()).toBe(0)
  })

  it('charges per-chunk overhead, so many tiny chunks evict sooner than one big one', () => {
    // The run budget exists to bound MEMORY, and a char count is not one: the
    // same content stored as thousands of separate strings costs multiples of
    // its length (measured on Bun 1.4 — 1M chars is ~1.4 MB as one chunk,
    // ~30 MB as 1M one-char chunks). Two buffers get IDENTICAL content; the
    // fragmented one must hit the budget first.
    const perTask = 64 * 1024
    const fill = (buf: TaskLogBuffer, id: string, tiny: boolean): void => {
      if (tiny) for (let i = 0; i < perTask; i++) buf.append(id, 'x')
      else buf.append(id, 'x'.repeat(perTask))
      buf.finish(id, 'success', 'miss')
    }
    const chunky = new TaskLogBuffer()
    const fragmented = new TaskLogBuffer()
    // Enough tasks that the fragmented arm crosses the budget on overhead
    // alone while the chunky arm, holding the same characters, does not.
    const tasks = Math.ceil(RUN_LOG_BUDGET_CHARS / perTask) - 1
    for (let i = 0; i < tasks; i++) {
      fill(chunky, `p#c${i}`, false)
      fill(fragmented, `p#f${i}`, true)
    }
    const kept = (b: TaskLogBundle): number => b.tasks.filter((t) => t.content.length > 0).length
    expect(kept(chunky.drain('r', 'ws'))).toBe(tasks)
    expect(kept(fragmented.drain('r', 'ws'))).toBeLessThan(tasks)
  })

  it('keeps the FIRST failure when failures alone exceed the budget', () => {
    // The tiebreak that matters. When a run fails hard enough that failures
    // alone blow the budget, the first failure is usually the root cause and
    // the later ones its cascade — so it is the LAST thing stubbed, not the
    // first. (This pinned the opposite until 2026-08-25; the recorded open
    // item called the old order out as "usually the root cause" being
    // dropped first.)
    const buf = new TaskLogBuffer()
    const chunk = 'x'.repeat(TASK_LOG_TAIL_CHARS)
    for (let i = 0; i < 40; i++) {
      buf.append(`p#f${i}`, chunk)
      buf.finish(`p#f${i}`, 'failed', 'miss')
    }
    const bundle = buf.drain('r', 'ws')
    const total = bundle.tasks.reduce((n, t) => n + t.content.length, 0)
    expect(total).toBeLessThanOrEqual(RUN_LOG_BUDGET_CHARS)
    // The root cause survives; the newest cascade failure is stubbed.
    expect(entry(bundle, 'p#f0')!.content.length).toBeGreaterThan(0)
    expect(entry(bundle, 'p#f39')!.content).toBe('')
    // …and an evicted failure still SHIPS, with its dropped size reported —
    // silence and eviction must stay distinguishable.
    expect(entry(bundle, 'p#f39')!.truncatedHeadChars).toBeGreaterThan(0)
  })

  // The rule the two tests above used to encode wrongly: an evicted task was
  // REMOVED from the bundle, which made a budget eviction indistinguishable
  // from a task that printed nothing — the reader is told "no logs captured"
  // in both cases, and the second is a lie exactly when a run failed hard
  // enough to blow the budget.
  it('an evicted task is DISTINGUISHABLE from one that printed nothing', () => {
    const buf = new TaskLogBuffer()
    const chunk = 'x'.repeat(TASK_LOG_TAIL_CHARS)
    for (let i = 0; i < 40; i++) {
      buf.append(`p#f${i}`, chunk)
      buf.finish(`p#f${i}`, 'failed', 'miss')
    }
    // A failed task that genuinely emitted nothing.
    buf.finish('p#quiet', 'failed', 'miss')

    const bundle = buf.drain('r', 'ws')
    // The NEWEST failure is the one stubbed now that the first failure is
    // protected as the likely root cause; the property under test — evicted
    // is distinguishable from silent — is unchanged.
    const evicted = entry(bundle, 'p#f39')!
    // Present, empty, and it SAYS how much it dropped — which is what renders
    // the "earlier output truncated (N KiB dropped)" banner instead of the
    // "No logs captured for this task." fallback.
    expect({
      content: evicted.content,
      charsFull: evicted.charsFull,
      truncatedHeadChars: evicted.truncatedHeadChars,
    }).toEqual({
      content: '',
      charsFull: TASK_LOG_TAIL_CHARS,
      truncatedHeadChars: TASK_LOG_TAIL_CHARS,
    })
    // The genuinely-silent task has no entry at all — the two cases differ.
    expect(entry(bundle, 'p#quiet')).toBeUndefined()
  })

  it('every entry keeps content.length === charsFull - truncatedHeadChars', () => {
    // The accounting invariant that makes the banner's number trustworthy —
    // it must survive BOTH caps: per-task head trimming and budget eviction.
    const buf = new TaskLogBuffer()
    for (let i = 0; i < 40; i++) {
      // 3x the tail cap each, so every task is head-trimmed AND most are
      // then budget-evicted.
      for (let k = 0; k < 3; k++) buf.append(`p#f${i}`, 'x'.repeat(TASK_LOG_TAIL_CHARS))
      buf.finish(`p#f${i}`, 'failed', 'miss')
    }
    const bundle = buf.drain('r', 'ws')
    for (const t of bundle.tasks) {
      expect({ id: t.taskId, kept: t.content.length }).toEqual({
        id: t.taskId,
        kept: t.charsFull - t.truncatedHeadChars,
      })
      expect(t.charsFull).toBe(3 * TASK_LOG_TAIL_CHARS)
    }
  })

  it('takeEntry ships an evicted task as a stub, not as nothing', () => {
    // The incremental path takes entries one at a time; a task evicted before
    // its push must still report that its output was dropped.
    const buf = new TaskLogBuffer()
    const chunk = 'x'.repeat(TASK_LOG_TAIL_CHARS)
    for (let i = 0; i < 40; i++) {
      buf.append(`p#s${i}`, chunk)
      buf.finish(`p#s${i}`, 'success', 'miss')
    }
    const taken = buf.takeEntry('p#s0')
    expect(taken).toBeDefined()
    expect({ content: taken!.content, truncated: taken!.truncatedHeadChars }).toEqual({
      content: '',
      truncated: TASK_LOG_TAIL_CHARS,
    })
    // And taking it removes it, so a later drain does not re-ship it.
    expect(entry(buf.drain('r', 'ws'), 'p#s0')).toBeUndefined()
  })
})

describe('TaskLogBuffer — drain', () => {
  it('orders failures before successes and stamps the wire version', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#ok', 'ok')
    buf.finish('p#ok', 'success', 'miss')
    buf.append('p#bad', 'bad')
    buf.finish('p#bad', 'failed', 'miss')
    const bundle = buf.drain('run-1', 'ws-1')
    expect(bundle.v).toBe(LOG_WIRE_VERSION)
    expect(bundle.runId).toBe('run-1')
    expect(bundle.workspaceId).toBe('ws-1')
    expect(bundle.tasks[0]!.taskId).toBe('p#bad') // failure first
    expect(bundle.tasks[1]!.taskId).toBe('p#ok')
  })

  it('an all-hit warm run drains to nothing', () => {
    const buf = new TaskLogBuffer()
    for (let i = 0; i < 5; i++) {
      buf.append(`p#${i}`, 'hit replay')
      buf.finish(`p#${i}`, 'cache-hit', 'local', `h${i}`)
    }
    expect(buf.drain('r', 'ws').tasks).toEqual([])
  })

  it('takeEntry joins its chunks exactly as drain does — no separator', () => {
    // Two delivery paths, one content string: a sink that ships per task
    // must produce the same bytes a bundle would, or the same run reads
    // differently depending on how it was shipped.
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'one')
    buf.append('p#a', 'two')
    buf.append('p#a', 'three')
    buf.finish('p#a', 'success', 'miss')
    expect(buf.takeEntry('p#a')!.content).toBe('onetwothree')
  })

  it('within a tier the order is OLDEST first, for failures and successes alike', () => {
    // The row above pins failures ahead of successes; this pins the
    // tiebreak inside each tier. Reading a run's logs top to bottom should
    // follow the run, and the first failure is the one that usually
    // explains the rest.
    const buf = new TaskLogBuffer()
    for (const id of ['p#f1', 'p#f2']) {
      buf.append(id, 'boom')
      buf.finish(id, 'failed', 'miss')
    }
    for (const id of ['p#s1', 'p#s2']) {
      buf.append(id, 'fine')
      buf.finish(id, 'success', 'miss')
    }
    expect(buf.drain('r', 'ws').tasks.map((t) => t.taskId)).toEqual([
      'p#f1',
      'p#f2',
      'p#s1',
      'p#s2',
    ])
  })
})

describe('TaskLogBuffer — exact edges (C-43)', () => {
  it('a tail cut never opens on half a surrogate pair', () => {
    const T = TASK_LOG_TAIL_CHARS
    const buf = new TaskLogBuffer()
    // The cut lands between the emoji's two halves: the low half goes too.
    buf.append('p#split', 'x😀' + 'y'.repeat(T - 1))
    buf.finish('p#split', 'failed', 'miss')
    const split = buf.takeEntry('p#split')!
    expect(split.content).toBe('y'.repeat(T - 1))
    expect([split.charsFull, split.truncatedHeadChars]).toEqual([T + 2, 3])
    // CONTROL: a cut just before the pair keeps it whole.
    buf.append('p#whole', 'xx😀' + 'y'.repeat(T - 2))
    buf.finish('p#whole', 'failed', 'miss')
    const whole = buf.takeEntry('p#whole')!
    expect(whole.content).toBe('😀' + 'y'.repeat(T - 2))
    expect(whole.truncatedHeadChars).toBe(2)
  })

  it('keeps CRLF and a pair split across chunks verbatim; an empty chunk costs nothing', () => {
    const buf = new TaskLogBuffer()
    for (const c of ['a\r\n', '\ud83d', '', '\ude00', 'b\r\n']) buf.append('p#a', c)
    buf.finish('p#a', 'success', 'miss')
    // 8 chars in 4 chunks at 24 char-equivalents each.
    expect(buf.budgetUsed()).toBe(8 + 4 * 24)
    expect(buf.takeEntry('p#a')!.content).toBe('a\r\n😀b\r\n')
  })

  it('a sliced chunk is charged for what it kept', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'x'.repeat(TASK_LOG_TAIL_CHARS + 4))
    buf.finish('p#a', 'success', 'miss')
    expect(buf.budgetUsed()).toBe(TASK_LOG_TAIL_CHARS + 24)
  })

  it('takeEntry returns the whole entry: hash, status and pre-cap size', () => {
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'h'.repeat(10))
    buf.append('p#a', 'x'.repeat(TASK_LOG_TAIL_CHARS))
    buf.finish('p#a', 'failed', 'miss', 'hash-a')
    const { content, ...rest } = buf.takeEntry('p#a')!
    expect(content).toBe('x'.repeat(TASK_LOG_TAIL_CHARS))
    expect(rest).toEqual({
      taskId: 'p#a',
      hash: 'hash-a',
      status: 'failed',
      charsFull: TASK_LOG_TAIL_CHARS + 10,
      truncatedHeadChars: 10,
    })
  })

  it('a replaced retention drains in its NEW finish order', () => {
    // A Map keeps a re-set key in its first slot, so only the seq sort
    // puts the second finish after p#f2.
    const buf = new TaskLogBuffer()
    for (const id of ['p#f1', 'p#f2', 'p#f1']) {
      buf.append(id, 'boom')
      buf.finish(id, 'failed', 'miss')
    }
    expect(buf.size()).toBe(2)
    expect(buf.drain('r', 'ws').tasks.map((t) => t.taskId)).toEqual(['p#f2', 'p#f1'])
  })

  it('a run past the budget evicts in linear time, not a sort per task', () => {
    // Every finish past the budget sorted every retained entry, stubs
    // included: 40,000 tasks of 200 chars took 17 s inside a sink's
    // onRecord, which must return promptly. Linear, they take ~50 ms.
    const buf = new TaskLogBuffer()
    const line = 'x'.repeat(200)
    const cpu = cpuClock()
    for (let i = 0; i < 30_000; i++) {
      buf.append(`p#${i}`, line)
      buf.finish(`p#${i}`, i % 100 === 0 ? 'failed' : 'success', 'miss')
    }
    expect(cpu()).toBeLessThan(2_000)
    expect(buf.budgetUsed()).toBeLessThanOrEqual(RUN_LOG_BUDGET_CHARS)
    // The failures, the newest successes and nothing else keep their content.
    const kept = buf.drain('r', 'ws').tasks.filter((t) => t.content.length > 0)
    expect(kept.filter((t) => t.status === 'failed')).toHaveLength(300)
    const ok = kept.filter((t) => t.status === 'success').map((t) => Number(t.taskId.slice(2)))
    const newest: number[] = []
    for (let i = ok[0]!; i < 30_000; i++) if (i % 100 !== 0) newest.push(i)
    expect(ok).toEqual(newest)
  })

  it('eviction stops at exactly the budget', () => {
    const B = RUN_LOG_BUDGET_CHARS
    const T = TASK_LOG_TAIL_CHARS
    const buf = new TaskLogBuffer()
    buf.append('p#a', 'a'.repeat(100))
    buf.finish('p#a', 'success', 'miss')
    // Fillers whose charges sum to B exactly, so evicting p#a lands on it.
    const full = Math.floor(B / (T + 24))
    const last = B - full * (T + 24) - 24
    for (let i = 0; i <= full; i++) {
      buf.append(`p#s${i}`, 'x'.repeat(i < full ? T : last))
      buf.finish(`p#s${i}`, 'success', 'miss')
    }
    expect(buf.budgetUsed()).toBe(B)
    const stubbed = buf.drain('r', 'ws').tasks.filter((t) => t.content === '')
    expect(stubbed.map((t) => t.taskId)).toEqual(['p#a'])
  })
})
