#!/bin/bash
# measure.sh CHECKOUT: tasks that use a known amount of cpu time and memory, against what `vx last` keeps.
R=$1; W=$(mktemp -d /var/tmp/meXXXXXX); cd "$W"
mkdir -p .vx packages/a/src node_modules/@vzn; ln -s "$R/packages/vx" node_modules/@vzn/vx
echo '{"name":"r","private":true,"workspaces":["packages/*"]}' > package.json; echo '{"name":"a","version":"1.0.0"}' > packages/a/package.json
printf '.vx/cache\nnode_modules\n' > .gitignore
printf "import { defineWorkspace } from '@vzn/vx'\nexport default defineWorkspace({})\n" > .vx/workspace.ts
cat > packages/a/burn.py <<'X'
import sys,time,resource,os
cpu=float(sys.argv[1]); mb=int(sys.argv[2]); b=bytearray(mb*1048576)
for i in range(0,len(b),4096): b[i]=1
while time.process_time()<cpu: pass
time.sleep(0.4)
X
cat > packages/a/vx.config.ts <<'X'
import { defineProject } from '@vzn/vx'
const t = (command, dependsOn = []) => ({ dependsOn, exec: { command } })
export default defineProject({ tasks: {
  one: t('python3 burn.py 1 150'),
  kids: t('python3 burn.py 0.6 100 & python3 burn.py 0.6 100 & wait', ['one']),
  deep: t('sh -c "sh -c \'python3 burn.py 0.8 200; true\'; true"', ['kids']),
  short: t('python3 burn.py 0.05 20', ['deep']),
  many: t('i=0; while [ $i -lt 40 ]; do python3 -c "sum(range(400000))"; i=$((i+1)); done', ['short']),
  orphan: t('(python3 burn.py 0.7 60 >/dev/null 2>&1 &) ; sleep 1.6', ['many']),
  all: { dependsOn: ['one','kids','deep','short','many','orphan'] } } })
X
git init -q; vx(){ bun "$R/packages/vx/src/bin.ts" "$@"; }; vx lock >/dev/null || exit 1; git add -A; git commit -qm x
s=$(date +%s%N); (cd packages/a; time bash -c 'i=0; while [ $i -lt 40 ]; do python3 -c "sum(range(400000))"; i=$((i+1)); done') 2>&1 | tr '\n' ' '; echo "<- many, by the shell's own clock"
echo "really: one 1.0 s/150+ MB, kids 1.2/200+, deep 0.8/200+, short 0.05/20+, orphan 0.7/60+ (python itself adds ~10 MB, ~0.03 s)"
vx run packages/a#all 2>&1 | grep -E "failed|warn|\[vx\]" ; vx last --format json > l.json; bun -e 'const j=await Bun.file("l.json").json(); const f=(o)=>Array.isArray(o)?o:Object.values(o).find(Array.isArray); for (const t of (j.tasks??f(j))) console.log(JSON.stringify(Object.fromEntries(Object.entries(t).filter(([k])=>/id|name|task|cpu|mem|rss|duration/i.test(k)))))'
