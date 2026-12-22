#!/bin/bash
# tee-end.sh : `exec > >(tee log)` in a bash script, and `css & js` with the `wait` forgotten: plain against sandboxed.
. "$(dirname "$0")/mk.sh"
cat >a/build.sh <<'X'
#!/bin/bash
mkdir -p $1; exec > >(tee $1/build.log) 2>&1
for i in $(seq 2000); do echo "line $i of the build output, long enough to fill the pipe"; done
echo "built 2000 files"
X
cat >a/build2.sh <<'X'
#!/bin/bash
mkdir -p $1; exec > >(tee $1/build.log) 2>&1
echo "error: src/x.ts(3,1): type mismatch"; exit 2
X
chmod +x a/*.sh
python3 - <<'P'
import json
T={}
for b in (0,1):
  for k,c in {'tee':'./build.sh dist','teefail':'./build2.sh dist','nowait':"mkdir -p dist; (sleep 0.6; echo 'body{}' >dist/app.css) & echo 'js' >dist/app.js"}.items():
    d=f'dist-{k}-{b}';e={'command':c.replace('dist',d)}
    if b:e['sandbox']={'allow':{'read':['.'],'write':[d+'/']}}
    T[f'{k}{b}']={'exec':e,'inputs':{'files':['src/**']},'outputs':{'files':[d+'/**']},'cache':True}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}))
P
vx lock|tail -4
for b in 0 1; do bad=0; badlog=0; for i in $(seq 15); do vx run a#tee$b --force --output-logs full >o 2>&1; \grep -q "built 2000" o || bad=$((bad+1)); [ "$(wc -l <a/dist-tee-$b/build.log)" = 2001 ] || badlog=$((badlog+1)); done; echo "tee box=$b: end of output missing in $bad of 15, build.log short in $badlog of 15"; tail -5 o
bad=0; for i in $(seq 15); do vx run a#teefail$b --force >o 2>&1; \grep -q "type mismatch" o || bad=$((bad+1)); done; echo "failing script box=$b: the error is missing in $bad of 15"
vx run a#nowait$b >o 2>&1; cat o | tail -12; sleep 1; ls a/dist-nowait-$b; rm -rf a/dist-nowait-$b; vx run a#nowait$b 2>&1 | \grep -i "cached\|tasks"; ls a/dist-nowait-$b; done
