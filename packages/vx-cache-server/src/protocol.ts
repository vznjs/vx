// The wire of vx-cache v1 (PROTOCOL.md): names, limits and the parsers of
// what a request carries. Every string a client sends is opaque to the
// server, which only compares it, so a client can send it encrypted.

/** The scope (a ref, percent-encoded) a download reads: `GET /v1/artifacts/<hash>`. */
export const SCOPE_HEADER = 'vx-scope'

/** How long an artifact's task took, in whole ms: an upload names it, and a read answers it. */
export const DURATION_HEADER = 'vx-duration-ms'

/** `DURATION_HEADER`'s value, or undefined when it is no count above 0. */
export const parseDuration = (s: string | null | undefined): number | undefined =>
  /^[1-9]\d{0,14}$/.test(s ?? '') ? Number(s) : undefined

/**
 * The limits a server sets, as headers on every `/v1/artifacts`
 * answer: a client batches checks only by what it was told.
 */
export const LIMIT_HEADERS = {
  maxCheckHashes: 'vx-max-check-hashes',
  maxUploadBytes: 'vx-max-upload-bytes',
} as const

/** An artifact's hash, as Turbo's spec has it (hex), and at most 128 long. */
const HASH = /^[a-fA-F0-9]{1,128}$/

export const isHash = (s: string): boolean => HASH.test(s)

export const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
