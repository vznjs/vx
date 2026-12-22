// What scripts/import-docs.ts makes of packages/vx/docs (item 837). The
// site's pins read the pages it writes, and held 2 of 34 mutations of it:
// a wrong link, a lost anchor, an unescaped placeholder or a dropped
// description reached the site with every row green. These hold the
// transforms one at a time, on small sources.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { Glob } from 'bun'
import { markdownToHtml } from 'satteri'
import {
  GENERATED_MARK,
  SITE_SKIP_CLOSE,
  SITE_SKIP_OPEN,
  buildLinkMap,
  cleanUrlFor,
  deriveDescription,
  designIndex,
  importDocs,
  noDash,
  outRelFor,
  transformFile,
} from '../scripts/import-docs.js'
import { DESCRIPTIONS } from '../scripts/descriptions.js'

const SOURCES = [
  'README.md',
  'architecture.md',
  'modules/README.md',
  'modules/index.md',
  'modules/cache.md',
  'design/roadmap-1.0.md',
  'design/pipeline.md',
]
const links = buildLinkMap(SOURCES)
/** The body transformFile writes for `text`, frontmatter dropped. */
const body = (srcRel: string, text: string): string =>
  transformFile(srcRel, `# T\n\n${text}\n`, links).split('---\n').slice(2).join('---\n').trim()

describe('where a source is served and written', () => {
  it('the three index pages have their own URLs and files; a slug drops punctuation', () => {
    expect(SOURCES.map(cleanUrlFor)).toEqual([
      'overview/',
      'architecture/',
      'modules/',
      'modules/public-surface/',
      'modules/cache/',
      'design/roadmap-10/',
      'design/pipeline/',
    ])
    expect(SOURCES.map(outRelFor)).toEqual([
      'overview.md',
      'architecture.md',
      'modules/index.md',
      'modules/public-surface.md',
      'modules/cache.md',
      'design/roadmap-1.0.md',
      'design/pipeline.md',
    ])
    expect(cleanUrlFor('Design/Upper.md')).toBe('design/upper/')
  })
})

describe('links', () => {
  it('an internal link becomes the clean URL, relative to the page, anchor and title kept', () => {
    expect(body('modules/cache.md', '[a](../architecture.md#keys "The keys")')).toBe(
      '[a](../../architecture/#keys "The keys")',
    )
    expect(body('architecture.md', '[c](./modules/cache.md)')).toBe('[c](../modules/cache/)')
  })

  it('`.` and `..` segments resolve; a directory link reaches its index page', () => {
    expect(body('design/pipeline.md', '[r](./../design/./roadmap-1.0.md)')).toBe(
      '[r](../../design/roadmap-10/)',
    )
    expect(body('architecture.md', '[m](./modules/) and [d](design/)')).toBe(
      '[m](../modules/) and [d](../design/)',
    )
  })

  it('external, protocol-relative, anchor-only and unknown links are left alone', () => {
    const text =
      '[e](https://x.test/a.md) [p](//architecture.md) [h](#here) [u](./nowhere.md) [s](STATUS.md)'
    expect(body('architecture.md', text)).toBe(text)
  })
})

describe('prose', () => {
  it('a placeholder is escaped in prose, not in a code span or a fence', () => {
    expect(body('architecture.md', 'under <cacheDir>, as `<cacheDir>/x`')).toBe(
      'under &lt;cacheDir&gt;, as `<cacheDir>/x`',
    )
    expect(body('architecture.md', '```sh\nls <cacheDir> # [x](./architecture.md)\n```')).toBe(
      '```sh\nls <cacheDir> # [x](./architecture.md)\n```',
    )
  })

  it('an unterminated code span is prose; a fence closes only on its own marker', () => {
    expect(body('architecture.md', 'a ` then <rel>')).toBe('a ` then &lt;rel&gt;')
    expect(body('architecture.md', '~~~\n```\n<x>\n~~~\n<y>')).toBe('~~~\n```\n<x>\n~~~\n&lt;y&gt;')
  })
})

describe('html and spans across lines', () => {
  it('a bare fold keeps its tags, and a placeholder beside them is still text', () => {
    const fold = '<details><summary>Details</summary>\n\nunder <hash><br>x\n\n</details>'
    expect(body('architecture.md', fold)).toBe(fold.replace('<hash>', '&lt;hash&gt;'))
  })

  it('a code span that breaks over two lines, or holds a backtick, is code', () => {
    for (const text of [
      'says `cannot remove\n<path>: EACCES` once',
      '- a ``<lock> holds: run `vx lock` ``',
    ])
      expect(body('architecture.md', text)).toBe(text)
    // A cell's stray backtick never pairs with the next row's.
    expect(body('architecture.md', '| ` | <a> |\n| <b> | ` |')).toBe(
      '| ` | &lt;a&gt; |\n| &lt;b&gt; | ` |',
    )
  })

  it('no imported page shows a tag or an escape as text', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'vx-import-'))
    await importDocs(undefined, out)
    const wrong: string[] = []
    for (const f of new Glob('**/*.md').scanSync({ cwd: out })) {
      const page = (await readFile(path.join(out, f), 'utf8')).replace(/^---\n[\s\S]*?\n---\n/, '')
      const { html } = markdownToHtml(page)
      const text = html.replace(/<pre[\s\S]*?<\/pre>/g, '')
      const shown = [
        ...text.matchAll(/<code>[^<]*&amp;lt;[^<]*/g),
        ...text.replace(/<code>[^<]*/g, '').matchAll(/&lt;\/?(?:details|summary|br)&gt;/g),
        ...text.matchAll(/<details[^>]*>(?!\s*<summary>)/g),
      ]
      for (const [what] of shown) wrong.push(`${f}: ${what}`)
    }
    await rm(out, { recursive: true, force: true })
    expect(wrong).toEqual([])
  })
})

