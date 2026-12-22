#!/usr/bin/env python3
"""vx watch over sandboxed tasks whose write grants name things that do not exist: no cycle of its own, and each edit gives exactly one."""
import os,sys,json,subprocess,tempfile,shutil,re,time,signal
BASE=tempfile.mkdtemp(prefix='wg',dir='/var/tmp'); ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME=BASE+'/home')
WS=BASE+'/ws'; os.makedirs(WS+'/.vx'); os.makedirs(BASE+'/home')
def sh(c): return subprocess.run(c,shell=True,cwd=WS,env=ENV,capture_output=True,text=True)
sh('git init -q .; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore')
open(WS+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
open(WS+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
G=['dist/','dist/x','gen/a/b/','a.txt','*.log','out/*.js','out/**/*.js','../../shared{i}/','../../cov/{i}/','../sib{i}/x/','.cache/','node_modules/.cache/','node_modules/.vite/x.json','~/.t{i}/','src/gen/','src/*.g.ts','{{x,y}}.txt']
CMD={'noop':'cat src/a','make':'cat src/a; {mk}'}
cs=[(g,c) for g in G for c in CMD]
for i,(g,c) in enumerate(cs):
  d=f'{WS}/p/{i}'; os.makedirs(d+'/src'); open(d+'/src/a','w').write(f'v0-{i}\n'); json.dump({'name':f'p{i}'},open(d+'/package.json','w'))
  g=g.format(i=i); f=g.replace('**/','').replace('*','m').replace('{x,y}','x'); f=f+'f' if f.endswith('/') else f
  mk=f'mkdir -p "$(dirname {f})" 2>/dev/null; echo 1 >{f}'
  inn=['src/**'] if c=='make' else ['**']
  json.dumps
  open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':CMD[c].replace('{mk}',mk),'sandbox':{'allow':{'read':['.'],'write':[g]}}},'cache':len(sys.argv)<2,'inputs':{'files':inn+(['!src/gen/**','!src/*.g.ts'] if c=='make' else []),'workspaceFiles':['*.txt'] if c=='noop' else []},'outputs':{'files':[]}}}}))
sh('git add -A'); l=sh('vx lock'); 
if l.returncode: print((l.stdout+l.stderr)[:1500]); sys.exit()
log=open(BASE+'/log','w'); w=subprocess.Popen('exec vx watch --all t --output-logs full',shell=True,cwd=WS,env=ENV,stdout=log,stderr=log)
def cyc():
  t=open(BASE+'/log').read(); return len(re.findall(r'^changed ',t,re.M)),t
def quiet(s=4,mx=40):
  n=cyc()[0]; t0=t=time.time()
  while time.time()-t<s and time.time()-t0<mx:
    time.sleep(.3); m=cyc()[0]
    if m!=n: n=m;t=time.time()
  return n
n=quiet(6); print('cycles at start',n)
if n!=0: print(cyc()[1][-1500:])
for rnd in range(1,3):
  for i in range(0,len(cs),1):
    if i%4!=rnd: continue
    pos=len(cyc()[1]); open(f'{WS}/p/{i}/src/a','w').write(f'v{rnd}-{i}\n'); m=quiet(1.5,15); txt=cyc()[1][pos:]
    if m-n!=1 or f'v{rnd}-{i}' not in txt: print('edit',i,cs[i],'cycles',m-n,'seen',f'v{rnd}-{i}' in txt,re.findall(r'changed.*|\[vx\].*',txt)[:4])
    n=m
print('total cycles',n,'left',sh('git status --porcelain | grep -v " M" | head -20').stdout.split('\n'))
w.send_signal(signal.SIGINT); w.wait(20); shutil.rmtree(BASE)
