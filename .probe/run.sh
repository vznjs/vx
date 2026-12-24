B="bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --compile-autoload-tsconfig packages/vx/src/bin.ts --outfile"
$B /tmp/vxmain | tail -1
git fetch -q --depth 1 origin 39d38bfe1b980d52f193bdcafd27abcd171be217 && git worktree add -q --detach /tmp/pr 39d38bfe1b980d52f193bdcafd27abcd171be217
(cd /tmp/pr && bun install --frozen-lockfile > /dev/null 2>&1; $B /tmp/vxpr | tail -1)
for v in vxmain vxpr; do for r in before after; do python3 .probe/macmid.py /tmp/$v 6 $r & done; done; wait
for s in "1 CLEAN=1" "3 DISTGIT=1" "4 CACHE=0"; do set -- $s; env $2 python3 .probe/watchround.py /tmp/vxpr $1 70 2>&1 | head -30 & done; wait
for s in "1 CLEAN=1" "2 CLEAN=0"; do set -- $s; env $2 python3 .probe/watchround.py /tmp/vxmain $1 50 2>&1 | head -5 & done; wait
