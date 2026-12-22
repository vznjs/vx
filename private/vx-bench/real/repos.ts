// The real workspaces the weekly run clones (nightly.ts), one CI job each
// (real-repos.yml's matrix names them).

export interface Repo {
  name: string
  url: string
  commit: string
  tool: 'turbo' | 'nx'
  tasks: string
  /** FILTERS for the harness: both tools run the same projects. */
  filters?: string
  /** The rival's worker count: its default, or what the repo's own script or config sets (then vx's too). */
  workers: number
  /** Native config kept in real/<name>/, copied over the clone; pinned by full SHA. */
  overlay?: boolean
  /** The repo's package manager when it is not pnpm; yarn is the box's, which runs the repo's own `yarnPath` release. */
  pm?: 'yarn'
  /** Shell lines run in the clone after the install and the overlay: what a build needs that the repo does not track. */
  prepare?: string[]
  /** More install arguments: the filters of a repo whose examples the bench never runs. */
  install?: string[]
  /** Environment for the install alone. */
  installEnv?: Record<string, string>
  /** `NODE_OPTIONS` added to the box's for both tools' arms. */
  nodeOptions?: string
}

// The repos and scopes /compare/real-repos/ publishes (benchmarks.md § Real repos).
export const REPOS: Repo[] = [
  {
    name: 'create-t3-turbo',
    url: 'https://github.com/t3-oss/create-t3-turbo',
    commit: '8f945b7bb3bfb3ca8358d48b1ff0214079bc11ee',
    tool: 'turbo',
    tasks: 'build',
    filters: './packages/*',
    workers: 10,
    overlay: true,
  },
  {
    name: 'solid',
    url: 'https://github.com/solidjs/solid',
    commit: 'b25c557754f2ced0d86490e6dbfded9b1745b663',
    tool: 'turbo',
    tasks: 'build',
    workers: 10,
    overlay: true,
  },
  {
    name: 'vueuse',
    url: 'https://github.com/vueuse/vueuse',
    commit: 'efdd69a1481205051e85d9c815eaa5840237f2d1',
    tool: 'turbo',
    tasks: 'build',
    workers: 10,
    overlay: true,
  },
  {
    name: 'medusa',
    url: 'https://github.com/medusajs/medusa',
    commit: '56c136f02adec65d6a33f84ca6133ac9288c1ae3',
    tool: 'turbo',
    tasks: 'build build:plugin',
    // The repo's own script passes `--concurrency=100%`: the box's four cores.
    workers: 4,
    overlay: true,
    pm: 'yarn',
  },
  {
    name: 'unocss',
    url: 'https://github.com/unocss/unocss',
    commit: '74939def285312ac1376cdc648ff2881e7899d24',
    tool: 'turbo',
    tasks: 'build',
    filters: './packages-*/*',
    workers: 10,
    overlay: true,
  },
  {
    name: 'astro',
    url: 'https://github.com/withastro/astro',
    commit: '8be33a10179e4fb7f5fe9dbb3357322068a5f9d5',
    tool: 'turbo',
    tasks: 'build',
    filters: 'astro create-astro @astrojs/* astro-vscode @benchmark/*',
    workers: 10,
    overlay: true,
  },
  {
    name: 'payload',
    url: 'https://github.com/payloadcms/payload',
    commit: '06f05f7db3db5a2a7a97e76402cc5e3f949127c7',
    tool: 'turbo',
    tasks: 'build',
    filters: '!blank !blank-tanstack !website !ecommerce',
    workers: 10,
    overlay: true,
    // `payload#build` bundles its types with rollup, which outgrows Node's
    // default 2 GB heap on this box under either tool.
    nodeOptions: '--max-old-space-size=8192',
  },
  {
    name: 'calcom',
    url: 'https://github.com/calcom/cal.com',
    commit: '569a389e84320a8036a2545f3f656f3123bd08f9',
    tool: 'turbo',
    tasks: 'build',
    filters: '@calcom/web...',
    workers: 3,
    overlay: true,
    pm: 'yarn',
    // No database here, and `next.config.ts` refuses two empty secrets;
    // Next reads the app directory's `.env`, not the root's.
    prepare: [
      'cp .env.example .env && echo SKIP_DB_MIGRATIONS=1 >> .env',
      "sed -i -e 's/^NEXTAUTH_SECRET=$/NEXTAUTH_SECRET=benchbenchbenchbenchbenchbench12/' -e 's/^CALENDSO_ENCRYPTION_KEY=$/CALENDSO_ENCRYPTION_KEY=benchbenchbenchbenchbenchbench12/' .env",
      'ln -sf ../../.env apps/web/.env',
    ],
    // `next build`'s type check outgrows Node's default heap on this box.
    nodeOptions: '--max-old-space-size=8192',
  },
  {
    name: 'react-email',
    url: 'https://github.com/resend/react-email',
    commit: '1531a395bf8e8e6dd3b61a7ce9afd03551c5b18b',
    tool: 'turbo',
    tasks: 'build',
    filters: './packages/*',
    workers: 10,
    overlay: true,
  },
  {
    name: 'tanstack-query',
    url: 'https://github.com/TanStack/query',
    commit: '817bd0265931aec96a2140d12010f05795160310',
    tool: 'nx',
    tasks: 'build',
    filters: '!./examples/** !./integrations/**',
    workers: 5,
    overlay: true,
  },
  {
    name: 'refine',
    url: 'https://github.com/refinedev/refine',
    commit: '2352eb5b6539e2f39ad9aef652279ad1dcf2c467',
    tool: 'nx',
    tasks: 'build',
    filters: '!./examples/** !@refinedev/refine-ui !@refinedev/live-previews',
    workers: 3,
    overlay: true,
    install: ['--filter', './packages/**', '--filter', '.'],
    // cypress's postinstall downloads its binary, which nothing benched runs.
    installEnv: { CYPRESS_INSTALL_BINARY: '0' },
  },
  {
    name: 'novu',
    url: 'https://github.com/novuhq/novu',
    commit: 'fd04f7cd09658ceef541e41ef9db664f5f91afa0',
    tool: 'nx',
    tasks: 'build',
    filters: '!nextjs !nestjs',
    workers: 4,
    overlay: true,
  },
  {
    name: 'tanstack-router',
    url: 'https://github.com/TanStack/router',
    commit: 'f021f6d1c6dce6c9b54d70766f1d636d8fd9e184',
    tool: 'nx',
    tasks: 'build test:build',
    filters: '!./examples/** !./e2e/**',
    workers: 5,
    overlay: true,
    install: ['--filter', './packages/**', '--filter', './benchmarks/**', '--filter', '.'],
  },
  {
    name: 'strapi',
    url: 'https://github.com/strapi/strapi',
    commit: 'd2cae5fcc806877a1fd89dbb4e50a3d40d207e52',
    tool: 'nx',
    // The repo's own `build` script: both targets of every package.
    tasks: 'build:code build:types',
    // nx.json's `parallel: 8`, so both tools.
    workers: 8,
    overlay: true,
    pm: 'yarn',
  },
]