describe('a span the site skips', () => {
  // comparison.md keeps its gap audit (dates, item numbers, rejected ideas)
  // for maintainers; the public page shows only the reference around it.
  it('is cut with its markers, and an unclosed one runs to the end', () => {
    const page = `before\n\n${SITE_SKIP_OPEN}\n## Audit\n\nitem 9\n${SITE_SKIP_CLOSE}\n\nafter`
    expect(body('architecture.md', page)).toBe('before\n\n\nafter')
    expect(body('architecture.md', `kept\n${SITE_SKIP_OPEN}\ngone`)).toBe('kept')
  })
})

// Search and share cards showed a reference page's first paragraph cut at
// 158 characters, em dashes and all, and `VX_RUN_TIMEOUT` as VXRUNTIMEOUT
// (M 2026-12-19: "No em dashes. Best content possible").
describe('metadata', () => {
  it('a page with a written description gets it, not its first paragraph', () => {
    const page = transformFile(
      'cli.md',
      '# CLI\n\nSome long opening paragraph here.\n',
      links,
      'cli/',
    )
    expect(page).toContain(`description: ${JSON.stringify(DESCRIPTIONS['cli/'])}`)
  })

  it('a code span keeps its text whole; emphasis marks go', () => {
    expect(
      deriveDescription(['`VX_RUN_TIMEOUT` and `vx.config.*` are **read** _here_ every run.']),
    ).toBe('VX_RUN_TIMEOUT and vx.config.* are read here every run.')
  })

  it('no title or description carries an em dash', () => {
    const page = transformFile(
      'design/ui-2026-01.md',
      '# src/ui/ — one look\n\nIt draws — every line vx prints.\n',
      links,
    )
    expect(page).toContain('title: "src/ui/: one look"')
    expect(page).toContain('description: "It draws: every line vx prints."')
    expect(noDash('a — b')).toBe('a: b')
  })

  it('every written description is short, has no em dash, and names a page the import writes', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'vx-desc-'))
    try {
      await importDocs(undefined, out)
      for (const [url, text] of Object.entries(DESCRIPTIONS)) {
        expect(text.length).toBeLessThanOrEqual(160)
        expect(text).not.toContain('—')
        const base = path.join(out, url.replace(/\/$/, ''))
        const page = await readFile(`${base}.md`, 'utf8').catch(() =>
          readFile(path.join(base, 'index.md'), 'utf8'),
        )
        expect(page).toContain(`description: ${JSON.stringify(text)}`)
      }
    } finally {
      await rm(out, { recursive: true, force: true })
    }
  })
})

describe('frontmatter', () => {
  it('the H1 becomes the title and leaves the body; a README with none is the Overview', () => {
    const page = transformFile('modules/cache.md', '# The `cache`\n\nBody text.\n', links)
    expect(page).toContain('title: "The cache"')
    expect(page.endsWith('---\nBody text.\n')).toBe(true)
    expect(transformFile('README.md', 'no heading here\n', links)).toContain('title: "Overview"')
  })

  it('the description and the edit link name the source', () => {
    const page = transformFile(
      'modules/other.md',
      '# C\n\nThe local cache stores every artifact under its key.\n',
      links,
    )
    expect(page.split('\n').slice(0, 6)).toEqual([
      '---',
      GENERATED_MARK,
      'title: "C"',
      'description: "The local cache stores every artifact under its key."',
      'editUrl: "https://github.com/vznjs/vx/edit/main/packages/vx/docs/modules/other.md"',
      'pagefind: false',
    ])
  })

  // An internals page outranked the docs in search: `remote cache` found
  // src/cache/'s page before the Remote cache page (2026-11-22).
  it('internals are left out of search; the docs stay in', () => {
    expect(transformFile('design/x-2026-01.md', '# X\n\nBody.\n', links)).toContain(
      '\npagefind: false\n',
    )
    expect(transformFile('cli.md', '# vx\n\nBody.\n', links)).not.toContain('pagefind')
  })

  it('the description skips lists, numbers, images and short lines, strips link markup, and is cut at a word', () => {
    expect(
      deriveDescription([
        '* a bullet that is long enough to be a description',
        '',
        '1. a numbered line that is long enough as well',
        '',
        '![an image](x.png) with a caption long enough',
        '',
        'too short',
        '',
        'See [the cache](./cache.md) for `<hash>` and **what it keeps** here.',
      ]),
    ).toBe('See the cache for hash and what it keeps here.')
    const long = `${'word '.repeat(40)}end`
    const cut = deriveDescription([long])
    expect([cut.length <= 158, cut.endsWith('word…')]).toEqual([true, true])
  })

  it('a description is a whole paragraph, past a status note and a code block', () => {
    expect(
      deriveDescription([
        '**Status: shipped 2026-09-03, see the',
        'plan below.**',
        '',
        '```ts',
        'const looksLikeProse = "a long enough line inside a fence"',
        '',
        'const another = "a second long enough line inside the fence"',
        '```',
        '',
        '`vx lock` freezes every project config',
        'into .vx/projects.lock.',
      ]),
    ).toBe('vx lock freezes every project config into .vx/projects.lock.')
    expect(deriveDescription(['**Status: the record of a finished campaign.**'])).toBe(
      'Status: the record of a finished campaign.',
    )
  })

  it('the design index groups its notes by month, newest first', () => {
    expect(
      designIndex([
        { url: 'design/old-2026-06/', title: 'Old' },
        { url: 'design/plain/', title: 'Plain' },
        { url: 'design/b-2026-09-28/', title: 'Beta', description: 'Why beta.' },
        { url: 'design/a-2026-09/', title: 'Alpha' },
      ])
        .trimEnd()
        .split('\n')
        .slice(-12),
    ).toEqual([
      '## September 2026',
      '',
      '- [Alpha](../design/a-2026-09/)',
      '- [Beta](../design/b-2026-09-28/): Why beta.',
      '',
      '## June 2026',
      '',
      '- [Old](../design/old-2026-06/)',
      '',
      '## Undated',
      '',
      '- [Plain](../design/plain/)',
    ])
  })
})

