#!/usr/bin/env python3
"""mac-tools.py [vx checkout] [times]: ordinary commands that pass plain; sandboxed with the grants a user would write, how many of N runs pass, and what is refused."""
import os,json,subprocess,tempfile,shutil,re,sys,collections
SRC=(sys.argv+['/home/user/vx'])[1]; N=int((sys.argv+['','','6'])[2] or 6) if len(sys.argv)>2 else 6
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='mt',dir='/var/tmp'); sh=lambda x,t=300: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; git config user.email a@b; git config user.name a; mkdir -p .vx node_modules/@vzn p/src p/dist; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/; echo hello >p/src/a; echo 1 >p/dist/k')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
W=lambda n,s: open(w+'/p/src/'+n,'w').write(s)
W('srv.py',"import http.server,threading,urllib.request as u\ns=http.server.HTTPServer(('127.0.0.1',0),http.server.SimpleHTTPRequestHandler)\nthreading.Thread(target=s.serve_forever,daemon=True).start()\nprint(u.urlopen('http://127.0.0.1:%d/'%s.server_port).status)\n")
W('cli.py',"import urllib.request as u\ntry: u.urlopen('http://x.test/',timeout=2)\nexcept Exception as e: print('no net')\n")
W('srv.mjs',"import http from 'node:http';const s=http.createServer((q,r)=>r.end('hi')).listen(0,'127.0.0.1',async()=>{console.log(await (await fetch('http://127.0.0.1:'+s.address().port)).text());s.close()})\n")
W('t.test.mjs',"import t from 'node:test';import a from 'node:assert';import os from 'node:os';t('x',()=>{a.ok(os.cpus().length&&os.totalmem()&&os.hostname()&&os.userInfo().username&&os.networkInterfaces())})\n")
W('w.mjs',"import {Worker} from 'node:worker_threads';import cp from 'node:child_process';new Worker('console.log(1)',{eval:true});console.log(cp.execSync('uname').toString())\n")
W('fetch.mjs',"try{await fetch('http://x.test/')}catch{console.log('no net')}\n")
W('ut.mjs',"import fs from 'node:fs';try{fs.utimesSync('src/a',1e9,1e9)}catch(e){console.log(e.code)}\n")
W('x.c','#include <stdio.h>\nint main(){puts("c");return 0;}\n'); W('x.swift','print("s")\n'); W('watch.mjs',"import fs from 'node:fs';const w=fs.watch('src',{recursive:true});setTimeout(()=>{w.close();console.log('w')},200)\n")
lb={'localBinding':True}
C={'node':('node -e "console.log(1)"',{}),'node --test':('node --test src/t.test.mjs',{}),'worker+child':('node src/w.mjs',{}),'node fs.watch':('node src/watch.mjs',{}),'node server':('node src/srv.mjs',lb),'node fetch, caught':('node src/fetch.mjs',{}),'node fetch, ignored':('node src/fetch.mjs',{'I':['x.test:80','x.test:443']}),
'python':('python3 -c "print(1)"',{}),'python platform':('python3 -c "import platform,os,socket,getpass,locale,multiprocessing as m;print(platform.platform(),m.cpu_count())"',{}),'python pool':('python3 -c "import multiprocessing as m\nif __name__==\'__main__\':\n  p=m.Pool(2);print(p.map(abs,[1,-2]));p.close()"',{}),'python server':('python3 src/srv.py',lb),'python urllib, ignored':('python3 src/cli.py',{'I':['x.test:80','x.test:443']}),'python tempfile':('python3 -c "import tempfile;f=tempfile.NamedTemporaryFile();f.write(b\'1\');print(1)"',{}),
'curl ignored':('curl -s -m 2 http://x.test/ || true',{'I':['x.test:80','x.test:443']}),'curl allowed host down':('curl -s -m 2 http://localhost:59999/ || true',{'network':['localhost:59999']}),'curl file':('curl -s file://$PWD/src/a',{}),'curl --version':('curl --version >/dev/null',{}),
'git status':('git status --short >/dev/null; true',{'read':['.','../.git']}),'git log':('git log -1 2>/dev/null; true',{'read':['.','../.git']}),'bun':('bun -e "console.log(1)"',{}),'bun test':('echo \'import {test} from "bun:test";test("x",()=>{})\' >dist/a.test.ts; bun test ./dist/a.test.ts',{}),
'cc':('cc src/x.c -o dist/x && dist/x',{}),'swift':('swiftc src/x.swift -o dist/s && dist/s',{}),'make':('printf "all:\\n\\t@echo m\\n" | make -f -',{}),'open -R':('true; which open',{}),'date tz':('date; TZ=Asia/Tokyo date',{}),'defaults':('defaults read -g AppleLocale; true',{}),'sw_vers':('sw_vers',{}),'sysctl':('sysctl -n hw.ncpu',{}),'uname':('uname -a',{}),'hostname':('hostname',{}),'id':('id; whoami',{}),'ps':('ps -o pid= -p $$; true',{}),'df':('df . >/dev/null',{}),'du':('du -s . >/dev/null',{}),'find':('find . -name a',{}),'sort big':('seq 200000 | sort -R | wc -l',{}),'sed -i':("cp src/a dist/a; sed -i '' s/h/j/ dist/a; cat dist/a",{}),'tar':('tar cf dist/t.tar src; tar tf dist/t.tar',{}),'zip':('zip -qr dist/z.zip src; unzip -l dist/z.zip >/dev/null',{}),'cp -R':('cp -R src dist/s2; cp -pR src dist/s3; rm -rf dist/s2 dist/s3',{}),'rsync':('rsync -a src/ dist/r/',{}),'ditto':('ditto src dist/d',{}),'install':('install -m 755 src/a dist/i',{}),'ln':('ln -sf ../src/a dist/l; ln -f src/a dist/h; true',{}),'touch input':('touch src/a 2>/dev/null; true',{}),'touch -c':('touch -c src/a 2>/dev/null; true',{}),'node utimes':('node src/ut.mjs',{}),'touch -r':('touch -r src/x.c src/a 2>/dev/null; true',{}),'chmod input':('chmod 644 src/a 2>/dev/null; true',{}),'xattr':('xattr -l src/a; true',{}),'mktemp':('f=$(mktemp); echo 1 >$f; mktemp -d',{}),'perl':('perl -e "print 1"',{}),'ruby':('ruby -e "puts 1"',{}),'java':('java -version 2>&1 | head -1',{}),'go':('go version',{}),'security':('security list-keychains; true',{}),'say':('which say',{}),'osascript':('osascript -e "1+1"; true',{}),'file':('file src/a',{}),'openssl':('openssl rand -hex 4; openssl version',{}),'nslookup':('nslookup x.test >/dev/null; true',{'I':['x.test:80','x.test:443']}),'ping':('ping -c1 -t1 127.0.0.1 >/dev/null; true',{}),'tput':('tput cols; true',{}),'script':('script -q /dev/null echo t',{}),'env':('env | grep -c =',{}),'locale':('locale',{}),'plutil':('echo "{}" >dist/j; plutil -convert xml1 -o - dist/j',{}),'xcrun':('xcrun --find clang',{}),'codesign':('cp /bin/ls dist/ls; codesign -s - -f dist/ls',{}),'sqlite':('sqlite3 dist/q.db "create table if not exists t(a);select 1"',{}),'esc':('sh -c "exit 0"',{}),'ssh -V':('ssh -V',{}),'less':('less src/a',{}),'awk':("awk '{print}' src/a",{})}
T={}
for i,(k,(c,a)) in enumerate(C.items()):
  a=dict(a); ig=a.pop('I',None); s={'allow':{'read':['.'],'write':['dist/'],**a}}
  if ig: s['ignore']={'network':ig}
  T[f't{i}']={'exec':{'command':c,'sandbox':s}}; T[f'p{i}']={'exec':{'command':c}}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print(r.stdout[-1500:],r.stderr[-900:]); raise SystemExit
bad=0
for i,k in enumerate(C):
  if sh(f'vx run p#p{i} 2>&1 </dev/null').returncode: print('plain fails:',k); continue
  ok=0; L=collections.Counter(); last=''
  for n in range(N):
    r=sh(f'vx run p#t{i} --output-logs full 2>&1 </dev/null'); o=r.stdout; ok+=r.returncode==0
    if r.returncode: last=o
    for l in o.split('\n'):
      if re.search(r' deny(\(1\)| )|fix:|sandbox hid',l): L[re.sub(r'\(\d+\) ','() ',l.strip())[:210]]+=1
  if ok!=N or L: bad+=ok!=N; print(f'## {k}: passed {ok} of {N}'); [print('    ',c,l) for l,c in L.most_common(7)]
  if ok!=N and not L: print('     ',last[:700].replace('\n','\n      '))
  sys.stdout.flush()
print('commands',len(C),'not always passing',bad); shutil.rmtree(w,ignore_errors=True)
