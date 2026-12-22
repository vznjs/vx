// Dynamic status display: a fixed-height worker region redrawn in
// place, only on TTY stdout outside CI. The writer is the
// serialization point — any ordinary write erases the region first,
// writes its content, then redraws — and the run-end erase is
// permanent.

import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  formatFailureLine,
  formatStatusRegion,
  type WorkerSlot,
} from '../src/report/status-line.js'
import { createOutputWriter, type StatusStream } from '../src/ui/live-region.js'
import { GUTTER, panelTop } from '../src/ui/index.js'
import { markStopped } from '../src/exec/index.js'
import {
  formatListHeader,
  formatRunningHeader,
  formatTaskExecutedLine,
  formatSize,
  formatTaskHitLine,
} from '../src/report/framed-output.js'
const NO = { enabled: false }
import { defaultLogger } from '../src/report/logger.js'
import type { RunContext } from '../src/report/summary.js'
import type { TaskNode, TaskOutcome } from '../src/graph/index.js'

const CLEAR = '\x1b[2K\r'

// The writer sends a frame as one write: erase, content, erase, region.
// `chunks` holds its parts (an erase alone, the content, the erase with the
// region last), which is what the logger tests read; `writes` holds the
// writes themselves.
// oxlint-disable-next-line no-control-regex -- the escapes are what this splits on
const ERASE = /\x1b\[2K\r|\r(?:\x1b\[\d+A)?\x1b\[J\x1b\[A\x1b\[2K\r/g
function parts(write: string): string[] {
  const starts = [...write.matchAll(ERASE)].map((m) => m.index!)
  if (starts[0] !== 0) starts.unshift(0)
  const pieces = starts.map((at, i) => write.slice(at, starts[i + 1]))
  const out: string[] = []
  pieces.forEach((piece, i) => {
    // oxlint-disable-next-line no-control-regex -- the escapes are what this splits on
    const erase = piece.match(/^(?:\x1b\[2K\r|\r(?:\x1b\[\d+A)?\x1b\[J\x1b\[A\x1b\[2K\r)/)?.[0]
    if (i < pieces.length - 1 && erase !== undefined && piece.length > erase.length) {
      out.push(erase, piece.slice(erase.length))
    } else out.push(piece)
  })
  return out
}

function tty(): StatusStream & { chunks: string[]; writes: string[]; text(): string } {
  const chunks: string[] = []
  const writes: string[] = []
  return {
    isTTY: true,
    chunks,
    writes,
    write(c: string) {
      writes.push(String(c))
      chunks.push(...parts(String(c)))
      return true
    },
    text() {
      return chunks.join('')
    },
  }
}

function pipe(): StatusStream & { chunks: string[]; text(): string } {
  const chunks: string[] = []
  return {
    chunks,
    write(c: string) {
      chunks.push(String(c))
      return true
    },
    text() {
      return chunks.join('')
    },
  }
}

describe('createOutputWriter', () => {
  it('is inert on non-TTY streams: pure passthrough, zero escapes', () => {
    const s = pipe()
    const w = createOutputWriter(s)
    expect(w.enabled).toBe(false)
    w.setStatus('▶ 1 running', { force: true })
    w.write('hello\n')
    w.clearStatus()
    expect(s.text()).toBe('hello\n')
    expect(s.text()).not.toContain('\x1b')
  })

  // A warning goes to stderr on the same terminal: the region drawn on
  // stdout is erased before it and redrawn after, or the warning lands
  // inside the region and the next erase eats it.
  it('writeTo erases the region, writes to the other stream, redraws', () => {
    const s = tty()
    const err = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setStatus('▶ 1 running', { force: true })
    s.chunks.length = 0
    w.writeTo(err, 'warning\n')
    expect(err.text()).toBe('warning\n')
    expect(s.text()).toBe(`${CLEAR}${CLEAR}▶ 1 running`)
  })

  it('writeTo off a TTY hands over held output first, so the order holds', () => {
    const s = pipe()
    const err = pipe()
    const order: string[] = []
    s.write = (c: string) => order.push(`out:${c}`)
    err.write = (c: string) => order.push(`err:${c}`)
    const w = createOutputWriter(s, { coalesce: true })
    w.write('row\n')
    w.writeTo(err, 'warning\n')
    expect(order).toEqual(['out:row\n', 'err:warning\n'])
  })

  it('is inert when disabled (CI), even on a TTY', () => {
    const s = tty()
    const w = createOutputWriter(s, { enabled: false })
    expect(w.enabled).toBe(false)
    w.setStatus('▶ 1 running', { force: true })
    w.write('hello\n')
    expect(s.text()).toBe('hello\n')
  })

  // A warm 476-package run wrote each of its 952 task lines as its own
  // syscall (item 753): off a TTY the run's writer holds them and hands
  // them over once per turn of the event loop, and `settle` (runEnd)
  // hands over what is held before the summary prints below it.
  it('coalesces off a TTY: one write per turn of the event loop, in order', async () => {
    const s = pipe()
    const w = createOutputWriter(s, { coalesce: true, coalesceMs: 0 })
    w.write('a\n')
    w.write('b\n')
    expect(s.chunks).toEqual([])
    await new Promise((r) => setImmediate(r))
    w.write('c\n')
    await new Promise((r) => setImmediate(r))
    expect(s.chunks).toEqual(['a\nb\n', 'c\n'])
  })

  // A restore settles its hits over hundreds of turns: a write per turn
  // was ~100 ms of a 9,603-task restore's main thread on ext4 (2026-11-07).
  it('coalesces off a TTY: a write inside the floor waits for it, then lands with the rest', async () => {
    const s = pipe()
    let t = 0
    const w = createOutputWriter(s, { coalesce: true, coalesceMs: 20, now: () => t })
    w.write('a\n')
    await new Promise((r) => setImmediate(r))
    expect(s.chunks).toEqual(['a\n'])
    t = 5
    w.write('b\n')
    await new Promise((r) => setImmediate(r))
    w.write('c\n')
    await new Promise((r) => setImmediate(r))
    expect(s.chunks).toEqual(['a\n'])
    await new Promise((r) => setTimeout(r, 30))
    expect(s.chunks).toEqual(['a\n', 'b\nc\n'])
  })

  it('settle inside the floor hands over what is held at once', async () => {
    const s = pipe()
    const w = createOutputWriter(s, { coalesce: true, coalesceMs: 60_000, now: () => 0 })
    w.write('a\n')
    await new Promise((r) => setImmediate(r))
    w.write('b\n')
    w.settle()
    w.write('summary\n')
    expect(s.chunks).toEqual(['a\n', 'b\n', 'summary\n'])
  })

  // A warm run replays its hits without yielding, so a turn of the event loop
  // can carry every hit's log: 500 hits printing 1 MiB each were held at
  // once, 2 GB of heap, before the turn ended.
  it('holds at most 64 KiB in a turn: past it, the held writes go at once', () => {
    const s = pipe()
    const w = createOutputWriter(s, { coalesce: true })
    const line = `${'x'.repeat(1023)}\n`
    for (let i = 0; i < 63; i++) w.write(line)
    expect(s.chunks).toEqual([])
    w.write(line)
    expect(s.chunks).toEqual([line.repeat(64)])
    w.write('a\n')
    expect(s.chunks.length).toBe(1)
  })

  it('settle hands over what is held and writes straight through after it', () => {
    const s = pipe()
    const w = createOutputWriter(s, { coalesce: true })
    w.write('a\n')
    w.settle()
    expect(s.chunks).toEqual(['a\n'])
    w.write('summary\n')
    expect(s.chunks).toEqual(['a\n', 'summary\n'])
  })

  it('CONTROL: a TTY is never coalesced, and neither is a writer not asked to', () => {
    const t = tty()
    createOutputWriter(t, { coalesce: true }).write('now\n')
    const p = pipe()
    createOutputWriter(p).write('now\n')
    expect([t.text(), p.text()]).toEqual(['now\n', 'now\n'])
  })

  it('draws the status line as one clear+rewrite', () => {
    const s = tty()
    const w = createOutputWriter(s)
    w.setStatus('▶ 1 running', { force: true })
    expect(s.text()).toBe(`${CLEAR}▶ 1 running`)
  })

  it('serializes content writes: clear → content → redraw', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setStatus('STATUS', { force: true })
    s.writes.length = 0
    w.write('a line\n')
    // One write: the erase, the content and the redraw.
    expect(s.writes).toEqual([`${CLEAR}a line\n${CLEAR}STATUS`])
  })

  it('throttles unforced redraws to minRedrawMs; force always draws', () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { minRedrawMs: 100, forceFloorMs: 0, now: () => nowMs })
    w.setStatus('v1', { force: true })
    nowMs = 50
    w.setStatus('v2')
    expect(s.text()).toBe(`${CLEAR}v1`) // throttled
    nowMs = 150
    w.setStatus('v3')
    expect(s.text()).toBe(`${CLEAR}v1${CLEAR}v3`)
    w.setStatus('v4', { force: true })
    expect(s.text()).toBe(`${CLEAR}v1${CLEAR}v3${CLEAR}v4`)
  })

  it('clearStatus is permanent: erases the line and ignores later setStatus', () => {
    const s = tty()
    const w = createOutputWriter(s)
    w.setStatus('STATUS', { force: true })
    w.clearStatus()
    expect(s.text()).toBe(`${CLEAR}STATUS${CLEAR}`)
    s.chunks.length = 0
    w.setStatus('AGAIN', { force: true })
    expect(s.text()).toBe('')
    w.write('after\n')
    expect(s.chunks).toEqual(['after\n'])
  })

  it('forced redraws are coalesced: a burst within the floor lands as ONE trailing draw', async () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 30, now: () => nowMs })
    // First draw after idle is immediate.
    w.setStatus('v1', { force: true })
    expect(s.text()).toBe(`${CLEAR}v1`)
    nowMs = 10
    w.setStatus('v2', { force: true })
    w.setStatus('v3', { force: true })
    // Burst suppressed synchronously...
    expect(s.text()).toBe(`${CLEAR}v1`)
    // ...but the final state always lands via one trailing draw.
    await Bun.sleep(45)
    expect(s.text()).toBe(`${CLEAR}v1${CLEAR}v3`)
  })

  it('the force floor is on by default: back-to-back forced draws coalesce', async () => {
    const s = tty()
    const w = createOutputWriter(s)
    w.setStatus('v1', { force: true })
    w.setStatus('v2', { force: true })
    expect(s.text()).toBe(`${CLEAR}v1`)
    await Bun.sleep(45)
    expect(s.text()).toBe(`${CLEAR}v1${CLEAR}v2`)
  })

  it('a forced set after the floor expires draws immediately', () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 30, now: () => nowMs })
    w.setStatus('v1', { force: true })
    nowMs = 31
    w.setStatus('v2', { force: true })
    expect(s.text()).toBe(`${CLEAR}v1${CLEAR}v2`)
  })

  it('clearStatus cancels the pending trailing draw', async () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 30, now: () => nowMs })
    w.setStatus('v1', { force: true })
    nowMs = 10
    w.setStatus('v2', { force: true })
    w.clearStatus()
    const len = s.chunks.length
    await Bun.sleep(45)
    expect(s.chunks.length).toBe(len)
  })

  it('a content write redraws the latest state and cancels the trailing draw', async () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 30, now: () => nowMs })
    w.setStatus('v1', { force: true })
    nowMs = 10
    w.setStatus('v2', { force: true })
    w.write('content\n')
    // Inside the floor the write waits for the frame, and the frame paints
    // the content and v2 in one write: no second draw follows.
    await Bun.sleep(45)
    expect(s.writes.at(-1)).toBe(`${CLEAR}content\n${CLEAR}v2`)
    const len = s.writes.length
    await Bun.sleep(45)
    expect(s.writes.length).toBe(len)
  })

  // 2,000 finished rows were 6,057 writes and 8.5 MB: each row erased and
  // redrew the whole region. Rows inside one floor now land in one frame.
  it('content inside the floor lands in one frame, the region redrawn once', async () => {
    let nowMs = 0
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 30, now: () => nowMs })
    w.setRegion(['r1', 'r2'], { force: true })
    s.writes.length = 0
    nowMs = 5
    for (const row of ['a\n', 'b\n', 'c\n']) w.write(row)
    expect(s.writes).toEqual([])
    await Bun.sleep(45)
    expect(s.writes).toEqual(['\r\x1b[J\x1b[A\x1b[2K\ra\nb\nc\n\x1b[2K\rr1\nr2'])
  })

  it('a frame that would write the region as it stands writes nothing', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['r1', 'r2'], { force: true })
    const before = s.writes.length
    w.setRegion(['r1', 'r2'], { force: true })
    expect(s.writes.length).toBe(before)
    w.setRegion(['r1', 'r3'], { force: true })
    expect(s.writes.length).toBe(before + 1)
  })

  it('holds the redraw while a streamed chunk leaves the cursor mid-line', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setStatus('STATUS', { force: true })
    s.writes.length = 0
    w.write('partial')
    // No redraw — rewriting the line would wipe the partial output.
    expect(s.writes).toEqual([`${CLEAR}partial`])
    w.write(' ...done\n')
    // The newline restores column 0; the status line comes back.
    expect(s.writes).toEqual([`${CLEAR}partial`, ` ...done\n${CLEAR}STATUS`])
  })
})

