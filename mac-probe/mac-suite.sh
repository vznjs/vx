# The core test files that CI leaves out on a Mac, dealt over <n> jobs; failing files run a second time alone.
unset CI GITHUB_ACTIONS FORCE_COLOR; export TMPDIR=$(python3 -c "import os,tempfile;print(os.path.realpath(tempfile.gettempdir()))")
# bash mac-suite.sh <vx checkout> <job 1..n> <n>
cd "$1/packages/vx" || exit 1; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; O=$(mktemp -d)
bun -e 'import {testFiles} from "./scripts/test-shard.ts"; const [i,n]=process.argv.slice(-2).map(Number); const p=new Set(process.env.ALL?[]:[...testFiles("safe",true),...testFiles("unsafe",true)]); console.log([...testFiles("safe"),...testFiles("unsafe")].filter(f=>!p.has(f)&&!/^(perf|memory|bench)/.test(f)).filter((_,k)=>k%n===i-1).join("\n"))' "$2" "$3" > $O/list
echo "$(wc -l < $O/list) files"; export O
one(){ f=$1; perl -e 'alarm 150; exec @ARGV' bun test "./tests/$f" --timeout 30000 > "$O/$f.log" 2>&1; r=$?; [ $r = 0 ] || echo "$f $r" >> $O/bad; }
export -f one; xargs -P 3 -I{} bash -c 'one {}' < $O/list
echo "failed first time: $(cat $O/bad 2>/dev/null | wc -l)"; cat $O/bad 2>/dev/null | while read -r f r; do perl -e 'alarm 150; exec @ARGV' bun test "./tests/$f" --timeout 30000 > "$O/$f.2" 2>&1 < /dev/null; r2=$?
  echo "### $f first $r again $r2"; [ $r2 = 0 ] || { grep -aE '^\(fail\)|^ *[0-9]+ (pass|fail)' "$O/$f.2" | head -12; grep -aE -A14 '^error|Expected|Received' "$O/$f.2" | head -45 | cut -c1-260; }; done
