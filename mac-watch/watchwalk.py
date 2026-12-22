#!/usr/bin/env python3
"""watchwalk.py <vx checkout> <seed> <steps> [--poll]: random saves the way editors, git and shells make them, under one vx watch; after each, the output on disk must equal the sources."""
import os,sys,json,subprocess,tempfile,random,re,time,signal,unicodedata
SRC,SEED,N=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]); X=sys.argv[4:]
R=random.Random(SEED); BASE=os.path.realpath(tempfile.mkdtemp(prefix='ww')); WS=BASE+'/ws'
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME=BASE+'/home'); [ENV.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV')]
VX=f'bun {SRC}/packages/vx/src/bin.ts'
os.makedirs(BASE+'/home'); os.makedirs(WS+'/.vx')
def sh(c): return subprocess.run(c,shell=True,cwd=WS,env=ENV,capture_output=True,text=True)
def w(p,s): os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
sh(f'git init -q -b main; git config user.email a@b.c; git config user.name t; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx')
w(WS+'/.gitignore','node_modules\ndist\n.vx/cache\n.vx/tmp\n'); w(WS+'/package.json','{"name":"r","private":true}'); w(WS+'/.vx/workspace.ts','export default {}')
P=['a','b','c']
LIST="find src -type f ! -name '.*' ! -name '*~' ! -name '*.tmp' | LC_ALL=C sort | while IFS= read -r f; do printf '%s=' \"$f\"; cat \"$f\"; done"
for i,p in enumerate(P):
  d=f'{WS}/packages/{p}'; w(d+'/package.json','{"name":"%s"}'%p); w(d+'/src/x.txt',p+'0\n'); w(d+'/src/sub/y.txt',p+'0\n')
  dep=P[i-1] if i else None
  w(d+'/vx.config.mjs','export default '+json.dumps({'tasks':{'build':{**({'dependsOn':[f'packages/{dep}#build']} if dep else {}),'exec':{'command':f"mkdir -p dist; {{ {LIST}; "+(f'cat ../{dep}/dist/o; ' if dep else '')+'} > dist/o'},'cache':True,'inputs':{'files':['src/**','!**/.*','!**/*~','!**/*.tmp']},'outputs':{'files':['dist/**']}}}}))
sh('git add -A; git commit -qm 0'); l=sh(VX+' lock')
if l.returncode: print(l.stdout+l.stderr); sys.exit(2)
sh('git add -A; git commit -qm 1; git checkout -qb other; echo other > packages/a/src/x.txt; mkdir packages/b/src/onlyother; echo z > packages/b/src/onlyother/z.txt; git rm -q packages/c/src/x.txt; git add -A; git commit -qm o; git checkout -q main')
def want():
  o=''
  for p in P:
    s=f'{WS}/packages/{p}'; fs=[]
    for r,_,f in os.walk(s+'/src'): fs+=[os.path.relpath(os.path.join(r,x),s) for x in f if not x.startswith('.') and not x.endswith(('~','.tmp')) and not os.path.islink(os.path.join(r,x))]
    o=''.join(f+'='+open(s+'/'+f).read() for f in sorted(fs,key=os.fsencode))+o
    yield p,o
def ok():
  try: return all(open(f'{WS}/packages/{p}/dist/o').read()==o for p,o in want())
  except (FileNotFoundError,NotADirectoryError): return False
log=open(BASE+'/log','w'); W=subprocess.Popen('exec '+VX+' watch --all build '+' '.join(X),shell=True,cwd=WS,env=ENV,stdout=log,stderr=log)
def wait(t):
  e=time.time()+t
  while time.time()<e:
    if ok(): return True
    if W.poll() is not None: return False
    time.sleep(.05)
  return False
if not wait(40): print('START',open(BASE+'/log').read()[-1500:]); W.kill(); sys.exit(1)
n=0
def body():
  global n; n+=1; return f'v{n}\n'
def files(): 
  o=[]
  for p in P:
    for r,_,f in os.walk(f'{WS}/packages/{p}/src'): o+=[os.path.join(r,x) for x in f if not x.startswith('.')]
  return o
def dirs(): return [r for p in P for r,_,_ in os.walk(f'{WS}/packages/{p}/src')]
def f(): return R.choice(files() or [w(WS+'/packages/a/src/x.txt','r\n') or WS+'/packages/a/src/x.txt'])
def new(): return R.choice(dirs())+'/'+R.choice(['n','M','Zé','with space','q[1]'])+str(R.randint(0,5))+'.txt'
def atomic(): p=f(); w(p+'.tmp',body()); os.rename(p+'.tmp',p)
def vim(): p=f(); b=body(); os.rename(p,p+'~'); w(p,b); os.unlink(p+'~')
def trunc(): p=f(); h=open(p,'w'); time.sleep(R.choice([0,.02,.2])); h.write(body()); h.close()
def deep(): d=R.choice(dirs()); w(d+'/'+'/'.join(R.choice('pqr') for _ in range(R.randint(1,4)))+'/k.txt',body())
def mvd():
  ds=[d for d in dirs() if not d.endswith('/src')]
  if ds: d=R.choice(ds); os.rename(d,d+'m')
def mvd_edit():
  ds=[d for d in dirs() if not d.endswith('/src')]
  if ds: d=R.choice(ds); os.rename(d,d+'k'); time.sleep(R.choice([0,.1,1.5])); w(d+'k/'+'e.txt',body())
def caseren(): p=f(); b,e=os.path.split(p); os.rename(p,b+'/'+(e.swapcase() if not e.swapcase().endswith('~') else e))
def nfd(): d=R.choice(dirs()); w(d+'/'+unicodedata.normalize(R.choice(['NFC','NFD']),'é')+'.txt',body())
def rmf(): os.unlink(f())
def burst():
  for _ in range(R.randint(5,60)): w(R.choice([f,new])(),body())
def slowburst():
  for _ in range(R.randint(3,12)): w(f(),body()); time.sleep(R.choice([.03,.15,.4]))
def sw(): sh('git stash -qu; git checkout -q '+('other' if sh('git branch --show-current').stdout.strip()=='main' else 'main')+R.choice(['','; git stash pop -q || git checkout -q -f; git stash drop -q; git reset -q --hard']))
def commit(): sh('git add -A; git commit -qm w')
def outdel(): os.unlink(f'{WS}/packages/{R.choice(P)}/dist/o') if ok() else 0
def sed(): p=f(); subprocess.run(['perl','-pi','-e',f's/$/{R.randint(0,9)}/',p])
def outoutside(): p=f(); q=BASE+'/tmpf'; w(q,body()); os.rename(q,p)
def swapd():
  ds=dirs()[1:]
  if len(ds)>1:
    a,b=R.sample(ds,2)
    if not a.startswith(b+'/') and not b.startswith(a+'/') and not a.endswith('/src') and not b.endswith('/src'): os.rename(a,BASE+'/t'); os.rename(b,a); os.rename(BASE+'/t',b)
OPS=[lambda:w(f(),body()),lambda:w(new(),body()),atomic,vim,trunc,deep,mvd,mvd_edit,caseren,nfd,rmf,burst,slowburst,sw,commit,sed,outoutside,swapd]
NM=['edit','new','atomic','vim','trunc','deep','mvd','mvd_edit','caseren','nfd','rmf','burst','slowburst','sw','commit','sed','outside','swapd']
lat={};bad=0
for s in range(N):
  k=R.randrange(len(OPS))
  try: OPS[k]()
  except (OSError,UnicodeError) as e: pass
  t=time.time(); r=wait(12); lat.setdefault(NM[k],[]).append(time.time()-t)
  if not r:
    bad+=1; print('STALE seed',SEED,'step',s,NM[k],[(p,o==(open(f'{WS}/packages/{p}/dist/o').read() if os.path.exists(f'{WS}/packages/{p}/dist/o') else None)) for p,o in want()]); print(open(BASE+'/log').read()[-900:]); print(sh('git status --porcelain|head -20').stdout)
    w(f(),body()); print('recovers after another edit:',wait(15))
    if bad>2 or W.poll() is not None: break
  time.sleep(R.choice([0,0,.3,2]))
time.sleep(1); print('seed',SEED,'steps',s+1,'bad',bad,'left right',ok(),'slowest',{k:round(max(v),2) for k,v in lat.items()})
t=time.time(); W.send_signal(signal.SIGINT)
try: print('ctrl-c exit',W.wait(20),round(time.time()-t,2))
except subprocess.TimeoutExpired: print('CTRL-C HANG'); W.kill()
