#!/usr/bin/env python3
"""mac-usertmp.py <vx checkout>: trial fix: on macOS a task's own "user temp folder" (what mktemp, NSTemporaryDirectory and Cocoa's safe saves ask the system for) lies in a folder of its own, which the profile opens. Patches packages/vx-sandbox/src/runtime.ts."""
import sys
p=sys.argv[1]+'/packages/vx-sandbox/src/runtime.ts';s=open(p).read()
a="const inTmp = `export TMPDIR=${shellQuote(tmp)}; ";assert a in s
s=s.replace(a,"const userTmp = process.platform === 'darwin' ? darwinUserTemp(tag) : undefined\n  const inTmp = `export TMPDIR=${shellQuote(tmp)}; ${userTmp === undefined ? '' : `export DIRHELPER_USER_DIR_SUFFIX=vx-${tag}; `}",1)
a="    const rules = [\n";assert a in s
s=s.replace(a,a+"      `(allow file-read* file-write* (subpath \"${userTmp!}\"))`,\n      '(allow system-fsctl (fsctl-command (_IO \"h\" 47)) (fsctl-command (_IO \"A\" 20)))',\n",1)
a="async function wrapIn(";assert a in s
s=s.replace(a,"""let darwinTemp: string | undefined
/** The folder `confstr(_CS_DARWIN_USER_TEMP_DIR)` answers under this task's suffix, made here. */
function darwinUserTemp(tag: string): string {
  darwinTemp ??= Bun.spawnSync(['getconf', 'DARWIN_USER_TEMP_DIR']).stdout.toString().trim()
  const dir = `${darwinTemp}vx-${tag}`
  require('node:fs').mkdirSync(dir, { recursive: true, mode: 0o700 })
  return toRealPath(dir)
}

"""+a,1)
open(p,'w').write(s);print('patched',p)
