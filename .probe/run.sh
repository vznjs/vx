set -eu
V=$PWD; W=$RUNNER_TEMP/nt; mkdir -p $W/.vx $W/node_modules/@vzn; cd $W
curl -sfL https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz | tar xz
export PATH=$W/node-v22.24.0-darwin-arm64/bin:$PATH; node -v; uname -a; sysctl -n hw.ncpu
curl -sfL https://nodejs.org/dist/v22.24.0/node-v22.24.0.tar.gz | tar xz --include '*/test/parallel/*' --include '*/test/es-module/*' --include '*/test/common/*' --include '*/test/fixtures/*' --include '*/lib/*' --include '*/deps/undici/*' --include '*/deps/acorn/*' --include '*/deps/minimatch/*'
for p in vx vx-sandbox; do ln -s $V/packages/$p node_modules/@vzn/$p; done
echo '{"private":true,"workspaces":["plain","box"]}' > package.json; echo node_modules > .gitignore; git init -q
echo "import {sandbox} from '@vzn/vx-sandbox';export default {plugins:[sandbox()]}" > .vx/workspace.ts
for k in plain box; do mkdir $k; cp -R node-v22.24.0/. $k/; cp $V/.probe/run.py $k/; echo "{\"name\":\"$k\",\"version\":\"1.0.0\"}" > $k/package.json
S=; [ $k = box ] && S=",sandbox:{allow:{read:['./','$W/node-v22.24.0-darwin-arm64/'],write:['./'],unixSockets:true,localBinding:true,pty:true}}"
echo "const T={},N=6;for(let i=0;i<N;i++)T['s'+i]={exec:{command:\`python3 run.py \${i} \${N}\`,env:{passThrough:['HOME']}$S}};T.all={dependsOn:Object.keys(T)};export default {tasks:T}" > $k/vx.config.mjs; done
bun $V/packages/vx/src/bin.ts lock
for k in plain box; do bun $V/packages/vx/src/bin.ts run $k#all --concurrency 3 --output-logs errors-only 2>&1 | tail -25 | cut -c1-300; done
python3 $V/.probe/cmp.py
for f in $(python3 $V/.probe/cmp.py | awk 'NR>1{print $1}' | head -40); do b=$(basename $f); echo "=== $b"; tail -14 box/log/f-$b 2>/dev/null | cut -c1-220; done
