#!/bin/bash
# same-pid.sh [tasks] [reps]: tasks in parallel update one shared tool cache in ~/.cache with npm's write-file-atomic (needs /tmp/wfa with it installed), plain against sandboxed.
. "$(dirname "$(readlink -f "$0")")/mk.sh"; T=${1:-8}; R=${2:-6}
mkdir -p $HOME/.cache/tool; cp -r /tmp/wfa/node_modules/. node_modules/; echo '{"name":"a","type":"commonjs"}'>a/package.json
cat >a/w.js <<'J'
const w=require('write-file-atomic'),fs=require('fs');const f=process.env.HOME+'/.cache/tool/index.json';let bad={};
(async()=>{for(let i=0;i<60;i++){const body=JSON.stringify({by:process.argv[2],i,pad:'x'.repeat(20000+Math.random()*200000)});
try{await w(f,body)}catch(e){bad['write '+e.code]=(bad['write '+e.code]||0)+1}
try{JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){const k='read '+(e.code||'broken JSON');bad[k]=(bad[k]||0)+1}}
console.log('pid',process.pid,JSON.stringify(bad));process.exit(Object.keys(bad).length?1:0)})()
J
python3 - $T <<'P'
import sys,json
t={}
for i in range(int(sys.argv[1])):
  t[f'p{i}']={'exec':{'command':f'node w.js {i}'}}; t[f'b{i}']={'exec':{'command':f'node w.js {i}','sandbox':{'allow':{'read':['.','../node_modules'],'write':['~/.cache/tool/']}}}}
t['plain']={'dependsOn':[k for k in t if k[0]=='p']}; t['box']={'dependsOn':[k for k in t if k[0]=='b']}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':t}))
P
vx lock 2>&1 | grep -A4 ✗; for g in plain box; do for r in $(seq $R); do rm -f $HOME/.cache/tool/*; vx run a#$g --concurrency $T --output-logs full 2>&1 | grep -oE "^pid .*" | sed "s/pid [0-9]*/${g} $( [ $g = box ] && echo 'pid &' )/"; done | sort | uniq -c | sort -rn | head -8; done
