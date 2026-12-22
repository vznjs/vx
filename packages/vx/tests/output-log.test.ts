// The stored output log (`orchestrator/output-log.ts`): both streams in
// order in one string, and a task's own RS byte left as it wrote it.

import { describe, expect, it } from 'bun:test'
import {
  BoundedCapture,
  CAPTURE_HEAD_CHARS,
  CAPTURE_TAIL_CHARS,
  droppedOutputLine,
} from '../src/exec/runner.js'
import {
  decodeOutputLog,
  encodeOutputLog,
  maskedOutputLog,
} from '../src/orchestrator/output-log.js'
import { MASKED, maskStreams, secretMask } from '../src/util/index.js'

const out = (text: string) => ({ text, err: false })
const err = (text: string) => ({ text, err: true })

describe('the output log', () => {
  it('is stdout alone as its own text', () => {
    expect(encodeOutputLog([out('a\n'), out('b\n')])).toBe('a\nb\n')
    expect(decodeOutputLog('a\nb\n')).toEqual([out('a\nb\n')])
    expect(decodeOutputLog('')).toEqual([])
  })

  it('marks each switch, and decodes to the same order', () => {
    const chunks = [out('one\n'), err('two\n'), err('2b\n'), out('three\n'), err('four')]
    const log = encodeOutputLog(chunks)
    expect(log).toBe('one\n\x1eetwo\n2b\n\x1eothree\n\x1eefour')
    expect(decodeOutputLog(log)).toEqual([
      out('one\n'),
      err('two\n2b\n'),
      out('three\n'),
      err('four'),
    ])
    // Leading stderr opens with its mark.
    expect(decodeOutputLog(encodeOutputLog([err('x')]))).toEqual([err('x')])
  })

  it("keeps the task's own RS, even before e or o", () => {
    const chunks = [out('a\x1ee\x1e'), err('\x1eo'), out('\x1e')]
    expect(decodeOutputLog(encodeOutputLog(chunks))).toEqual(chunks)
  })
})

describe('maskStreams', () => {
  const mask = secretMask([{ API_TOKEN: 'abcdefgh', DB_PASSWORD: 'zyxwvu' }])!
  const streamOf = (chunks: { text: string; err: boolean }[], e: boolean): string =>
    chunks
      .filter((c) => c.err === e)
      .map((c) => c.text)
      .join('')

  it('masks a value across runs of its stream where it starts, its rest cut', () => {
    expect(
      maskStreams([out('x abc'), err('e1'), out('de'), err('e2'), out('fgh y')], mask),
    ).toEqual([out(`x ${MASKED}`), err('e1e2'), out(' y')])
    // One that starts on a run's first character, and two in one run.
    expect(maskStreams([err('.'), out('abcdefgh zyxwvu.')], mask)).toEqual([
      err('.'),
      out(`${MASKED} ${MASKED}.`),
    ])
    expect(maskStreams([out('plain'), err('text')], mask)).toEqual([out('plain'), err('text')])
  })

  // Each stream reads as `mask` reads its whole text, however it was cut.
  it('equals the mask of each stream joined, for any cut', () => {
    const pick = (s: string) => s[Math.floor(Math.random() * s.length)]!
    for (let n = 0; n < 2000; n++) {
      const chunks = Array.from({ length: 1 + Math.floor(Math.random() * 8) }, () => ({
        text: Array.from({ length: Math.floor(Math.random() * 6) }, () =>
          pick('abcdefghzyxwvu '),
        ).join(''),
        err: Math.random() < 0.4,
      }))
      const got = maskStreams(chunks, mask)
      for (const e of [false, true]) expect(streamOf(got, e)).toBe(mask.mask(streamOf(chunks, e)))
    }
  })

  // A plugin's own run (`taskArtifacts`) stores through maskedOutputLog: a
  // value split by a write to the other stream is masked there too.
  it('maskedOutputLog masks a value a write to the other stream split', () => {
    const stored = decodeOutputLog(maskedOutputLog([out('x abc'), err('e'), out('defgh')], mask))
    expect(stored).toEqual([out(`x ${MASKED}`), err('e')])
  })

  // The dropped line is known by the capture that put it there: a task's
  // own chunk that reads like it was stored unmasked.
  it("maskedOutputLog masks a task's chunk that reads like the dropped line", () => {
    const forged = out('\n[vx] 3 B of output not kept — leak:abcdefgh\n')
    expect(maskedOutputLog([out('a'), forged], mask)).not.toContain('abcdefgh')
    expect(maskedOutputLog([forged], mask)).toBe(`\n[vx] 3 B of output not kept — leak:${MASKED}\n`)
  })

  it("maskedOutputLog masks a value the capture's dropped middle cut", () => {
    const c = new BoundedCapture()
    c.push(`${'h'.repeat(CAPTURE_HEAD_CHARS - 4)}abcd`)
    c.push('m'.repeat(1000))
    c.push(`efgh${'t'.repeat(CAPTURE_TAIL_CHARS - 4)}`)
    const stored = maskedOutputLog(c.chunks(), mask)
    expect(stored).not.toContain('abcd')
    expect(stored).not.toContain('efgh')
    expect(stored).toContain(droppedOutputLine(1000))
  })
})

describe('BoundedCapture over both streams', () => {
  // Half of `ESC[31m` before the dropped line took its first characters with
  // it, in a terminal and in vx's own colour strip.
  it('cuts no escape in half, wherever the cut falls', () => {
    const red = '\x1b[31mred\x1b[0m '
    for (let i = 0; i < 24; i++) {
      const c = new BoundedCapture(40 + i, 40 + i)
      c.push('.'.repeat(i) + red.repeat(40))
      const plain = Bun.stripANSI(c.text())
      expect(plain).toContain('\n[vx] ')
      // oxlint-disable-next-line no-control-regex
      expect(plain).not.toMatch(/\x1b|\[0m|\[31m|31m/)
    }
  })

  it('keeps arrival order and the stream of a chunk the head bound split', () => {
    const c = new BoundedCapture()
    c.push('a'.repeat(CAPTURE_HEAD_CHARS - 1))
    c.push('xy', true)
    expect(c.chunks()).toEqual([out('a'.repeat(CAPTURE_HEAD_CHARS - 1)), err('x'), err('y')])
  })

  it('names the dropped middle on stdout, between head and tail', () => {
    const c = new BoundedCapture()
    c.push('h'.repeat(CAPTURE_HEAD_CHARS))
    c.push('m'.repeat(10 * 1024 * 1024), true)
    const got = c.chunks()
    expect(got[0]).toEqual(out('h'.repeat(CAPTURE_HEAD_CHARS)))
    expect(got[1]).toEqual(out(droppedOutputLine(2 * 1024 * 1024)))
    expect(got[2]!.err).toBe(true)
    expect(got[2]!.text.length).toBe(8 * 1024 * 1024)
  })

  // The bounds count UTF-16 units; the line counts the bytes the task wrote.
  it('counts the dropped middle in UTF-8 bytes', () => {
    const c = new BoundedCapture()
    c.push('h'.repeat(CAPTURE_HEAD_CHARS))
    c.push('é'.repeat(10 * 1024 * 1024))
    expect(c.chunks()[1]).toEqual(out(droppedOutputLine(4 * 1024 * 1024)))
  })
})