function mkNode(
  id: string,
  opts: { requested?: boolean; group?: boolean; persistent?: boolean } = {},
): TaskNode {
  const [project, task] = id.split('#')
  return {
    id,
    projectName: project,
    taskName: task,
    requested: opts.requested ?? false,
    deps: [],
    config: opts.group
      ? {}
      : { exec: { command: 'noop', ...(opts.persistent ? { persistent: {} } : {}) } },
  } as unknown as TaskNode
}

function mkOutcome(
  node: TaskNode,
  status: TaskOutcome['status'],
  extra: Partial<TaskOutcome> = {},
): TaskOutcome {
  return {
    node,
    status,
    exitCode: status === 'failed' ? 1 : 0,
    durationMs: 100,
    hash: 'abcdef0123456789',
    ...extra,
  } as TaskOutcome
}

const NO_COLORS = { enabled: false }

/** Region rows from a redraw chunk, with the erase prefix stripped. */
function regionRows(chunk: string): string[] {
  let c = chunk
  if (c.startsWith(CLEAR)) c = c.slice(CLEAR.length)
  else if (c.startsWith('\r')) c = c.slice(c.indexOf(CLEAR) + CLEAR.length)
  return c.split('\n')
}

describe('defaultLogger status line integration', () => {
  it('non-TTY: lifecycle hooks are completely inert (no escapes, no ticker)', () => {
    const s = pipe()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 2 })
    const n = mkNode('one#build')
    log.taskStart?.(n)
    log.taskComplete(n, mkOutcome(n, 'success'))
    log.runEnd?.()
    expect(s.text()).not.toContain('\x1b')
  })

  it('a coalescing logger holds its lines until runEnd, which hands them over before the summary', () => {
    const s = pipe()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { coalesce: true })
    log.runStart?.({ total: 2 })
    const a = mkNode('one#a')
    const b = mkNode('one#b')
    log.taskComplete(a, mkOutcome(a, 'success'))
    log.taskComplete(b, mkOutcome(b, 'success'))
    expect(s.chunks).toEqual([])
    log.runEnd?.()
    expect(s.chunks).toHaveLength(1)
    expect(s.text()).toContain('one#a')
    expect(s.text()).toContain('one#b')
    log.status('summary')
    expect(s.chunks[s.chunks.length - 1]).toBe('summary\n')
  })

  it("a running row's clock stops while vx is stopped (Ctrl-Z), as the task's duration does", async () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 2, concurrency: 2 })
    const a = mkNode('one#a')
    log.taskStart?.(a)
    markStopped(true)
    try {
      await Bun.sleep(1_100)
      // A redraw while still stopped: the row read the wall clock and said 1.1s.
      log.taskStart?.(mkNode('one#b'))
    } finally {
      markStopped(false)
    }
    const row = regionRows(s.chunks[s.chunks.length - 1]!).find((r) => r.includes('one#a'))
    expect(row).toBeDefined()
    expect(row).not.toMatch(/\b1\.\d+s\b/)
    log.runEnd?.()
  })

  it('CI view: status line suppressed even on a TTY', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'full', ci: true }, s)
    log.runStart?.({ total: 1 })
    log.taskStart?.(mkNode('one#build'))
    log.runEnd?.()
    expect(s.text()).not.toContain('\x1b[2K')
  })

  it('TTY broad run: worker region appears, tracks progress, and is erased before the summary', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 2, concurrency: 2 })
    // Region from the start: the live summary section, and no worker row
    // until a worker is busy.
    expect(s.text()).not.toContain('idle')
    expect(s.text()).toContain('\n  Summary')
    expect(s.text()).toContain('▱')
    const a = mkNode('one#a')
    log.taskStart?.(a)
    expect(s.chunks[s.chunks.length - 1]).toContain('one#a')
    log.taskComplete(a, mkOutcome(a, 'success'))
    const after = s.chunks[s.chunks.length - 1]!
    // A freed row is gone: no blank rows between the list and the footer.
    expect(after).not.toContain('one#a')
    expect(after).not.toContain('\n\n\n')
    expect(after).not.toContain('idle')
    // The live section speaks the summary's language as it fills in.
    expect(after).toContain('1 success')
    expect(after).toContain('1 no-cache')
    expect(after).toContain('▱')
    expect(after).toContain('  time  ')
    log.runEnd?.()
    log.runDone?.()
    log.status(' Tasks:    1 successful, 1 total')
    const text = s.text()
    // The run-end erase is permanent: the summary is written plainly
    // after the final region erase (cursor-up + ESC[J), no redraw.
    const tail = text.slice(text.lastIndexOf(CLEAR) + CLEAR.length)
    expect(tail).toBe(' Tasks:    1 successful, 1 total\n')
  })

  it('broad region: slots are stable — finishing one task never moves the others', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 4, concurrency: 2 })
    const a = mkNode('aa#x')
    const b = mkNode('bb#x')
    log.taskStart?.(a)
    log.taskStart?.(b)
    // rows[0] is the region's divider (blank off colour), [1] a blank; slots start at [2].
    let rows = regionRows(s.chunks[s.chunks.length - 1]!)
    expect(rows.slice(0, 2)).toEqual(['', ''])
    expect(rows[2]).toContain('aa#x')
    expect(rows[3]).toContain('bb#x')
    // a finishes; b must stay in row 2; c reuses row 1.
    log.taskComplete(a, mkOutcome(a, 'success'))
    const c = mkNode('cc#x')
    log.taskStart?.(c)
    rows = regionRows(s.chunks[s.chunks.length - 1]!)
    expect(rows[2]).toContain('cc#x')
    expect(rows[3]).toContain('bb#x')
    log.runEnd?.()
  })

  it('broad region: a task running beyond the slots has its own row, and takes a freed slot', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 4, concurrency: 2 })
    const nodes = ['a#x', 'b#x', 'c#x'].map((id) => mkNode(id))
    for (const n of nodes) log.taskStart?.(n)
    let last = s.chunks[s.chunks.length - 1]!
    // rows[0] is the divider, [1] a blank.
    expect(
      regionRows(last)
        .slice(2, 5)
        .map((r) => r.trim().split(/\s+/).at(-1)),
    ).toEqual(['a#x', 'b#x', 'c#x'])
    expect(last).not.toContain('more')
    log.taskComplete(nodes[0]!, mkOutcome(nodes[0]!, 'success'))
    last = s.chunks[s.chunks.length - 1]!
    expect(regionRows(last)[2]).toContain('c#x')
    log.runEnd?.()
  })

  it('broad region: every cache bucket lands in the stats line', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 4, concurrency: 1 })
    const finish = (id: string, status: TaskOutcome['status'], restored?: boolean): void => {
      const n = mkNode(id)
      log.taskStart?.(n)
      log.taskComplete(
        n,
        mkOutcome(n, status, restored === undefined ? {} : { cache: { restored } }),
      )
    }
    finish('a#x', 'cache-hit', false)
    finish('b#x', 'cache-hit', true)
    finish('c#x', 'cache-hit-remote', true)
    finish('d#x', 'failed')
    const last = s.chunks[s.chunks.length - 1]!
    expect(last).toContain('1 failed · 3 success')
    expect(last).toContain('1 no-cache · 1 up-to-date · 1 local · 1 remote')
    log.runEnd?.()
  })

  it('focused: the region stays under a requested task streaming raw output', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'focused' }, s, { forceFloorMs: 0 })
    log.runStart?.({
      total: 2,
      context: { version: '0', packageCount: 1, remoteCacheEnabled: false, runId: 'R1' },
    })
    const dep = mkNode('lib#build')
    log.taskStart?.(dep)
    expect(s.text()).toContain('lib#build')
    log.taskComplete(dep, mkOutcome(dep, 'success'))
    const req = mkNode('one#test', { requested: true })
    log.taskStart?.(req)
    // The output lands raw, then the region (its row, the summary with the
    // run's id) is drawn again below it: it was taken down for good here,
    // and the summary stayed away until the task ended.
    const before = s.chunks.length
    log.taskStdout(req, 'raw output\n')
    const after = s.chunks.slice(before)
    expect(after).toContain('raw output\n')
    const redrawn = after.slice(after.indexOf('raw output\n') + 1).join('')
    expect(redrawn).toMatch(/running no-cache +— +\d+ms( +—){3} +0 local +one#test/)
    expect(redrawn).toContain('run R1')
    log.taskComplete(req, mkOutcome(req, 'success'))
    log.runEnd?.()
    expect(s.text()).toContain('└─ one#test ── (100ms) success\n')
  })

  // 2026-10-21: a task an executor holds for a machine has no row, only
  // a count (`scheduled`); its row and clock start when a machine begins it.
  it('a task its executor holds is counted scheduled, its row starting when a machine begins it', async () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    let at: string | null = null
    log.runStart?.({
      total: 2,
      concurrency: 2,
      context: {
        version: '0',
        packageCount: 1,
        remoteCacheEnabled: false,
        whereRunning: (id) => (id === 'a#x' ? at : undefined),
      } as RunContext,
    })
    const a = mkNode('a#x')
    const row = () =>
      s
        .text()
        .split(/[\n\r]/)
        .findLast((l) => l.includes('a#x')) ?? ''
    const tasks = () =>
      s
        .text()
        .split(/[\n\r]/)
        .findLast((l) => l.includes(' total')) ?? ''
    log.taskStart?.(a)
    expect(row()).toBe('')
    expect(tasks()).toMatch(/^ +1 scheduled · 2 left · 2 total$/)
    await Bun.sleep(1100)
    at = 'small#1'
    log.taskStart?.(mkNode('b#x'))
    expect(row()).toMatch(/running no-cache +— +\d+ms( +—){3} +0 small#1 +a#x$/)
    expect(tasks()).toMatch(/^ +2 running · 2 left · 2 total$/)
    log.runEnd?.()
  })

  // `exec.interactive` on a TTY: the task writes to the terminal itself, so
  // a region repainted under it would draw over its prompt.
  it('a task handed the terminal kills the region for good and frames itself, in broad', () => {
    const view = (handed: boolean) => {
      const s = tty()
      const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, {
        forceFloorMs: 0,
        ...(handed ? { tty: true } : {}),
      })
      log.runStart?.({ total: 2 })
      const ask = mkNode('one#ask')
      ;(ask.config.exec as { interactive?: boolean }).interactive = true
      log.taskStart?.(ask)
      const before = s.chunks.length
      log.taskStderr(ask, 'vx says\n')
      const streamed = s.chunks.slice(before)
      log.taskComplete(ask, mkOutcome(ask, 'success'))
      const later = mkNode('two#build')
      const beforeLater = s.chunks.length
      log.taskStart?.(later)
      return {
        open: s.text().includes('┌─ one#ask'),
        streamed,
        closed: s.text().includes('└─ one#ask ── (100ms) success\n\n'),
        regionAfter: s.chunks.slice(beforeLater).join('').includes('two#build'),
      }
    }
    expect(view(true)).toEqual({
      open: true,
      streamed: ['vx says\n'],
      closed: true,
      regionAfter: false,
    })
    // CONTROL: no terminal handed over, so broad buffers it and keeps the region.
    expect(view(false)).toEqual({ open: false, streamed: [], closed: false, regionAfter: true })
  })

  it('group-task starts do not disturb the status line', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'focused' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1 })
    const group = mkNode('one#ci', { requested: true, group: true })
    log.taskStart?.(group)
    // Still alive: a dep starting after the group keeps drawing.
    const dep = mkNode('lib#build')
    log.taskStart?.(dep)
    expect(s.text()).toContain('lib#build')
    log.runEnd?.()
  })

  it('a failure logs a permanent failed line; its frame replays at runEnd', () => {
    const s2 = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s2, { forceFloorMs: 0 })
    log.runStart?.({ total: 2, concurrency: 1 })
    const bad = mkNode('one#boom')
    log.taskStart?.(bad)
    log.taskStderr(bad, 'kaput\n')
    log.taskComplete(bad, mkOutcome(bad, 'failed'))
    // The failed row is permanent scrollback, not a region pin.
    expect(s2.text()).toContain(
      'failed  no-cache       —   100ms     —      —       —       — local          one#boom',
    )
    expect(s2.text()).not.toContain('┌─ one#boom')
    log.runEnd?.()
    // Full frame replays after the region is gone, above the summary.
    expect(s2.text()).toContain('┌─ one#boom > failed (exit 1)')
    expect(s2.text()).toContain('kaput')
  })

  it('a ready persistent task pins as running until runEnd', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 2, concurrency: 1 })
    const dev = mkNode('web#dev', { persistent: true })
    log.taskStart?.(dev)
    // Persistent outcome arrives at READY while the child keeps
    // running — from here the pin is the visible evidence it's alive.
    log.taskComplete(dev, mkOutcome(dev, 'success'))
    // [0] is the region's divider, [1] a blank; the pin is [2].
    expect(regionRows(s.chunks[s.chunks.length - 1]!)[2]).toBe(
      '            running —              —       —     —      —       —       — local          web#dev',
    )
    log.runEnd?.()
  })

  // A server that died while the graph ran stayed pinned `running` under
  // the line naming its exit, until the run ended.
  it('a persistent task that exited on its own is no longer pinned', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 3, concurrency: 1 })
    const dev = mkNode('web#dev', { persistent: true })
    const api = mkNode('web#api', { persistent: true })
    for (const n of [dev, api]) log.taskStart?.(n)
    const gone = mkOutcome(dev, 'success')
    log.taskComplete(dev, gone)
    log.taskComplete(api, mkOutcome(api, 'success'))
    gone.serverExit = 3
    log.taskStart?.(mkNode('web#e2e'))
    const rows = regionRows(s.chunks[s.chunks.length - 1]!)
    expect(rows.filter((r) => r.startsWith('            running —'))).toEqual([
      '            running —              —       —     —      —       —       — local          web#api',
    ])
    log.runEnd?.()
  })

  it('a non-persistent success never pins', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1, concurrency: 1 })
    const ok = mkNode('one#x')
    log.taskStart?.(ok)
    log.taskComplete(ok, mkOutcome(ok, 'success'))
    const last = s.chunks[s.chunks.length - 1]!
    expect(last).not.toMatch(/ {12}running /)
    expect(last).not.toMatch(/ {12}failed /)
    log.runEnd?.()
  })

  it('rapid task events coalesce into a trailing redraw (forced floor)', async () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 30 })
    log.runStart?.({ total: 2, concurrency: 2 })
    const a = mkNode('one#a')
    log.taskStart?.(a)
    // Within the floor: the start event marks dirty, no draw yet...
    expect(s.text()).not.toContain('one#a')
    // ...and the trailing draw lands the latest state.
    await Bun.sleep(45)
    expect(s.text()).toContain('one#a')
    log.runEnd?.()
  })

  it('runEnd is idempotent', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1 })
    log.runEnd?.()
    const len = s.chunks.length
    log.runEnd?.()
    expect(s.chunks.length).toBe(len)
  })

  it('a status line after a kept server partial line starts on its own line', () => {
    // The requested server streams raw past its frame close and the summary,
    // so `vx: … exited with code` read `partialvx: web#dev exited with code 2`.
    const s = pipe()
    const log = defaultLogger(NO_COLORS, { mode: 'focused' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1, concurrency: 1 })
    const dev = mkNode('web#dev', { requested: true, persistent: true })
    log.taskStart?.(dev)
    log.taskStdout(dev, 'ready\n')
    log.taskComplete(dev, mkOutcome(dev, 'success'))
    log.runEnd?.()
    log.taskStdout(dev, 'partial')
    log.status('vx: web#dev exited with code 2')
    log.taskStdout(dev, 'next\n')
    log.status('vx: done')
    expect(s.chunks.slice(-5)).toEqual([
      'partial',
      '\n',
      'vx: web#dev exited with code 2\n',
      'next\n',
      'vx: done\n',
    ])
  })

  it('a kept server partial line prints before a later status line', () => {
    // Held for its newline, `partial` printed below the server's own
    // `exited with code` notice once settle flushed it.
    const s = pipe()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1, concurrency: 1 })
    const dev = mkNode('web#dev', { requested: true, persistent: true })
    log.taskStart?.(dev)
    log.taskStdout(dev, 'ready\n')
    log.taskComplete(dev, mkOutcome(dev, 'success'))
    log.runEnd?.()
    log.taskStdout(dev, 'line1\npartial')
    log.status('vx: web#dev exited with code 2')
    log.settle()
    expect(s.chunks.slice(-3)).toEqual([
      'web#dev │ line1\n',
      'web#dev │ partial\n',
      'vx: web#dev exited with code 2\n',
    ])
  })

  it('a kept server line that returns to column 1 keeps its id prefix', () => {
    // A dev server redraws its line with `\x1b[2K\x1b[1G` or `\r`; written
    // after the prefix, the terminal erased or overwrote the id.
    const s = pipe()
    const log = defaultLogger(NO_COLORS, { mode: 'broad' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1, concurrency: 1 })
    const dev = mkNode('web#dev', { requested: true, persistent: true })
    log.taskStart?.(dev)
    log.taskStdout(dev, 'ready\n')
    log.taskComplete(dev, mkOutcome(dev, 'success'))
    log.runEnd?.()
    const before = s.chunks.length
    log.taskStdout(dev, '\x1b[2K\x1b[1Gbuilt in 30ms\n')
    log.taskStdout(dev, '10%\r100%\n')
    log.taskStdout(dev, '\x1b[32mok\r\x1b[1mdone\x1b[0m\n')
    log.taskStdout(dev, 'crlf\r\n')
    expect(s.chunks.slice(before)).toEqual([
      'web#dev │ built in 30ms\n',
      'web#dev │ 100%\n',
      'web#dev │ \x1b[32m\x1b[1mdone\x1b[0m\n',
      'web#dev │ crlf\n',
    ])
  })
})

