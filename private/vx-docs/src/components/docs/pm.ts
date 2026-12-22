// The commands a page says in every package manager's own words: the
// components show them as tabs, the markdown agents read as a list.

/** A tab's label and its command lines. */
export type Said = readonly [label: string, lines: string]

/** The `vx` command, however the workspace is built. */
export const INSTALL: readonly Said[] = [
  ['npm', 'npm install -g @vzn/vx'],
  ['pnpm', 'pnpm add -g @vzn/vx'],
  ['Yarn', 'yarn global add @vzn/vx'],
  ['Bun', 'bun add -g @vzn/vx'],
  [
    'Binary',
    `mkdir -p ~/.local/bin
curl -fsSL https://github.com/vznjs/vx/releases/latest/download/vx-linux-x64 -o ~/.local/bin/vx
chmod +x ~/.local/bin/vx`,
  ],
]

/** Adding packages to a workspace. */
export const addPackages = (pkgs: string, dev = false): Said[] => [
  ['npm', `npm install ${dev ? '-D ' : ''}${pkgs}`],
  ['pnpm', `pnpm add ${dev ? '-D ' : ''}${pkgs}`],
  ['Yarn', `yarn add ${dev ? '-D ' : ''}${pkgs}`],
  ['Bun', `bun add ${dev ? '-d ' : ''}${pkgs}`],
]

/** Running a package once: one command, or several one after another. */
export const execPackage = (pkg: string, args: string | string[] = ''): Said[] => {
  const each = (line: (tail: string) => string): string =>
    (Array.isArray(args) ? args : [args]).map((a) => line(a ? ` ${a}` : '')).join('\n')
  return [
    ['npm', each((t) => `npm exec ${pkg} --${t}`)],
    ['pnpm', each((t) => `pnpm dlx ${pkg}${t}`)],
    ['Yarn', each((t) => `yarn dlx ${pkg}${t}`)],
    ['Bun', each((t) => `bunx ${pkg}${t}`)],
  ]
}
