// An exit of 128 + n is a shell's word for a death by signal n, but only for
// a signal that ends a process: 145 (SIGCHLD) and 150 are numbers a command chose.
import { constants } from 'node:os'
import { expect, it } from 'bun:test'
import { exitSignal } from '../src/exec/runner.js'

it('names a signal that kills, and none that does not', () => {
  const of = (name: 'SIGKILL' | 'SIGTERM' | 'SIGCHLD' | 'SIGCONT' | 'SIGWINCH' | 'SIGTTOU') =>
    exitSignal(128 + constants.signals[name])
  expect(of('SIGKILL')).toBe('SIGKILL')
  expect(of('SIGTERM')).toBe('SIGTERM')
  for (const name of ['SIGCHLD', 'SIGCONT', 'SIGWINCH', 'SIGTTOU'] as const)
    expect(of(name)).toBeUndefined()
  expect(exitSignal(1)).toBeUndefined()
})