describe('a run', () => {
  it('clears generated pages a deleted source left, keeps authored ones, skips STATUS, imports public plugin READMEs', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'vx-import-docs-'))
    try {
      const docs = path.join(root, 'docs')
      const out = path.join(root, 'out')
      await mkdir(path.join(docs, 'modules'), { recursive: true })
      await mkdir(out, { recursive: true })
      await writeFile(path.join(docs, 'architecture.md'), '# Arch\n')
      await writeFile(path.join(docs, 'STATUS.md'), '# Status\n')
      await writeFile(path.join(out, 'gone.md'), `---\n${GENERATED_MARK}\ntitle: "Gone"\n---\n`)
      await writeFile(path.join(out, 'authored.md'), '---\ntitle: "Mine"\n---\n')
      // Linked, as node_modules holds them: a glob walks into no link.
      const pkgs = path.join(root, 'node_modules')
      const real = path.join(root, 'packages')
      await mkdir(pkgs, { recursive: true })
      for (const [dir, priv] of [
        ['vx-a', false],
        ['vx-b', true],
      ] as const) {
        await mkdir(path.join(real, dir), { recursive: true })
        await symlink(path.join(real, dir), path.join(pkgs, dir))
        await writeFile(path.join(pkgs, dir, 'package.json'), JSON.stringify({ private: priv }))
        await writeFile(
          path.join(pkgs, dir, 'README.md'),
          '# `@vzn/vx-a`\n\nA plugin that fills one stage of the run for you.\n\n' +
            'See [the source](src/index.ts), [docs](https://x.dev/) and <dir> in `<dir>`.\n',
        )
      }
      await mkdir(path.join(pkgs, 'vx-dte-server'), { recursive: true })
      await writeFile(path.join(pkgs, 'vx-dte-server', 'package.json'), '{"private":true}')
      await writeFile(path.join(pkgs, 'vx-dte-server', 'README.md'), '# relay\n')
      await writeFile(
        path.join(pkgs, 'vx-dte-server', 'PROTOCOL.md'),
        '# Switchboard\n\nA relay.\n',
      )
      expect(await importDocs(docs, out, pkgs)).toBe(3)
      const listing = await Array.fromAsync(new Bun.Glob('**/*.md').scan({ cwd: out }))
      expect(listing.sort()).toEqual([
        'architecture.md',
        'authored.md',
        'design/index.md',
        'plugins/vx-a.md',
        'switchboard.md',
      ])
      expect(await readFile(path.join(out, 'switchboard.md'), 'utf8')).toContain(
        'editUrl: "https://github.com/vznjs/vx/edit/main/packages/vx-dte-server/PROTOCOL.md"',
      )
      expect(await readFile(path.join(out, 'plugins/vx-a.md'), 'utf8')).toBe(
        `---\n${GENERATED_MARK}\ntitle: "@vzn/vx-a"\n` +
          'description: "A plugin that fills one stage of the run for you."\n' +
          'editUrl: "https://github.com/vznjs/vx/edit/main/packages/vx-a/README.md"\n---\n' +
          'A plugin that fills one stage of the run for you.\n\n' +
          'See [the source](https://github.com/vznjs/vx/blob/main/packages/vx-a/src/index.ts), ' +
          '[docs](https://x.dev/) and &lt;dir&gt; in `<dir>`.\n',
      )
      expect(await readFile(path.join(out, 'authored.md'), 'utf8')).toBe(
        '---\ntitle: "Mine"\n---\n',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
