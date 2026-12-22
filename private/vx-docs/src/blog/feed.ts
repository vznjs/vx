// A section's feed (the blog's, the Releases'), RSS 2.0 with each post in
// full. Written by hand: the format is a few elements, and `@astrojs/rss`
// would be a dependency for a string template.
import { posts, type Kind } from './posts.js'

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const ABOUT: Record<Kind, [string, string]> = {
  blog: ['vx | Blog', 'How vx works, what we measured, and why it is built the way it is.'],
  releases: ['vx | Releases', 'What changed in each vx version.'],
}

/**
 * A post's HTML for a reader that has no page around it: every link and
 * image resolved against the post's own address (a feed has no base), and no
 * script, style or copy button, which mean nothing there.
 */
export const body = (html: string, page: string): string =>
  html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<div class="copy">[\s\S]*?<\/button>\s*<\/div>/g, '')
    .replace(/\b(href|src)="([^"]*)"/g, (_, name: string, to: string) => {
      const url = new URL(to.replace(/&amp;/g, '&'), page).href
      return `${name}="${url.replace(/&/g, '&amp;')}"`
    })

export async function feed(kind: Kind, site: URL | undefined): Promise<Response> {
  const root = new URL(import.meta.env.BASE_URL, site)
  const abs = (p: string): string => new URL(p, root).href
  const items = (await posts(kind)).map((p) =>
    [
      '<item>',
      `<title>${esc(p.title)}</title>`,
      `<link>${abs(p.href)}</link>`,
      `<guid isPermaLink="true">${abs(p.href)}</guid>`,
      `<description>${esc(p.excerpt)}</description>`,
      `<pubDate>${p.date.toUTCString()}</pubDate>`,
      ...p.tags.map((t) => `<category>${esc(t)}</category>`),
      `<content:encoded>${esc(body(p.entry.rendered?.html ?? '', abs(p.href)))}</content:encoded>`,
      '</item>',
    ].join(''),
  )
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">',
    '<channel>',
    `<title>${ABOUT[kind][0]}</title>`,
    `<description>${ABOUT[kind][1]}</description>`,
    `<link>${abs(`${kind}/`)}</link>`,
    '<language>en</language>',
    `<atom:link rel="self" type="application/rss+xml" href="${abs(`${kind}/rss.xml`)}"/>`,
    ...items,
    '</channel>',
    '</rss>',
  ].join('\n')
  return new Response(xml, { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } })
}
