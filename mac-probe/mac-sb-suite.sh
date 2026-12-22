# On a Mac: every sandbox test file with a patch applied; files that fail run again alone, then on the unpatched checkout. bash mac-sb-suite.sh <checkout> <patch>
unset CI GITHUB_ACTIONS FORCE_COLOR; export TMPDIR=$(python3 -c "import os,tempfile;print(os.path.realpath(tempfile.gettempdir()))")
P=$(cd "$(dirname "$2")"; pwd)/$(basename "$2"); cd "$1/packages/vx" || exit 1; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null VX_REQUIRE_SANDBOX=1; O=$(mktemp -d)
one(){ f=$1; perl -e 'alarm 240; exec @ARGV' bun test "./$f" > "$O/$2-$(basename $f)" 2>&1 </dev/null; echo $? > "$O/$2-$(basename $f).rc"; }
F=$(ls tests | grep -i 'sandbox\|seatbelt\|darwin\|violation' | grep 'test.ts$' | sed 's,^,tests/,'); echo "$F" | wc -l
for f in $F; do one $f a & while [ $(jobs -r | wc -l) -ge 3 ]; do sleep .3; done; done; wait
B=; for f in $F; do [ "$(cat $O/a-$(basename $f).rc)" = 0 ] || { one $f b; [ "$(cat $O/b-$(basename $f).rc)" = 0 ] || B="$B $f"; }; done
git -C ../.. apply -R "$P"; for f in $B; do one $f c; echo "### $f patched $(cat $O/b-$(basename $f).rc) main $(cat $O/c-$(basename $f).rc)"; grep -a '(fail)' "$O/b-$(basename $f)" | sort -u; echo "-- main:"; grep -a '(fail)' "$O/c-$(basename $f)" | sort -u; done
