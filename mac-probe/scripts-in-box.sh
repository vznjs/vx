#!/bin/bash
# scripts-in-box.sh : a task that runs a package.json script through a package manager, plain against sandboxed with read ['.'], write ['dist/'].
. "$(dirname "$0")/mk.sh"; export HOME=$(mktemp -d /var/tmp/ph.XXXX)
cat >a/package.json <<'X'
{"name":"a","version":"1.0.0","type":"module","scripts":{"prebuild":"echo pre","build":"node b.mjs","postbuild":"echo post","fail":"exit 3","bin":"tool x"},"packageManager":"pnpm@12.4.2"}
X
echo 'import fs from "node:fs";fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/o","1");console.log("built",process.env.npm_package_name)' >a/b.mjs
mkdir -p node_modules/.bin a/node_modules/.bin; printf '#!/usr/bin/env node\nconsole.log("tool",process.argv.slice(2).join())\n' >node_modules/.bin/tool; chmod +x node_modules/.bin/tool
cat >gen.py <<'P'
import json,sys
C={'npm':'npm run build','npms':'npm run -s build','npmfail':'npm run fail','npmbin':'npm run bin','npx':'npx --no-install tool y','npmexec':'npm exec --no -- tool z','pnpm':'pnpm run build','pnpmexec':'pnpm exec tool q','pnpmfail':'pnpm run fail','yarn':'yarn run build','bun':'bun run build','bunx':'bunx --no-install tool w','noderun':'node --run build','nodefail':'node --run fail'}
T={}
for k,c in C.items():
  for b in 'pb':
    e={'command':c}
    if b=='b':e['sandbox']={'allow':{'read':['.'],'write':['dist/']}}
    T[k+b]={'exec':e}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}));open('keys','w').write(' '.join(C))
P
python3 gen.py; vx lock | tail -3
one(){ k=$1; for b in p b; do s=$(date +%s%N); vx run a#$k$b --output-logs full >o.$k$b 2>&1; e=$?; echo "$k$b exit $e $(( ($(date +%s%N)-s)/1000000 ))ms: $(sed -n '/OUTPUT/,/└/p' o.$k$b | grep -vE 'OUTPUT|└|^ *$' | cut -c1-260 | head -9 | tr '\n' '~')"; done; }
for k in $(cat keys); do one $k; done; ls -A $HOME $HOME/.npm 2>/dev/null; rm -rf $HOME
