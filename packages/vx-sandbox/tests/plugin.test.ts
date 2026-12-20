// sandbox() is the one plugin that fills core's `sandbox` seam: its runtime
// must answer every call core makes through it (src/sandbox/seam.ts).

import { expect, it } from 'bun:test'
import { sandbox } from '../src/index.js'

// Every member of core's SandboxRuntime, as seam.ts forwards them.
const MEMBERS = [
  'setEnv',
  'networkPatternRefusal',
  'probeSandbox',
  'resetSandbox',
  'untracedReason',
  'tmpUnderDev',
  'prepareSandbox',
  'standAtRoot',
  'sandboxRequestFor',
  'dependencyReads',
  'runSandboxed',
  'sweepPlaceholders',
  'untouchedPlaceholderLine',
  'reachedWithheld',
  'withheldLinkLine',
  'keyedOutsideGrants',
  'inputFolders',
  'outputsOutsideWrites',
  'sandboxFix',
  'nestedWritesHint',
  'othersOutputsHint',
  'rootFileWriteHint',
]

it('is named by its package and fills the sandbox seam and `vx setup sandbox`', () => {
  const p = sandbox()
  expect(p.name).toBe('@vzn/vx-sandbox')
  expect(Object.keys(p).filter((k) => k !== 'name' && k !== 'dir')).toEqual(['sandbox', 'commands'])
  expect(Object.keys(p.commands ?? {})).toEqual(['setup'])
})

it('answers every call core makes through the seam', () => {
  const runtime = sandbox().sandbox as unknown as Record<string, unknown>
  expect(Object.keys(runtime).sort()).toEqual([...MEMBERS].sort())
  for (const m of MEMBERS.filter((m) => m !== 'setEnv')) expect(typeof runtime[m]).toBe('function')
  expect(runtime['setEnv']).toBeInstanceOf(Set)
})
