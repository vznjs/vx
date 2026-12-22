#!/bin/bash
# hermetic-mac.sh CHECKOUT: hermetic tasks on a Mac, the system's tools against Homebrew's first on PATH.
R=$1; W=$(mktemp -d /private/tmp/hmXXXXXX); cd "$W"
mkdir -p .vx packages/a/src node_modules/@vzn; ln -s "$R/packages/vx" node_modules/@vzn/vx; ln -s "$R/packages/vx-sandbox" node_modules/@vzn/vx-sandbox
echo '{"name":"r","private":true,"workspaces":["packages/*"]}' > package.json; echo '{"name":"a","version":"1.0.0"}' > packages/a/package.json; echo hi > packages/a/src/i
printf '.vx/cache\nnode_modules\ndist\n' > .gitignore
cat > .vx/workspace.ts <<'X'
import { defineWorkspace } from '@vzn/vx'
import { sandbox } from '@vzn/vx-sandbox'
export default defineWorkspace({ plugins: [sandbox()] })
X
cat > packages/a/vx.config.ts <<'X'
import { defineProject } from '@vzn/vx'
const t = (sandbox) => ({ inputs: { files: ['src/**'] }, exec: { command: 'read x < src/i; echo got $x', sandbox } })
export default defineProject({ tasks: { plain: t({ allow: { read: ['src'] } }), herm: t({ hermetic: true, allow: { read: ['src'] } }) } })
X
git init -q; vx(){ "$BUN" "$R/packages/vx/src/bin.ts" "$@"; }; BUN=$(command -v bun)
vx lock >/dev/null || exit 1; git add -A; git commit -qm x
one(){ echo "== $1"; for k in plain herm; do PATH=$2 vx run packages/a#$k --force 2>&1 | grep -vE '^ *$|Summary|projects|tasks |cache|info|time |::' | cut -c1-260 | head -12; done; }
SYS=/usr/bin:/bin:/usr/sbin:/sbin
one "system tools" "$SYS"
B=$(brew --prefix); ls -la $B/bin/bash; otool -L $B/bin/bash
mkdir -p "$W-b"; ln -s $B/bin/bash "$W-b/bash"
one "Homebrew on PATH, as brew shellenv sets it" "$B/bin:$B/sbin:$SYS"
for g in coreutils grep; do one "Homebrew's GNU $g names" "$B/opt/$g/libexec/gnubin:$SYS"; done
