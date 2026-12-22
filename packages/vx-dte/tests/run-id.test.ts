// Whether a run is distributed, and under which id: VX_DTE_RUN, or on
// GitHub Actions the run's own when a keyless adapter and a relay are set,
// so ci.yml names nothing (2026-10-23: "super simple" CI).

import { afterEach, expect, it } from 'bun:test'
import { dte, type DteAdapter } from '../src/plugin.js'

const saved = { ...process.env }
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
  Object.assign(process.env, saved)
})

/** The events `setup` subscribes: none when the run is not distributed. */
function subscribed(options: Parameters<typeof dte>[0]): string[] {
  const on: string[] = []
  const setup = dte({
    workers: { linux: { machines: { s: { cpu: 1, memory: '1GB' } } } },
    ...options,
  }).setup as unknown as (ctx: { on(event: string): void }) => void
  setup({ on: (event) => on.push(event) })
  return on
}

const keyless: DteAdapter = { keyless: true, spawn: () => {} }

it('distributes a GitHub Actions run with a keyless adapter and a relay, naming no run', () => {
  delete process.env['VX_DTE_RUN']
  delete process.env['VX_DTE_RELAY']
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = 'https://token.example'
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '1'
  expect(subscribed({ relay: 'https://r', adapter: keyless })).toEqual(['onTaskComplete'])
  // A laptop, or a job with no relay, stays local.
  expect(subscribed({ adapter: keyless })).toEqual([])
  delete process.env['ACTIONS_ID_TOKEN_REQUEST_URL']
  delete process.env['GITHUB_ACTIONS']
  expect(subscribed({ relay: 'https://r', adapter: keyless })).toEqual([])
})

// A pipeline's `env` is set after .vx/workspace.ts loaded (M, 2026-11-22:
// DTE switched through it): dte() reads VX_DTE_RELAY when the run starts.
it('takes VX_DTE_RELAY set after dte() was made, at the run', () => {
  delete process.env['VX_DTE_RUN']
  delete process.env['VX_DTE_RELAY']
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = 'https://token.example'
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '1'
  const options = { adapter: keyless }
  expect(subscribed(options)).toEqual([])
  process.env['VX_DTE_RELAY'] = 'https://r'
  expect(subscribed(options)).toEqual(['onTaskComplete'])
  process.env['VX_DTE_RELAY'] = 'relay.example.com'
  expect(() => subscribed(options)).toThrow(
    'VX_DTE_RELAY must be an http(s) URL, got "relay.example.com"',
  )
})

// M, 12-22: DTE only works as DTE. A job told to distribute with no token to
// prove itself ran every task on its own machine, unsaid.
it('refuses a GitHub job with a relay and no OIDC token, naming what is missing', () => {
  delete process.env['VX_DTE_RUN']
  delete process.env['ACTIONS_ID_TOKEN_REQUEST_URL']
  process.env['GITHUB_ACTIONS'] = 'true'
  process.env['VX_DTE_RELAY'] = 'https://r'
  expect(() => subscribed({ adapter: keyless })).toThrow(
    'this job has no OIDC token, which a distributed run proves itself with: add `permissions: id-token: write` to the job',
  )
  delete process.env['VX_DTE_RELAY']
  expect(() => subscribed({ relay: 'https://r', adapter: keyless })).toThrow('no OIDC token')
  // CONTROLS: a job that names no relay is not told to; one that names its run is refused later, by what it lacks.
  expect(subscribed({ adapter: keyless })).toEqual([])
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  expect(subscribed({ relay: 'https://r', adapter: keyless })).toEqual(['onTaskComplete'])
})

// `export VX_DTE_RUN=$(uuidgen)` on a machine without uuidgen set it empty,
// and the run stayed on this machine without a word.
it('refuses VX_DTE_RUN set but empty or blank, naming how to set it', () => {
  for (const blank of ['', '  ']) {
    process.env['VX_DTE_RUN'] = blank
    expect(() => subscribed({ adapter: keyless })).toThrow(
      "VX_DTE_RUN is set but empty: set it to a random UUID, export VX_DTE_RUN=$(bun -e 'console.log(crypto.randomUUID())'), or unset it to run on this machine",
    )
  }
  // CONTROL: unset, the run stays here, as documented.
  delete process.env['VX_DTE_RUN']
  delete process.env['VX_DTE_RELAY']
  delete process.env['ACTIONS_ID_TOKEN_REQUEST_URL']
  expect(subscribed({ adapter: keyless })).toEqual([])
})
