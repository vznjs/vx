// An S3-compatible bucket in memory, path-style, enough for the server: whole
// objects and their Content-Type. Signatures are not checked.

export interface FakeS3 {
  url: string
  objects: Map<string, Uint8Array>
  /** Each request, `METHOD /path?query`. */
  log: string[]
  stop(): Promise<void>
}

/** `misbehave` answers a request in the bucket's stead when it returns a Response. */
export function fakeS3(
  port = 0,
  misbehave?: (req: Request, url: URL) => Response | undefined,
): FakeS3 {
  const objects = new Map<string, Uint8Array>()
  const types = new Map<string, string>()
  const log: string[] = []
  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const name = decodeURIComponent(url.pathname)
      log.push(`${req.method} ${url.pathname}${url.search}`)
      const instead = misbehave?.(req, url)
      if (instead !== undefined) {
        await req.arrayBuffer()
        return instead
      }
      if (req.method === 'PUT') {
        objects.set(name, new Uint8Array(await req.arrayBuffer()))
        types.set(name, req.headers.get('content-type') ?? 'binary/octet-stream')
        return new Response(null, { headers: { etag: '"x"' } })
      }
      if (req.method === 'DELETE') {
        objects.delete(name)
        return new Response(null, { status: 204 })
      }
      const held = objects.get(name)
      if (held === undefined) {
        return xml('<Error><Code>NoSuchKey</Code><Message>no such key</Message></Error>', 404)
      }
      return new Response(req.method === 'HEAD' ? null : held, {
        headers: {
          'content-length': String(held.byteLength),
          'content-type': types.get(name) ?? 'binary/octet-stream',
          etag: '"x"',
        },
      })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    objects,
    log,
    stop: () => server.stop(true),
  }
}

const xml = (body: string, status = 200): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { 'content-type': 'application/xml' },
  })
