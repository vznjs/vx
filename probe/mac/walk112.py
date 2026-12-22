import os as _o; VXR=_o.environ['VXREPO']
import os,random,subprocess,sys,json,shutil,re
seed=int(sys.argv[1]); steps=int(sys.argv[2]); R=random.Random(seed)
W=f'/private/tmp/dcw/ev{seed}'; C=f'/private/tmp/dcw/evc{seed}'
base={k:v for k,v in os.environ.items() if k in('PATH','HOME','LANG')}; base.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
sh=lambda c,cwd,env: subprocess.run(c,shell=True,cwd=cwd,env=env,capture_output=True,timeout=60)
shutil.rmtree(W,ignore_errors=True); os.makedirs(W+'/.vx'); os.makedirs(W+'/node_modules/@vzn')
for q in os.listdir(VXR+'/packages'): os.symlink(VXR+'/packages/'+q,W+'/node_modules/@vzn/'+q)
open(W+'/.gitignore','w').write('node_modules\nout\nrt\n'); open(W+'/.vx/workspace.ts','w').write("import { defineWorkspace } from '@vzn/vx/config'\nexport default defineWorkspace({})")
N=['V_A','V_B','V_AB','V_a','W_A','W_AB','X']; VAL=['','0','1',' ','a b','a\nb','a=b','é','é','*','$X','"q"',"'",'\\','x'*300,'1 ','\t','a\\nb','true']
host={}; rt={'packages/a':'r0','packages/b':'r0'}
def pat(): return R.choice(N+['V_*','*_A','V_*B','W*'])
def cfgs():
  return {p:dict(env=sorted({pat() for _ in range(R.randint(0,3))}),pas=sorted({pat() for _ in range(R.randint(0,2))}),d={R.choice(N):R.choice(VAL) for _ in range(R.randint(0,2))},run=R.random()<.4,forge=R.random()<.2) for p in('packages/a','packages/b')}
def m(pats,n): return any(re.fullmatch(p.replace('*','[A-Za-z0-9_]*'),n) for p in pats)
def write(cf):
  for p,c in cf.items():
    os.makedirs(f'{W}/{p}/src',exist_ok=True); open(f'{W}/{p}/src/a','w').write('a')
    # names the key vouches for
    names=[n for n in N if n in c['d'] or m(c['env'],n)]
    prog="mkdir -p out; node -e "+json.dumps("const o={};for(const n of %s)o[n]=n in process.env?process.env[n]:null;require('fs').writeFileSync('out/e.json',JSON.stringify(o))"%json.dumps(names).replace('"',"'"))
    if c['run']: prog+="; cat rt > out/rt"
    if p.endswith('b'): prog+="; cat ../a/out/* > out/up"
    t=dict(exec=dict(command=prog,env=dict(passThrough=c['pas'],define=c['d'])),inputs=dict(files=['src/**'],env=c['env'],**({'runtime':['cat rt']} if c['run'] else {})),outputs=dict(files=['out/**']),cache=True)
    if p.endswith('b'): t['dependsOn']=['packages/a#t']
    open(f'{W}/{p}/vx.config.ts','w').write("import { defineProject } from '@vzn/vx/config'\nexport default defineProject({ tasks: { t: "+json.dumps(t)+" } })")
def outs(r):
  o={}
  for b,_,fs in os.walk(r+'/packages'):
    for f in fs:
      if '/out' in b: o[os.path.relpath(b+'/'+f,r)]=open(b+'/'+f).read()
  return o
cf=cfgs(); hits=0
sh('git init -q',W,base)
for s in range(steps):
  op=R.choice(['set','set','unset','swap','cfg','rt','old']) if s else 'cfg'
  if op=='set': host[R.choice(N)]=R.choice(VAL)
  elif op=='unset' and host: host.pop(R.choice(sorted(host)))
  elif op=='swap': a,b=R.sample(N,2); x,y=host.get(a),host.get(b); [host.pop(k,None) for k in(a,b)]; host.update({k:v for k,v in((a,y),(b,x)) if v is not None})
  elif op=='rt': rt[R.choice(list(rt))]=R.choice(['r0','r1','r2'])
  elif op=='cfg':
    cf=cfgs(); write(cf); l=sh('vx lock',W,base)
    if l.returncode: 
      msg=(l.stdout+l.stderr).decode()[:420]
      if s==0 or True: print('refused',seed,s,re.sub(r'\s+',' ',msg)[:220]); cf={p:dict(env=['V_*'],pas=[],d={},run=False,forge=False) for p in cf}; write(cf); sh('vx lock',W,base)
  for p in rt: open(f'{W}/{p}/rt','w').write(rt[p])
  e={**base,**host}
  r=sh('vx run t --all',W,e); hits+= b'cached' in r.stdout or '✓'.encode() in r.stdout
  shutil.rmtree(C,ignore_errors=True); subprocess.run(['cp','-a',W,C]); [shutil.rmtree(f'{C}/{p}/out',ignore_errors=True) for p in rt]
  c=sh('vx run t --all --no-cache',C,e); a,b=outs(W),outs(C)
  if a!=b or r.returncode or c.returncode:
    print('DIFF',seed,s,op,r.returncode,c.returncode,{k:(a.get(k),b.get(k)) for k in set(a)|set(b) if a.get(k)!=b.get(k)},host,json.dumps(cf),r.stdout.decode()[-600:] if r.returncode else ''); break
print('seed',seed,'steps',s+1,'runs with hits',hits)
