# The other packages' test files, on a Mac: failing ones run a second time alone. bash mac-suite-pkgs.sh <vx checkout> <job 1..n> <n>
unset CI GITHUB_ACTIONS FORCE_COLOR; export TMPDIR=$(python3 -c "import os,tempfile;print(os.path.realpath(tempfile.gettempdir()))")
cd "$1" || exit 1; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null ROOT=$PWD O=$(mktemp -d)
find packages private -name '*.test.ts' -not -path '*/node_modules/*' -not -path 'packages/vx/*' -not -path 'private/vx-docs/*' -not -path 'private/vx-conformance/*' -not -path 'private/vx-bench/*' | grep -vE 'live|docker' | sort | awk -v i="$2" -v n="$3" 'NR%n==i-1' > $O/list
echo "$(wc -l < $O/list) files"
run1(){ p=$(echo "$1" | cut -d/ -f1,2); cd "$ROOT/$p" && perl -e 'alarm 150; exec @ARGV' bun test "./${1#$p/}" --timeout 30000 < /dev/null; }
one(){ run1 "$1" > "$O/$(echo $1 | tr / _).log" 2>&1; r=$?; [ $r = 0 ] || echo "$1 $r" >> $O/bad; }
export -f one run1; xargs -P 3 -I{} bash -c 'one {}' < $O/list
echo "failed first time: $(cat $O/bad 2>/dev/null | wc -l)"; cat $O/bad 2>/dev/null | while read -r f r; do (run1 "$f") > "$O/again" 2>&1; r2=$?
  echo "### $f first $r again $r2"; [ $r2 = 0 ] || { grep -aE '^\(fail\)|^ *[0-9]+ (pass|fail)' "$O/again" | head -12; grep -aE -A14 '^error|Expected|Received' "$O/again" | head -45 | cut -c1-260; }; done
