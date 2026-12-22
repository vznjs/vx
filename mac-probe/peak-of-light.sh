#!/bin/bash
# peak-of-light.sh <vx checkout>: the peak memory vx records for light tasks, with the published binary (npm) and from source; then how many of 12 one-second tasks run at once when each is said to need that much.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null NO_COLOR=1; unset CI GITHUB_ACTIONS
W=$(mktemp -d /var/tmp/pkXXXX); cd $W; git init -q .; echo node_modules >.gitignore; echo '{"private":true,"workspaces":["p"]}' >package.json; mkdir -p p .vx; echo '{"name":"p"}' >p/package.json; echo 1 >p/a
echo 'export default {}' >.vx/workspace.ts
python3 - <<'P'
import json
C={'true':'true','cat':'cat a','node':'node -e 0','py100':'python3 -c "x=bytearray(100<<20)"','sleep1':'sleep 1; cat a'}
T={k:{'exec':{'command':c},'cache':True,'inputs':{'files':['a']},'outputs':{'files':[]}} for k,c in C.items()}
for i in range(12): T[f'w{i}']={'exec':{'command':'sleep 1'},'cache':True,'inputs':{'files':['a']},'outputs':{'files':[]}}
open('p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}))
P
npm i -D @vzn/vx --no-audit --no-fund --silent
for how in binary source; do
  if [ $how = binary ]; then V=./node_modules/.bin/vx; else rm -rf node_modules .vx/cache; mkdir -p node_modules/@vzn; ln -s $1/packages/vx node_modules/@vzn/vx; V="bun $1/packages/vx/src/bin.ts"; fi
  $V lock >/dev/null; for t in true cat node py100; do $V run p#$t --force >/dev/null 2>&1; done
  echo "== $how"; $V last --sql "select task, round(peak_rss_bytes/1048576.0,1) as mb, cpu_ms from entries order by task" --format json | tr '{' '\n' | \grep task
  A=$(echo p#w{0..11}); for i in 1 2; do $V run $A --force --concurrency 12 2>&1 | \grep -E "time |held|memory"; done
  $V last --sql "select max(peak_rss_bytes)/1048576 as mb from entries where task like 'w%'" --format json; $V info | \grep memory
done; rm -rf $W
