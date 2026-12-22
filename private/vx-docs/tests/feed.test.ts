// The blog's and the releases' feeds (src/blog/feed.ts): a reader shows a
// post with no page around it, so nothing in it may lean on one.
import { describe, expect, it, mock } from 'bun:test'

await mock.module('astro:content', () => ({ getCollection: async () => [] }))
const { body } = await import('../src/blog/feed.ts')

const POST = 'https://vznjs.github.io/vx/blog/keys/'

describe('a post in a feed', () => {
  it('resolves every link against the post, and drops the copy button', () => {
    const html =
      '<a href="../../cli/?a=1&amp;b=2">cli</a><a href="#why">why</a><img src="/vx/a.png"><a href="https://x.test/">x</a>' +
      '<div class="copy"><div aria-live="polite"></div><button title="Copy" data-code="a > b"><div></div></button></div><p>end</p>'
    expect(body(html, POST)).toBe(
      '<a href="https://vznjs.github.io/vx/cli/?a=1&amp;b=2">cli</a><a href="https://vznjs.github.io/vx/blog/keys/#why">why</a>' +
        '<img src="https://vznjs.github.io/vx/a.png"><a href="https://x.test/">x</a><p>end</p>',
    )
  })

  it('no address in a built feed is relative, and no button is left', async () => {
    for (const kind of ['blog', 'releases']) {
      const xml = await Bun.file(new URL(`../dist/${kind}/rss.xml`, import.meta.url)).text()
      expect(xml).toContain('href=&quot;https://')
      expect(xml.match(/\b(?:href|src)=&quot;(?!https?:|mailto:)[^&]*/g) ?? []).toEqual([])
      expect(xml).not.toContain('&lt;button')
    }
  })
})