describe('formatStatusRegion', () => {
  const SUMMARY = ['', '─ vx ──', '  tasks   …']
  const base = {
    pinnedPersistent: [],
    nowMs: 10_000,
    summaryLines: SUMMARY,
  }
  const slot = (id: string, startedMs = 8000): WorkerSlot => ({ id, startedMs })

  // The region leads with a divider (blank off colour) and a blank line
  // separating it from the completed-task list scrolling above; it has no
  // title. A free worker adds no blank row: ten of them were ten empty
  // lines above the footer (2026-10-29).
  it('renders its divider, running rows and then the live summary verbatim, no blank rows', () => {
    const lines = formatStatusRegion({ ...base, slots: [slot('a#build'), null], size: 2 })
    expect(lines).toEqual([
      '',
      '',
      '            running miss           —   2.00s     —      —       —       0 local          a#build',
      ...SUMMARY,
    ])
  })

  // A pinned server's row and a step's row carried no `blocked` cell, so
  // their ids sat eight columns left of the header's `task` and of every
  // running task's id.
  it('every row puts its id under the header’s task column', () => {
    const lines = formatStatusRegion({
      ...base,
      pinnedPersistent: ['web#dev'],
      slots: [slot('a#build')],
      steps: [slot('vx:keys')],
      size: 1,
    })
    // The header rides the Tasks title line, past the gutter.
    const col = GUTTER + formatRunningHeader(NO).indexOf('task')
    expect(
      [lines[2]!, lines[3]!, lines[4]!].map((l) =>
        Bun.stringWidth(
          l.slice(
            0,
            l.indexOf(
              l.includes('web#dev') ? 'web#dev' : l.includes('a#build') ? 'a#build' : 'vx:keys',
            ),
          ),
        ),
      ),
    ).toEqual([col, col, col])
  })

  // The list never folds: every running task has its row, the summary below.
  it('every running task has a row, past the terminal height too', () => {
    const slots = Array.from({ length: 30 }, (_, i) => slot(`p#t${i}`))
    const lines = formatStatusRegion({ ...base, slots, size: 30 })
    expect(lines).toHaveLength(2 + 30 + SUMMARY.length)
    expect(lines.filter((l) => l.includes('more'))).toEqual([])
    expect(lines[31]).toEndWith(' p#t29')
  })

  it('a running row says where an executor runs it', () => {
    const where = (id: string) => (id === 'a#x' ? 'small#2' : undefined)
    const lines = formatStatusRegion({
      ...base,
      slots: [slot('a#x'), slot('b#x')],
      size: 8,
      where,
    })
    expect(lines.slice(0, 2)).toEqual(['', ''])
    expect(lines[2]).toMatch(/ small#2 +a#x$/)
    expect(lines[3]).toMatch(/ local +b#x$/)
    // An executor's machines are not the size: no blank rows under it.
    expect(lines.slice(4)).toEqual(SUMMARY)
  })

  it('with nothing running the list is gone, title and header too', () => {
    const lines = formatStatusRegion({
      ...base,
      slots: Array.from({ length: 10 }, () => null),
      size: 10,
    })
    expect(lines).toEqual(SUMMARY)
  })

  it('a running row counts the tasks it holds back, and the planned ones nest under it', () => {
    const lines = formatStatusRegion({
      ...base,
      slots: [slot('a#x'), slot('b#x'), null, null],
      size: 4,
      blockedBy: new Map([['a#x', 7]]),
      // c#x and d#x fill the two free rows; e#x is further ahead and not shown.
      next: [
        { id: 'c#x', by: 'b#x' },
        { id: 'd#x', by: 'a#x' },
        { id: 'e#x', by: 'a#x' },
      ],
      critical: 'a#x',
    })
    expect(lines.slice(2, 6)).toEqual([
      '            running miss           —   2.00s     —      —       —       7 local        ◆ a#x',
      '            blocked —              —       —     —      —       —       — —              └ d#x',
      '            running miss           —   2.00s     —      —       —       0 local          b#x',
      '            blocked —              —       —     —      —       —       — —              └ c#x',
    ])
    expect(lines.slice(6)).toEqual(SUMMARY)
  })

  // A running row says how long the task usually takes, in the column a
  // finished row says miss / hit, as a fixed value the elapsed time counts
  // up toward. With no history for the task it says `unknown`, from the
  // first frame (history was read only a second in, 2026-10-29).
  it('a running row shows its expected duration in the cache column', () => {
    const expected = new Map([
      ['a#x', 5200],
      ['b#x', 42_400],
      ['c#x', 125_000],
      ['d#x', 300],
    ])
    const ids = ['a#x', 'b#x', 'c#x', 'd#x', 'e#x']
    const lines = formatStatusRegion({
      ...base,
      slots: ids.map((id) => slot(id)),
      usual: (id) => expected.get(id),
    })
    expect(lines[2]).toBe(
      '            running miss       ~5.2s   2.00s     —      —       —       0 local          a#x',
    )
    expect(lines[3]).toBe(
      '            running miss        ~42s   2.00s     —      —       —       0 local          b#x',
    )
    expect(lines[4]).toBe(
      '            running miss     ~2m 05s   2.00s     —      —       —       0 local          c#x',
    )
    expect(lines[5]).toBe(
      '            running miss      ~300ms   2.00s     —      —       —       0 local          d#x',
    )
    expect(lines[6]).toBe(
      '            running miss           —   2.00s     —      —       —       0 local          e#x',
    )
    // No history to ask: an empty cell, `—` as every empty cell is.
    expect(formatStatusRegion({ ...base, slots: [slot('e#x')] })[2]).toBe(
      '            running miss           —   2.00s     —      —       —       0 local          e#x',
    )
  })

  it('an expected duration that rounds to a second prints in seconds', () => {
    const expected = new Map([['a#x', 999.6]])
    const lines = formatStatusRegion({
      ...base,
      slots: [slot('a#x')],
      usual: (id) => expected.get(id),
    })
    expect(lines[2]).toBe(
      '            running miss       ~1.0s   2.00s     —      —       —       0 local          a#x',
    )
  })

  it('long ids are shown in full (never truncated — name is the last column)', () => {
    const long = '@scope/very-long-package-name-here#build-something-long'
    const lines = formatStatusRegion({ ...base, slots: [slot(long)] })
    expect(lines[2]).toContain(long)
    expect(lines[2]).not.toContain('…')
  })

  it('pinned persistent tasks render above the worker rows', () => {
    const lines = formatStatusRegion({
      ...base,
      pinnedPersistent: ['web#dev', 'api#dev'],
      slots: [null],
      size: 1,
    })
    expect(lines).toEqual([
      '',
      '',
      '            running —              —       —     —      —       —       — local          web#dev',
      '            running —              —       —     —      —       —       — local          api#dev',
      ...SUMMARY,
    ])
  })

  it('persistent pins keep ids identity-colored, never status-colored', () => {
    const lines = formatStatusRegion(
      { ...base, pinnedPersistent: ['web#dev'], slots: [null] },
      { enabled: true },
    )
    expect(lines[2]).toContain('running')
    expect(lines[2]).toContain('\x1b[')
  })

  it('a nested row aligns its status under the running rows’ status column', () => {
    const lines = formatStatusRegion({
      pinnedPersistent: [],
      slots: [{ id: 'a#build', startedMs: 0 }, null],
      size: 2,
      next: [{ id: 'b#build', by: 'a#build' }],
      nowMs: 1000,
      summaryLines: [],
    })
    const at = (l: string, word: string) => Bun.stringWidth(l.slice(0, l.indexOf(word)))
    expect(at(lines[2]!, 'running')).toBe(at(lines[3]!, 'blocked'))
  })

  it('a slot whose start is in the FUTURE renders zero, never a negative age', () => {
    // The slot clock and the region clock are read at different moments,
    // and a slot stamped a millisecond after the region's `nowMs` would
    // otherwise render a negative duration in the elapsed column.
    const lines = formatStatusRegion({
      pinnedPersistent: [],
      slots: [{ id: 'a#build', startedMs: 5_000 }],
      nowMs: 1_000,
      summaryLines: [],
    })
    expect(lines[2]).toMatch(/ 0ms /)
    expect(lines[2]).not.toMatch(/-\d/)
    // CONTROL: an ordinary elapsed still renders.
    const ok = formatStatusRegion({
      pinnedPersistent: [],
      slots: [{ id: 'a#build', startedMs: 0 }],
      nowMs: 2_500,
      summaryLines: [],
    })
    expect(ok[2]).toContain('2.50s')
  })

  it('formatFailureLine: red failed + miss + exec time + id (no exit code)', () => {
    expect(formatFailureLine('a#build', 100)).toBe(
      '            failed  miss           —   100ms     —      —       —       — —              a#build',
    )
    const colored = formatFailureLine('a#build', 100, { enabled: true })
    expect(colored).toContain('\x1b[38;2;239;68;68mfailed\x1b[0m')
    expect(colored).toContain('\x1b[')
  })
})

describe('createOutputWriter region mechanics', () => {
  it('multi-line redraw moves to the region top and clears to screen end', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['l1', 'l2', 'l3'], { force: true })
    expect(s.chunks.at(-1)).toBe(`${CLEAR}l1\nl2\nl3`)
    w.setRegion(['x1', 'x2', 'x3'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rx1\nx2\nx3')
  })

  it('a foreign write erases the whole region, prints, then redraws', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['l1', 'l2'], { force: true })
    const before = s.writes.length
    w.write('content\n')
    expect(s.writes.slice(before)).toEqual([`\r\x1b[J\x1b[A\x1b[2K\rcontent\n${CLEAR}l1\nl2`])
  })

  it('variable region height: erase always uses the previously drawn height', () => {
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['l1', 'l2'], { force: true })
    expect(s.writes.at(-1)).toBe(`${CLEAR}l1\nl2`)
    // Grow 2 → 4: erase moves up 1 (old height 2), draws 4 lines.
    w.setRegion(['g1', 'g2', 'g3', 'g4'], { force: true })
    expect(s.writes.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\rg1\ng2\ng3\ng4')
    // Shrink 4 → 1: erase moves up 3 (old height 4), draws 1 line.
    w.setRegion(['solo'], { force: true })
    expect(s.writes.at(-1)).toBe('\r\x1b[2A\x1b[J\x1b[A\x1b[2K\rsolo')
    // A foreign write after the shrink erases exactly the 1-line region.
    w.write('content\n')
    expect(s.writes.at(-1)).toBe(`${CLEAR}content\n${CLEAR}solo`)
  })

  it('clearStatus erases the region permanently', () => {
    const s = tty()
    const w = createOutputWriter(s)
    w.setRegion(['l1', 'l2'], { force: true })
    w.clearStatus()
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\r')
    w.setRegion(['again'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\r')
  })
})

// The erase has to move up as many rows as the region actually OCCUPIES.
// The terminal wraps any line wider than the viewport, so a region of N
// logical lines can cover more than N rows; erasing by the logical count
// leaves the top of the region on screen, and because every redraw is short
// by the same amount the residue accumulates for the whole run (measured on
// a real pty: ~10 junk rows/second). Both triggers are ordinary — a terminal
// under the summary's fixed 62 columns, or a task id long enough to overflow
// a worker row at the user's width.
describe('createOutputWriter region erase accounts for wrapped rows', () => {
  const ttyW = (columns: number): StatusStream & { chunks: string[]; text(): string } => ({
    ...tty(),
    columns,
  })

  it('erases by PHYSICAL rows when region lines wrap', () => {
    const s = ttyW(10)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // 3 logical lines; the middle one is 25 cols wide → 3 rows on a
    // 10-column terminal. 1 + 3 + 1 = 5 physical rows.
    w.setRegion(['l1', 'x'.repeat(25), 'l3'], { force: true })
    w.setRegion(['n1', 'n2'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[3A\x1b[J\x1b[A\x1b[2K\rn1\nn2')
  })

  // A narrow terminal's task row puts its name on a line under it: one
  // region entry of two lines, which erased as one and left a row behind.
  it('erases each line of an entry that holds a newline', () => {
    const s = ttyW(10)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['row\n  name', 'l2'], { force: true })
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rn1')
  })

  it('a single logical line that wraps still uses the cursor-up erase', () => {
    const s = ttyW(10)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // One line, 25 cols → 3 rows. The legacy single-line ESC[2K\r would
    // erase only the last of them.
    w.setRegion(['y'.repeat(25)], { force: true })
    w.setRegion(['short'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rshort')
  })

  it('a foreign write erases every wrapped row before printing', () => {
    const s = ttyW(10)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['a'.repeat(15), 'b'], { force: true })
    const before = s.chunks.length
    w.write('content\n')
    // 2 rows + 1 row = 3 physical rows → up 2.
    expect(s.chunks[before]).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\r')
  })

  it('measures VISIBLE width: ANSI colour never counts as columns', () => {
    const s = ttyW(10)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // 8 visible columns wrapped in colour escapes — must NOT read as wrapped.
    w.setRegion([`\x1b[31m${'z'.repeat(8)}\x1b[0m`, 'l2'], { force: true })
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\rn1')
  })

  it('picks up a mid-run resize: width is read per draw', () => {
    const s = ttyW(40)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    const region = ['q'.repeat(30), 'l2']
    w.setRegion(region, { force: true })
    // 30 cols fits in 40 → 2 physical rows → up 1.
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\rn1')
    // The user drags the split narrower; process.stdout.columns follows.
    s.columns = 10
    w.setRegion(region, { force: true })
    w.setRegion(['n2'], { force: true })
    // 30 cols now wraps to 3 rows → 4 physical rows → up 3.
    expect(s.chunks.at(-1)).toBe('\r\x1b[2A\x1b[J\x1b[A\x1b[2K\rn2')
  })

  it('a resize erases each line at the fewer of its rows then and now', () => {
    // Terminals differ on a resize: VTE rewraps every row, xterm.js all but
    // the cursor's, xterm and screen none. Counting at the new width erased
    // a log line above the region where a row did not rewrap (a 100 → 50
    // resize ate `1.8MB local p/a#fail` in xterm.js). A row short leaves a
    // stale row once; a row long destroys output on every terminal.
    const s = ttyW(40)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // Narrowed: 1 row then, 3 now → each counts 1: up 1.
    w.setRegion(['q'.repeat(30), 'r'.repeat(30)], { force: true })
    s.columns = 10
    w.setRegion(['n'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\rn')
    // Widened: 3 rows then, 1 now → 1 each: the single-line erase.
    w.setRegion(['w'.repeat(25)], { force: true })
    s.columns = 40
    w.setRegion(['m'], { force: true })
    expect(s.chunks.at(-1)).toBe('\x1b[2K\rm')
    // CONTROL: no resize, the rows as drawn.
    w.setRegion(['z'.repeat(90), 'y'], { force: true })
    w.setRegion(['k'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[2A\x1b[J\x1b[A\x1b[2K\rk')
  })

  // Cursor-up stops at the top of the screen: rows that scrolled into the
  // scrollback cannot be erased. A region taller than the terminal left its
  // top behind on every redraw, so each tick stacked a new block (VS Code's
  // short panel, 2026-10-14). The region is cut to fit.
  it('a region taller than the terminal is cut to fit, so the erase reaches its top', () => {
    const s: StatusStream & { chunks: string[]; text(): string } = { ...ttyW(40), rows: 5 }
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    const tall = Array.from({ length: 10 }, (_, i) => `row${i}`)
    w.setRegion(tall, { force: true })
    expect(s.chunks.at(-1)).toBe('\x1b[2K\rrow0\nrow1\nrow2\nrow3')
    w.setRegion(['top', ...tall], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[2A\x1b[J\x1b[A\x1b[2K\rtop\nrow0\nrow1\nrow2')
  })

  it('the cut counts wrapped rows, and a resize is read per draw', () => {
    const s: StatusStream & { chunks: string[]; text(): string } = { ...ttyW(10), rows: 4 }
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // 25 cols at 10 wide is 3 rows: with 3 rows to spare, only it fits.
    w.setRegion(['x'.repeat(25), 'b', 'c'], { force: true })
    expect(s.chunks.at(-1)).toBe(`\x1b[2K\r${'x'.repeat(25)}`)
    s.rows = 30
    w.setRegion(['x'.repeat(25), 'b', 'c'], { force: true })
    expect(s.chunks.at(-1)).toBe(`\r\x1b[1A\x1b[J\x1b[A\x1b[2K\r${'x'.repeat(25)}\nb\nc`)
  })

  it('unknown width (no TTY columns) keeps the logical-line erase', () => {
    // A deliberate residual, not a guarantee: with no width there is nothing
    // to compute wrapping FROM, so a wrapped line under-erases exactly as it
    // did before regionRows existed. Guessing a width is worse — `ESC[J`
    // clears to end of SCREEN, so over-erasing destroys output ABOVE the
    // region rather than leaving junk below it. Only reachable on a TTY whose
    // winsize ioctl fails; a non-TTY disables the region outright. Every other
    // test in this file relies on this fallback.
    const s = tty()
    expect(s.columns).toBeUndefined()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['a'.repeat(500), 'b'], { force: true })
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[J\x1b[A\x1b[2K\rn1')
  })

  it('nothing paints after clearStatus, even with a trailing draw pending', async () => {
    // The force floor coalesces a burst into ONE trailing draw at expiry, and
    // that timer outlives the call that armed it. A draw landing after
    // clearStatus would repaint the region BELOW the final summary, where
    // nothing will ever erase it again.
    //
    // Two things stop that and only one is load-bearing: clearStatus cancels
    // the timer, AND the callback refuses once `dead` is set. Removing the
    // cancel alone kills nothing — verified by mutation — so this pins the
    // OUTCOME rather than either mechanism, and the cancel stands as
    // defence-in-depth.
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 40 })
    w.setRegion(['first'], { force: true })
    w.setRegion(['second'], { force: true })
    w.clearStatus()
    const afterClear = s.chunks.length
    await Bun.sleep(90)
    expect(s.chunks.length).toBe(afterClear)
    expect(s.text()).not.toContain('second')
  })

  it('holds the redraw while output sits mid-line, then paints on the next full line', () => {
    // Focused streaming can end a chunk without a newline. Redrawing there
    // would wipe the partial line the task just wrote, so the writer waits for
    // column 0 — and must not simply DROP the pending state either.
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.write('partial')
    w.setRegion(['pending'], { force: true })
    expect(s.text()).not.toContain('pending')
    w.write(' done\n')
    expect(s.text()).toContain('pending')
  })

  it('an empty write does not clear the at-line-start state', () => {
    // `atLineStart` tracks the last NON-empty chunk: a zero-length write moves
    // no cursor, so treating it as a line ending would redraw over a partial
    // line — the exact case the guard above exists for.
    const s = tty()
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    // Start AT line start — that is the only state an empty write could
    // wrongly clear. Asserting from mid-line proves nothing, because
    // `''.endsWith('\n')` is false either way.
    w.write('line\n')
    w.write('')
    w.setRegion(['pending'], { force: true })
    expect(s.text()).toContain('pending')
  })

  it('a region that fits is byte-identical to the width-unaware erase', () => {
    const s = ttyW(200)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['l1', 'l2', 'l3'], { force: true })
    w.setRegion(['x1', 'x2', 'x3'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rx1\nx2\nx3')
  })

  it('focused replay pin: a requested cache hit streams its stored stdout raw', () => {
    const s = tty()
    const log = defaultLogger(NO_COLORS, { mode: 'focused' }, s, { forceFloorMs: 0 })
    log.runStart?.({ total: 1, concurrency: 1 })
    const req = mkNode('one#build', { requested: true })
    log.taskStart?.(req)
    // The orchestrator replays hit.stdout through taskStdout for every
    // hit kind — up-to-date included (execute-task.ts replay is
    // unconditional). The logger must pass it through verbatim.
    log.taskStdout(req, 'replayed build output\n')
    log.taskComplete(req, mkOutcome(req, 'cache-hit', { cache: { restored: false } }))
    log.runEnd?.()
    expect(s.text()).toContain('┌─ one#build > $ noop')
    expect(s.text()).toContain('replayed build output\n')
    // Full frame even for an up-to-date hit (owner rule).
    expect(s.text()).toContain('└─ one#build ── (100ms) up-to-date')
  })

  it('a width of ZERO falls back to the logical count, like an absent one', () => {
    // A TTY whose winsize reports 0 is the same "unknown width" case as one
    // that reports nothing: dividing by it yields Infinity rows and an
    // erase of `ESC[InfinityA`, which is not an escape at all. The
    // documented fallback — a known residual, never a garbage sequence —
    // has to cover both spellings.
    const s = ttyW(0)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['l1', 'l2', 'l3'], { force: true })
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rn1')
  })

  it('an EMPTY line still occupies a row', () => {
    // Every region this file renders starts with a blank line — the
    // separator between the live region and the list scrolling above it.
    // Its width is 0, and a plain `ceil(0 / cols)` is 0 rows, so the erase
    // would come up one row short of every region vx actually draws.
    const s = ttyW(80)
    const w = createOutputWriter(s, { forceFloorMs: 0 })
    w.setRegion(['', 'l1', 'l2'], { force: true })
    w.setRegion(['n1'], { force: true })
    expect(s.chunks.at(-1)).toBe('\r\x1b[1A\x1b[J\x1b[A\x1b[2K\rn1')
  })
})

// 2026-10-14: the task log always opens with one empty line before its
// first row, on a terminal and off one, whatever the view.
describe('the task log opens with one blank line', () => {
  const firstRow = (chunks: readonly string[], id: string): string | undefined =>
    chunks.find((c) => c.includes(id) && !c.startsWith('\x1b') && !c.startsWith('\r'))
  for (const mode of ['broad', 'full', 'focused', 'errors-only'] as const) {
    for (const [name, mk] of [
      ['a pipe', pipe],
      ['a TTY', tty],
    ] as const) {
      it(`${mode}, ${name}`, () => {
        const s = mk()
        const log = defaultLogger(NO_COLORS, { mode }, s, { forceFloorMs: 0 })
        // Focused shows the requested tasks.
        log.runStart?.({ total: 2, requestedCount: 2 })
        const a = mkNode('one#a', { requested: true })
        const b = mkNode('one#b', { requested: true })
        // A note vx prints before any task row is no task row.
        log.status('[vx] a note')
        log.taskStart?.(a)
        log.taskStdout(a, 'out\n')
        log.taskComplete(a, mkOutcome(a, mode === 'errors-only' ? 'failed' : 'success'))
        log.taskStart?.(b)
        log.taskComplete(b, mkOutcome(b, 'success'))
        log.runEnd?.()
        // On a terminal the list's title is its first row. The live region (its
        // divider, rows and live Summary) is redrawn below the log, never in it.
        const first = s.chunks.find(
          (c) =>
            (c.includes('one#a') || c.includes('  Tasks ')) &&
            !c.includes('  Summary') &&
            !c.startsWith('\x1b') &&
            !c.startsWith('\r'),
        )
        expect(first).toBeDefined()
        expect(first!.startsWith('\n')).toBe(true)
        expect(first!.startsWith('\n\n')).toBe(false)
        // Once: the second row has no blank of its own.
        if (mode === 'broad') expect(firstRow(s.chunks, 'one#b')!.startsWith('\n')).toBe(false)
      })
    }
  }
})

// On a colour terminal hash-only's lines were bare white: the only lines of
// the run with no colour. Plain, the bytes are what they were.
describe('--output-logs hash-only', () => {
  const line = (enabled: boolean): string => {
    const s = pipe()
    const log = defaultLogger({ enabled }, { mode: 'hash-only' }, s)
    const n = mkNode('app#build')
    log.taskComplete(n, mkOutcome(n, 'failed'))
    return s.text().trim()
  }
  it('paints the word in its outcome colour and the key dim', () => {
    expect(line(false)).toBe('failed app#build abcdef0123456789')
    const painted = line(true)
    expect(painted).toStartWith('\x1b[38;2;239;68;68mfailed\x1b[0m ')
    expect(painted).toEndWith('\x1b[2mabcdef0123456789\x1b[0m')
  })
})

// The header blended into the rows under it (bold, in the rows' own hues),
// and the live list's header named the results' columns over rows that hold
// other values: `cache` over the usual time. Each list has its own header,
// dim, riding its section's title line past the gutter (2026-11-06), so a
// header's column plus the gutter is its rows' column.
describe('list headers', () => {
  const ON = { enabled: true }
  /** A header as its title line places it: past the gutter, over its rows. */
  const over = (head: string): string => ' '.repeat(GUTTER) + head

  it('the running list names its own columns: time, usual, status, cache, blocks', () => {
    const lines = formatStatusRegion({
      pinnedPersistent: [],
      nowMs: 10_000,
      summaryLines: [],
      slots: [{ id: 'a#build', startedMs: 8000 }],
      size: 1,
      usual: () => 18_000,
      blockedBy: new Map([['a#build', 1]]),
    })
    expect(lines.slice(1, 3)).toEqual([
      '',
      '            running miss        ~18s   2.00s     —      —       —       1 local          a#build',
    ])
    expect(formatRunningHeader()).toBe(
      'status  cache      usual    time   cpu    mem outputs  blocks worker         task',
    )
    const head = over(formatRunningHeader())
    const row = lines[2]!
    expect(['status', 'cache', 'worker', 'task'].map((w) => head.indexOf(w))).toEqual(
      ['running', 'miss', 'local', 'a#build'].map((w) => row.indexOf(w)),
    )
    // `usual` and `blocks` are right-aligned over their values.
    expect(head.indexOf('usual') + 'usual'.length).toBe(row.indexOf('~18s') + 4)
    expect(head.indexOf('blocks') + 'blocks'.length).toBe(row.indexOf('1 local') + 1)
  })

  // An executed row says how far it ran from its usual time: red slower,
  // green faster past a fifth either way, dim within; unknown with no history.
  it('a results row shows ±usual, coloured only outside a fifth of the usual time', () => {
    const n = {
      id: 'p#a',
      projectName: 'p',
      taskName: 'a',
      config: { exec: { command: 'x' } },
    } as unknown as TaskNode
    const row = (ms: number, usual?: number | null, c = NO): string =>
      formatTaskExecutedLine(
        n,
        { node: n, status: 'success', exitCode: 0, durationMs: ms },
        c,
        false,
        0,
        usual,
      )
    const head = over(formatListHeader())
    expect(row(8000, 2000)).toContain('success no-cache  +6.00s   8.00s ')
    expect(head.indexOf('±usual') + 6).toBe(row(8000, 2000).indexOf('+6.00s') + 6)
    expect(row(600, 2000)).toContain('success no-cache  \u22121.40s   600ms ')
    // Within a fifth of the usual it still shows, dim: a blank read as no usual at all.
    expect(row(2300, 2000)).toContain('success no-cache  +300ms   2.30s ')
    expect(row(2300, 2000, ON)).toContain('\x1b[2m+300ms')
    // No history for the task: `unknown`, from the first row on.
    expect(row(8000, null)).toContain('success no-cache       —   8.00s ')
    // No history to ask (an embedder's logger): an empty cell, `—` as every one is.
    expect(row(8000)).toContain('success no-cache       —   8.00s ')
    expect(row(8000, 2000, ON)).toContain('239;68;68m+6.00s')
    expect(row(600, 2000, ON)).toContain('34;197;94m\u22121.40s')
  })

  // The results list counts, as the live list does, every task downstream
  // of each row's task: what its result held back or let go.
  it('a results row carries its blocks count under the header', () => {
    const n = {
      id: 'p#a',
      projectName: 'p',
      taskName: 'a',
      config: { exec: { command: 'x' } },
    } as unknown as TaskNode
    const head = over(formatListHeader())
    const row = formatTaskExecutedLine(
      n,
      { node: n, status: 'success', exitCode: 0, durationMs: 65 },
      NO,
      false,
      3,
    )
    expect(row).toEndWith(
      ' no-cache       —    65ms     —      —       —       3 local          p#a',
    )
    expect(head.indexOf('blocks') + 'blocks'.length).toBe(row.indexOf('3 local') + 1)
    expect(head.indexOf('task')).toBe(row.indexOf('p#a'))
    expect(head.indexOf('status')).toBe(row.indexOf('success'))
  })

  // An 80-column terminal wrapped every row and the header: the grid gives up
  // blocks, outputs, worker, cpu, mem and usual, in that order, until a name
  // has room. Off a terminal (no width) it keeps every column.
  it('a narrow terminal drops columns so a row fits, each still under its header', () => {
    const n = {
      id: 'web#build',
      projectName: 'web',
      taskName: 'build',
      config: { exec: { command: 'x' } },
    } as unknown as TaskNode
    const at = (columns: number) => ({ enabled: false, columns })
    const row = (c: { enabled: boolean; columns?: number }): string =>
      formatTaskExecutedLine(
        n,
        {
          node: n,
          status: 'success',
          exitCode: 0,
          durationMs: 1500,
          usage: { cpuMs: 750, peakRssBytes: 4 * 1024 * 1024 },
        },
        c,
        false,
        2,
        1400,
      )
    expect(formatListHeader(at(140))).toBe(formatListHeader(NO))
    expect(row(at(140))).toBe(row(NO))
    expect(formatListHeader(at(80))).toBe('status  cache     \u00b1usual    time    mem   task')
    expect(row(at(80))).toBe('            success no-cache  +100ms   1.50s  4.0MB   web#build')
    expect(formatListHeader(at(60))).toBe('status  cache       time   task')
    expect(row(at(60))).toBe('            success no-cache   1.50s   web#build')
    for (const columns of [40, 60, 80, 100, 120]) {
      const head = over(formatListHeader(at(columns)))
      const [r, under] = row(at(columns)).split('\n') as [string, string | undefined]
      // At 40 the name has no room beside the row: it goes under it.
      if (columns === 40) expect(under).toBe('            web#build')
      else expect(head.indexOf('task')).toBe(r.lastIndexOf(' ') + 1)
      expect(head.indexOf('time') + 4).toBe(r.indexOf('1.50s') + 5)
      expect(Bun.stringWidth(r)).toBeLessThanOrEqual(columns)
    }
  })

  // Every cell the grid holds, under its own header word: the
  // average cores and peak memory a run spent, what it wrote, the worker.
  it('a results row fills each column under its header', () => {
    const n = {
      id: 'p#a',
      projectName: 'p',
      taskName: 'a',
      config: { exec: { command: 'x' }, cache: true },
    } as unknown as TaskNode
    const MB = 1024 * 1024
    const row = formatTaskExecutedLine(
      n,
      {
        node: n,
        status: 'success',
        exitCode: 0,
        durationMs: 24_000,
        timing: { queuedMs: 1200 },
        usage: { cpuMs: 57_600, peakRssBytes: 1.1 * 1024 * MB },
        cache: { outputBytes: 12 * MB },
        placement: { where: 'linux-arm-runner-3' },
      },
      NO,
      false,
      14,
    )
    const head = over(formatListHeader())
    const under = (word: string, value: string): void =>
      expect(head.indexOf(word) + word.length).toBe(row.indexOf(value) + value.length)
    expect(head).not.toContain('waited')
    expect(row).not.toContain('1.20s')
    under('cpu', '240%')
    under('mem', '1.1GB')
    under('outputs', '12MB')
    // Below 10 MB a size keeps one decimal: 1.2 MB is not 1MB.
    expect(formatSize(1.2 * MB)).toBe('1.2MB')
    expect(formatSize(340 * 1024)).toBe('340KB')
    // A size just under a tier prints in the next one, never a column wider.
    expect(formatSize(MB - 100)).toBe('1.0MB')
    expect(formatSize(999.6 * MB)).toBe('1.0GB')
    expect(formatSize(9.97 * 1024 * MB)).toBe('10GB')
    expect(formatSize(9.96 * MB)).toBe('10MB')
    under('blocks', '14')
    expect(head.indexOf('worker')).toBe(row.indexOf('linux-arm-r\u2026'))
    expect(head.indexOf('task')).toBe(row.indexOf('p#a'))
    // A hit spent no CPU here and wrote nothing new; its outputs are what it restored.
    const hit = formatTaskHitLine(
      n,
      {
        node: n,
        status: 'cache-hit',
        exitCode: 0,
        durationMs: 12,
        cache: { restored: true, outputBytes: 900 },
      },
      NO,
      false,
      0,
    )
    expect(hit).toContain(' success local ')
    expect(hit).not.toContain('%')
    expect(head.indexOf('outputs') + 7).toBe(hit.indexOf('900B') + 4)
  })

  it('each header is dim, on a title line underlined across the whole line, gaps included', () => {
    const UNDER = '\x1b[4m\x1b[58;2;110;118;129m'
    /** Every run of the line under the rule's underline: it opens it, and each reset reopens it. */
    const underlinedThrough = (line: string): boolean =>
      line.startsWith(UNDER) &&
      line.endsWith('\x1b[0m') &&
      line
        .slice(0, -4)
        .split('\x1b[0m')
        .slice(1)
        .every((run) => run.startsWith(UNDER))
    const live = formatStatusRegion(
      {
        pinnedPersistent: [],
        nowMs: 1,
        summaryLines: [],
        slots: [{ id: 'a#b', startedMs: 0 }],
        size: 1,
      },
      ON,
    )
    // The live list has no title: a divider, the underline alone from the
    // grid's first column to the title lines' end, then a blank line.
    expect(live[0]).toStartWith(' '.repeat(GUTTER) + UNDER)
    expect(underlinedThrough(live[0]!.slice(GUTTER))).toBe(true)
    expect(Bun.stripANSI(live[0]!)).toBe(' '.repeat(120))
    expect(live[1]).toBe('')
    // No blank line between the divider's blank and the first row.
    expect(Bun.stripANSI(live[2]!)).toMatch(/ a#b$/)
    expect(formatRunningHeader(ON)).toBe(
      '\x1b[2mstatus  cache      usual    time   cpu    mem outputs  blocks worker         task\x1b[0m',
    )
    expect(formatListHeader(ON)).toBe(
      '\x1b[2mstatus  cache     ±usual    time   cpu    mem outputs  blocks worker         task\x1b[0m',
    )
    // The Tasks title carries the header past the gutter, the title bold in
    // the summary's violet, the whole line one underline to its end.
    const title = panelTop('Tasks', ON, undefined, undefined, formatListHeader(ON))
    expect(title).toContain('\x1b[1m\x1b[38;2;167;139;250mTasks\x1b[0m')
    expect(title).toContain(formatListHeader(ON))
    expect(underlinedThrough(title)).toBe(true)
    expect(Bun.stripANSI(title)).toBe(
      over(Bun.stripANSI(formatListHeader(ON)))
        .replace(/^ {7}/, '  Tasks')
        .padEnd(120),
    )
    // Off colour the same words, unmarked and trimmed.
    expect(panelTop('Tasks', NO, undefined, undefined, formatListHeader(NO))).toBe(
      over(formatListHeader(NO)).replace(/^ {7}/, '  Tasks'),
    )
  })
})

// A cursor hidden while a run draws stays hidden when the run is killed
// mid-draw. vx never hides it, so no exit path has to show it again.
it('no source in core hides the cursor', async () => {
  const src = path.join(import.meta.dir, '..', 'src')
  const hiding: string[] = []
  for (const f of new Bun.Glob('**/*.ts').scanSync(src)) {
    if (/\?25l/.test(await Bun.file(path.join(src, f)).text())) hiding.push(f)
  }
  expect(hiding).toEqual([])
})
