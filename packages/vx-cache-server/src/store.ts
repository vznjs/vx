import { hashPart } from '@vzn/vx-devtools'

// Where a server keeps what it is sent: one bucket (S3 or R2), no database. An
// artifact is one object whose name is the hashes of its issuer, repository
// name and ref, then its own hash, and whose size is the bucket's own, so any
// number of nodes share a bucket and nothing else.

/** What the bucket holds of a blob: its size, and how long its task took, when its upload said. */
export interface Held {
  readonly size: number
  readonly durationMs?: number
}

/** A blob's bytes, with what the bucket holds of it. */
export interface Blob extends Held {
  readonly body: ReadableStream<Uint8Array>
}

/** A bucket of blobs by name; a put replaces a name whole. */
export interface Blobs {
  /** Stores `size` bytes; rejects when the stream ends at another length. */
  put(
    name: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    durationMs?: number,
  ): Promise<void>
  /** The blob, or null when the bucket has none by that name. */
  get(name: string): Promise<Blob | null>
  /**
   * What it holds, read off its metadata, or null when there is none. `bucket`:
   * the bucket's own answer, never one a backend kept (an upload's skip,
   * which a stale "held" would drop).
   */
  head(name: string, bucket?: boolean): Promise<Held | null>
}

/**
 * An artifact's object name, `<issuer>/<repository>/<ref>/<hash>`: the first
 * three each their `hashPart` (SHA-256's first 128 bits, 32 hex digits), so a
 * bucket's listing names no host, repository or branch, and every folder is one
 * fixed length whatever its name holds. `scope` is the ref as the wire sends
 * it, percent-encoded; the plain ref is what is hashed.
 */
export const blobName = async (
  issuer: string,
  repository: string,
  scope: string,
  hash: string,
): Promise<string> =>
  `${await hashPart(issuer)}/${await hashPart(repository)}/${await hashPart(decodeURIComponent(scope))}/${hash}`
