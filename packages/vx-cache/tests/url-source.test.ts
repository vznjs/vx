// A bad VX_CACHE_URL was refused as "url must be http(s)", naming an
// option the workspace never set. The refusal names where the URL came
// from.
import { expect, it } from 'bun:test'
import { resolveVxCacheConfig } from '../src/index.js'

const NAMED = { issuer: 'https://token.actions.githubusercontent.com', repository: 'acme/app' }

it('names VX_CACHE_URL when the URL came from it', () => {
  expect(() => resolveVxCacheConfig(NAMED, { VX_CACHE_URL: 'c.example' })).toThrow(
    'vxCache(): VX_CACHE_URL must be https (http only to 127.0.0.1, ::1 or localhost), got c.example',
  )
  expect(() => resolveVxCacheConfig(NAMED, { VX_CACHE_URL: 'https://c.example/v1' })).toThrow(
    "vxCache(): VX_CACHE_URL is the server's base, without /v1: https://c.example",
  )
})

it('names the url option when the URL came from it', () => {
  expect(() =>
    resolveVxCacheConfig({ ...NAMED, url: 'c.example' }, { VX_CACHE_URL: 'https://e.example' }),
  ).toThrow(
    'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got c.example',
  )
})

// nx#37667 kept credentials out of printed URLs. A refusal goes to the CI
// log, so a `user:pass@` in the URL is printed as `***`.
it('prints a refused URL without its credentials', () => {
  expect(() => resolveVxCacheConfig({ ...NAMED, url: 'http://u:s3cret@c.example' }, {})).toThrow(
    'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://***@c.example',
  )
  expect(() =>
    resolveVxCacheConfig(NAMED, { VX_CACHE_URL: 'https://u:s3cret@c.example/v1' }),
  ).toThrow("vxCache(): VX_CACHE_URL is the server's base, without /v1: https://***@c.example")
  // A password with `/`, `?` or `#` unescaped is no URL: cut at the first of
  // them, the userinfo's rest was printed (2026-11-30).
  for (const pw of ['pa/ss', 'pa?ss', 'pa#ss'])
    expect(() => resolveVxCacheConfig({ ...NAMED, url: `https://u:${pw}@c.example` }, {})).toThrow(
      'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got https://***@c.example',
    )
  // A digit password before a `/` parses, read as a port and a path.
  expect(() => resolveVxCacheConfig({ ...NAMED, url: 'http://u:123/ss@c.example' }, {})).toThrow(
    'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://***@c.example',
  )
  expect(() => resolveVxCacheConfig({ ...NAMED, url: 'http://u:123/a/b@c.example' }, {})).toThrow(
    'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://***@c.example',
  )
  // An `@` in a real path is no password: the host is kept.
  expect(() => resolveVxCacheConfig({ ...NAMED, url: 'http://c.example/npm/@scope' }, {})).toThrow(
    'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://c.example/npm/@scope',
  )
})

// A blank around the URL was taken: ` https://c.example` was named with its
// blank in every warning, and `https://c.example/ ` sent each route to
// `https://c.example/ /v1/…`. Refused, as VX_DTE_RELAY refuses one.
it('refuses a URL with blanks around it', () => {
  expect(() => resolveVxCacheConfig(NAMED, { VX_CACHE_URL: ' https://c.example' })).toThrow(
    'vxCache(): VX_CACHE_URL has blanks around it: " https://c.example"',
  )
  expect(() => resolveVxCacheConfig(NAMED, { VX_CACHE_URL: 'https://c.example/\n' })).toThrow(
    'vxCache(): VX_CACHE_URL has blanks around it: "https://c.example/\\n"',
  )
  expect(() => resolveVxCacheConfig({ ...NAMED, url: 'https://c.example\t' }, {})).toThrow(
    'vxCache(): url has blanks around it: "https://c.example\\t"',
  )
})
