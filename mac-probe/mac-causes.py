#!/usr/bin/env python3
"""mac-causes.py [vx checkout] [N]: the causes behind mac-tools.py. Each case N times, with the grants named; one full frame of each kind."""
import os,json,subprocess,tempfile,shutil,re,sys,collections
SRC=(sys.argv+['/home/user/vx'])[1]; N=int(sys.argv[2]) if len(sys.argv)>2 else 12
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='mc',dir='/var/tmp'); sh=lambda x,t=300: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; git config user.email a@b; git config user.name a; mkdir -p .vx node_modules/@vzn p/src p/dist; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/; echo hello >p/src/a; echo 1 >p/dist/k')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
W=lambda n,s: open(w+'/p/src/'+n,'w').write(s)
W('srv.test.mjs',"import http from 'node:http';import t from 'node:test';import a from 'node:assert';t('answers',async()=>{const s=http.createServer((q,r)=>r.end('hi'));await new Promise(r=>s.listen(0,'127.0.0.1',r));a.equal(await (await fetch('http://127.0.0.1:'+s.address().port)).text(),'hi');s.close()})\n")
W('ut.mjs',"import fs from 'node:fs';try{fs.utimesSync('src/a',1e9,1e9)}catch(e){console.log(e.code)}\n"); W('b.mjs',"import fs from 'node:fs';fs.writeFileSync('dist/o','built');try{fs.readFileSync('hid')}catch{}\n"); W('dns.mjs',"import 'node:dns';console.log(1)\n"); W('fe.mjs',"globalThis.fetch;console.log(1)\n")
open(w+'/p/hid','w').write('secret'); lb={'localBinding':True}; DNS='com.apple.SystemConfiguration.DNSConfiguration'
C=[('node test of a server','node --test src/srv.test.mjs',{**lb}),('same + the machLookup grant','node --test src/srv.test.mjs',{**lb,'machLookup':[DNS]}),('node: import dns','node src/dns.mjs',{}),('node: name fetch only','node src/fe.mjs',{}),('node: fetch file-less url caught','node -e "fetch(\'http://127.0.0.1:9\').catch(()=>console.log(1))"',{}),
('curl --version','curl --version >/dev/null',{}),('curl + machLookup','curl --version >/dev/null',{'machLookup':['com.apple.SystemConfiguration.configd']}),
('touch an input','touch src/a 2>/dev/null; true',{}),('node utimes on an input','node src/ut.mjs',{}),('python utime on an input','python3 -c "import os\ntry: os.utime(\'src/a\')\nexcept OSError as e: print(e.errno)"',{}),
('build that hides a forbidden read','node src/b.mjs',{'read':['src/','package.json']}),('shell that hides a forbidden write','(echo 1 >stray) 2>/dev/null; true',{}),('... and works 100 ms more','(echo 1 >stray) 2>/dev/null; sleep .1',{}),('... and works 1 s more','(echo 1 >stray) 2>/dev/null; sleep 1',{}),('... and works 3 s more','(echo 1 >stray) 2>/dev/null; sleep 3',{}),
('mktemp','f=$(mktemp) && rm $f',{}),('mktemp + advice','f=$(mktemp) && rm $f','ADVICE'),('mktemp -t','f=$(mktemp -t x) && rm $f',{}),('mktemp with a template','f=$(mktemp "$TMPDIR/x.XXXX") && rm $f',{}),('getconf','getconf DARWIN_USER_TEMP_DIR; echo $TMPDIR',{}),
('nslookup','nslookup x.test >/dev/null; true',{}),('nslookup + its fix','nslookup x.test >/dev/null; true',{'network':['local:*']}),('ping','ping -c1 -t1 127.0.0.1 >/dev/null; true',{}),('ping + its fix','ping -c1 -t1 127.0.0.1 >/dev/null; true',{'network':['remote:*']}),('script','script -q /dev/null echo t',{}),('script + pty','script -q /dev/null echo t',{'pty':True}),('du','du -s . >/dev/null',{}),('du + fix','du -s . >/dev/null',{'systemInfo':['vfs.nspace.prevent_materialization']}),
('python urllib','python3 -c "import urllib.request as u;u.getproxies();print(1)"',{}),('git init','git init -q dist/g && rm -rf dist/g',{}),('node cluster','node -e "const c=require(\'cluster\');if(c.isPrimary){c.fork().on(\'exit\',()=>console.log(1))}else process.exit(0)"',{}),('node https','node -e "require(\'https\').get(\'https://127.0.0.1:9\').on(\'error\',()=>console.log(1))"',{}),('ruby','ruby -e "puts 1"',{}),('bun test server','echo \'import {test,expect} from "bun:test";test("x",async()=>{const s=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>new Response("hi")});expect(await (await fetch(s.url)).text()).toBe("hi");s.stop()})\' >dist/a.test.ts; bun test ./dist/a.test.ts',{**lb})]
def frame(o): 
  m=re.search(r'┌─.*?└─[^\n]*',o,re.S); return (m.group(0) if m else o)[:1300]
adv=None; shown=set()
for i,(k,c,a) in enumerate(C):
  if a=='ADVICE': a={'write':['dist/',*(adv or [])]}
  s={'allow':{'read':['.'],'write':['dist/'],**a}}
  open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':c,'sandbox':s},'inputs':{'files':['src/**']},'outputs':{'files':['dist/o']} if k.startswith('build') else {'files':[]},'cache':True}}}))
  r=sh('vx lock')
  if r.returncode: print(f'## {k}: LOCK REFUSES',re.sub(r'\s+',' ',r.stdout+r.stderr)[:300],flush=True); continue
  ok=0; L=collections.Counter(); bad=''
  for n in range(N):
    r=sh('vx run p#t --force --output-logs full 2>&1 </dev/null'); ok+=r.returncode==0
    if r.returncode: bad=r.stdout
    for l in r.stdout.split('\n'):
      if re.search(r' deny(\(1\)| )|fix:|sandbox (hid|refused)',l): L[re.sub(r'\(\d+\) ','() ',l.strip())[:330]]+=1
  hit=sh('vx run p#t 2>&1 </dev/null').stdout; print(f'## {k}: passed {ok} of {N}; then without --force: {"up-to-date" if re.search("up-to-date|cached|restored|1✓",hit) else "ran"}'); [print('    ',v,l) for l,v in L.most_common(5)]
  if k=='mktemp': adv=[json.loads('"'+x+'"') for x in re.findall(r"write: \['([^']+)'\]",bad)]; print('     advice',adv)
  key=re.sub(r'.*deny','',next(iter(L),k))[:30]
  if bad and key not in shown and len(shown)<9: shown.add(key); print('    |',frame(bad).replace('\n','\n    | '))
  sys.stdout.flush()
shutil.rmtree(w,ignore_errors=True)
