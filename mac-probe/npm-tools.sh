#!/bin/bash
# npm-tools.sh [name...] : everyday npm tools, plain against sandboxed (read ['.'], write dist/). Wants /tmp/pt2/node_modules (see list below).
. "$(dirname "$0")/mk.sh"; cp /tmp/pt2/package.json a/package.json; ln -s /tmp/pt2/node_modules a/node_modules; mkdir -p a/test a/uv a/dist
echo 'export const add=(a:number,b:number):number=>a+b; console.log(add(1,2))' >a/src/i.ts; echo 'const {join}=require("path");module.exports=(a,b)=>a+b;console.log(join("a","b"))' >a/src/i.js; echo 'export default (a,b)=>a+b' >a/src/m.mjs
echo 'const add=require("../src/i.js");const http=require("http");test("adds",async()=>{expect(add(1,2)).toBe(3);const s=http.createServer((q,r)=>r.end("x")).listen(0);await new Promise(r=>s.once("listening",r));const r=await fetch("http://localhost:"+s.address().port);expect(await r.text()).toBe("x");s.close()})' >a/test/j.test.js
echo 'const assert=require("assert");describe("a",()=>{it("x",async()=>{const e=require("express")();e.get("/",(q,r)=>r.json({a:1}));await require("supertest")(e).get("/").expect(200)})})' >a/test/m.spec.js
echo 'import test from "ava";test("a",t=>t.pass())' >a/test/a.ava.mjs
echo 'const {test}=require("uvu");const a=require("uvu/assert");test("x",()=>a.is(1,1));test.run()' >a/uv/u.js; echo 'const t=require("tap");t.equal(1,1)' >a/uv/t.js
echo 'module.exports={entry:"./src/i.js",mode:"production",output:{path:__dirname+"/"+process.env.D},module:{rules:[{test:/\.js$/,use:["thread-loader"]}]}}' >a/webpack.config.js
echo '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","target":"es2022","strict":true,"declaration":true,"types":[]},"include":["src/*.ts"]}' >a/tsconfig.json
echo '$c: red; a { color: $c }' >a/src/s.scss; echo 'export default [{rules:{"no-undef":0}}]' >a/eslint.config.mjs; echo '{"rules":{}}' >a/.stylelintrc.json; echo '<script src="../src/i.js"></script>' >a/src/index.html
echo 'const P=require("piscina");const p=new P({filename:__dirname+"/w.js",maxThreads:4});Promise.all([1,2,3,4,5,6].map(i=>p.run(i))).then(r=>{console.log(r.join());process.exit()})' >a/src/pool.js; echo 'module.exports=x=>x*2' >a/src/w.js
echo 'const {Server}=require("socket.io");const io=new Server(0);const s=require("http").createServer();io.attach(s);s.listen(0,()=>{const c=require("socket.io-client")("http://localhost:"+s.address().port);c.on("connect",()=>{console.log("connected",c.io.engine.transport.name);setTimeout(()=>process.exit(),600)});c.on("connect_error",e=>{console.log(e.message);process.exit(1)})})' >a/src/sio.js
echo 'const D=require("better-sqlite3");const d=new D(process.env.D+"/q.db");d.pragma("journal_mode=WAL");d.exec("create table t(a)");d.prepare("insert into t values(1)").run();console.log(d.prepare("select count(*) c from t").get().c)' >a/src/sq.js
echo 'const {open}=require("lmdb");const d=open({path:process.env.D+"/lm"});d.put("a",1).then(async()=>{console.log(d.get("a"));await d.close()})' >a/src/lm.js
echo 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,async()=>{const u="http://127.0.0.1:"+s.address().port;const u2=u.replace("127.0.0.1","localhost");const o=[];for(const x of [u,u2]){o.push((await require("axios").get(x)).data);o.push(await (await import("got")).default(x).text());o.push(await (await (await import("node-fetch")).default(x)).text());o.push(await (await require("undici").request(x)).body.text())}console.log(o.join());process.exit()})' >a/src/cl.js
echo 'require("cluster").isPrimary?(()=>{const c=require("cluster");let n=0;for(let i=0;i<3;i++)c.fork();c.on("listening",()=>{if(++n==3)fetch("http://localhost:47441").then(r=>r.text()).then(t=>{console.log(t);process.exit()})})})():require("http").createServer((q,r)=>r.end("cl")).listen(47441)' >a/src/clu.js
echo 'const {parentPort,Worker,isMainThread,SHARE_ENV}=require("worker_threads");if(isMainThread){let n=0;for(let i=0;i<8;i++)new Worker(__filename).on("message",()=>{if(++n==8)console.log("8")})}else parentPort.postMessage(1)' >a/src/wt.js
python3 - "$@" <<'P'
import json,sys
C=dict(jest='jest --rootDir . test/j.test.js --cacheDirectory $D/jc',jestcov='jest --rootDir . test/j.test.js --coverage --coverageDirectory $D/cov --cacheDirectory $D/jc',mocha='mocha test/m.spec.js --exit',ava='ava test/a.ava.mjs',uvu='uvu uv u.js',tap='tap run uv/t.js --disable-coverage',c8='c8 --reports-dir $D/c8 --temp-directory $D/c8t node src/i.js',nyc='nyc --temp-dir $D/n --report-dir $D/nr --reporter=text node src/i.js',webpack='webpack',rollup='rollup src/m.mjs -d $D -p terser',esbuild='esbuild src/i.ts --bundle --outfile=$D/e.js',parcel='parcel build src/index.html --dist-dir $D/p --cache-dir $D/pc',tsup='tsup src/i.ts --dts --out-dir $D/t',tsc='tsc --outDir $D/tsc --incremental --tsBuildInfoFile $D/i',tsx='tsx src/i.ts',tsnode='node src/i.js',nodemon='perl -e "alarm 3; exec @ARGV" nodemon --watch src -x "node src/i.js"',serve='serve -l 47442 src & wait-on http-get://localhost:47442/i.js && echo up; kill %1',hs='http-server src -p 47443 & wait-on tcp:47443 && echo up; kill %1',eslint='eslint src/i.js --cache --cache-location $D/.e',stylelint='stylelint src/s.scss --custom-syntax postcss-scss || true',sass='sass src/s.scss $D/s.css',sasse='sass-embedded --version; node -e "require(\'sass-embedded\').compileAsync(\'src/s.scss\').then(r=>console.log(r.css))"',prettier='prettier --write $D --log-level warn; prettier --check src/m.mjs --cache --cache-location $D/pp || true',pool='node src/pool.js',sio='node src/sio.js',sqlite='node src/sq.js',lmdb='node src/lm.js',clients='node src/cl.js',cluster='node src/clu.js',wt='node src/wt.js',zx='zx --quiet -e "" || true; node -e "require(\'shelljs\').cp(\'-r\',\'src\',process.env.D+\'/cp\')"',sharp='node -e "require(\'sharp\')({create:{width:9,height:9,channels:3,background:\'red\'}}).png().toFile(process.env.D+\'/a.png\').then(x=>console.log(x.size))"')
import os
t={}
pick=sys.argv[1:] or list(C)
for n in pick:
  for m in('plain','box'):
    d=f'dist/{n}-{m}'
    e={'command':f'export D={d} PATH=$PWD/node_modules/.bin:$PATH; mkdir -p $D; '+C[n],'timeout':'40s'}
    if m=='box':e['sandbox']={'allow':{'localBinding':True,'machLookup':['com.apple.SystemConfiguration.DNSConfiguration','com.apple.SystemConfiguration.configd'],'read':['.','/tmp/pt2/'],'write':[d+'/']}}
    t[n+'-'+m]={'exec':e}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':t}));open('names','w').write('\n'.join(pick)+'\n')
P
vx lock >/dev/null || exit
one(){ n=$1; for m in plain box; do s=$(python3 -c 'import time;print(time.time_ns())'); vx run a#$n-$m --output-logs full >o.$n.$m 2>&1; e=$?; eval "e$m=$e t$m=$((($(python3 -c 'import time;print(time.time_ns())')-s)/100000000))"; done; f=; [ $eplain = $ebox ] || f='!!'; [ $tbox -gt $((tplain*2+10)) ] && f="$f slow"; echo "$f $n: exit $eplain/$ebox, tenths $tplain/$tbox"; [ -n "$f" ] && sed '1,/OUTPUT/d;/Summary/,$d' o.$n.box | cut -c1-220 | head -40; }
export -f one; <names xargs -P 3 -I{} bash -c 'one {}'; echo "logs in $W"
