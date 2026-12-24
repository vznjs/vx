/**
 * The git worktrees inside this checkout that hold a workspace of their own:
 * no output of this one is cleaned, saved or restored there. One without a
 * workspace stays an output like any folder: a `dist` that is a checkout of
 * the published branch is still the build's to write.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { worktreesUnder } from '../cache/index.js'
import { WORKSPACE_CONFIG_FILENAMES } from '../workspace/index.js'

export function worktreeWalls(workspaceRoot: string): string[] {
  return worktreesUnder(workspaceRoot, (dir) =>
    WORKSPACE_CONFIG_FILENAMES.some((f) => existsSync(path.join(dir, f))),
  )
}
