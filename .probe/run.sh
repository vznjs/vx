B="bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --compile-autoload-tsconfig packages/vx/src/bin.ts --outfile"
git fetch -q --depth 1 origin 39d38bfe1b980d52f193bdcafd27abcd171be217 && git worktree add -q --detach /tmp/pr 39d38bfe1b980d52f193bdcafd27abcd171be217
(cd /tmp/pr && bun install --frozen-lockfile > /dev/null 2>&1; $B /tmp/vxpr | tail -1)
one() { n=$1; shift; echo "$n | $* | $(env "$@" 2>&1 | grep -E '^(ok|WRONG|FAILS|HANG|WATCH|Trace)|Error|^\[vx\]' | cut -c1-600)"; }
R="python3 .probe/roundwalk.py /tmp/vxpr"; W="python3 .probe/watchround.py /tmp/vxpr"
one git DISTGIT=1 ONLY=d_gitdist,d_commit,d_stash $R 1 100 & one gitdep DISTGIT=1 DEP=1 CLEAN=0 ONLY=d_gitdist,d_commit,d_stash $R 2 100 & one all SKIP=d_gitsrc DISTGIT=1 $R 3 100 & wait
one plain CLEAN=1 DEP=1 $R 4 90 & one multi MULTI=1 SKIP=d_gitsrc $R 5 90 & one keep CLEAN=0 $R 6 90 & wait
one watchgit DISTGIT=1 $W 7 100 & one watchdep DEP=1 $W 8 100 & one watchkeep CLEAN=0 $W 9 100 & wait
