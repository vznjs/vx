/** HEAD's parents, by its own parent lines, which a shallow clone keeps; none when git cannot say. */
export function headParents(workspaceRoot: string): string[] {
  let proc
  try {
    proc = Bun.spawnSync(['git', 'cat-file', 'commit', 'HEAD'], {
      cwd: workspaceRoot,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
  } catch {
    // quiet: a local git, no remote: no git reads as no parent
    return []
  }
  if (proc.exitCode !== 0) return []
  const text = proc.stdout.toString()
  const head = text.slice(0, text.indexOf('\n\n'))
  return [...head.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!)
}
