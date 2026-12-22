import os as _o; VXR=_o.environ['VXREPO']
import os,random,subprocess,sys,json,shutil,time
seed=int(sys.argv[1]); steps=int(sys.argv[2]); R=random.Random(seed)
W=f'/private/tmp/dcw/rf{seed}'; C=f'/private/tmp/dcw/rfc{seed}'
env={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','NO_COLOR':'1','GIT_AUTHOR_NAME':'t','GIT_AUTHOR_EMAIL':'a@b.c','GIT_COMMITTER_NAME':'t','GIT_COMMITTER_EMAIL':'a@b.c'}
for k in('CI','GITHUB_ACTIONS'): env.pop(k,None)
def sh(c,cwd,**k): return subprocess.run(c,shell=True,cwd=cwd,env={**env,**k},capture_output=True,text=True,timeout=60)
shutil.rmtree(W,ignore_errors=True); os.makedirs(W+'/.vx'); os.makedirs(W+'/node_modules/@vzn')
for q in os.listdir(VXR+'/packages'): os.symlink(VXR+'/packages/'+q,W+'/node_modules/@vzn/'+q)
open(W+'/.gitignore','w').write('node_modules\nout\n')
open(W+'/.vx/workspace.ts','w').write("import { defineWorkspace } from '@vzn/vx/config'\nimport { bun } from '@vzn/vx-lockfile'\nexport default defineWorkspace({ plugins: [bun()] })")
# state: dir -> {name,deps(set of names),tasks {build:name},src{file:content}}
P={}; names=['ui','lib','app','api','web']
for i,n in enumerate(names): P[f'packages/{n}']=dict(name='@x/'+n,deps=set('@x/'+m for m in names[:i] if R.random()<.5),src={'a.txt':n},cmd=0)
B='build'
def write():
  names_={p['name'] for p in P.values()}
  json.dump({'name':'r','private':True,'workspaces':['packages/*','libs/*']},open(W+'/package.json','w'))
  for d in ('packages','libs'):
    for q in os.listdir(f'{W}/{d}') if os.path.isdir(f'{W}/{d}') else []:
      if f'{d}/{q}' not in P: shutil.rmtree(f'{W}/{d}/{q}')
  shutil.rmtree(W+'/node_modules/@x',ignore_errors=True)
  for d,p in P.items():
    os.makedirs(f'{W}/{d}/src',exist_ok=True)
    for f in os.listdir(f'{W}/{d}/src'):
      if f not in p['src']: os.remove(f'{W}/{d}/src/{f}')
    for f,c in p['src'].items(): open(f'{W}/{d}/src/{f}','w').write(c+'\n')
    p['deps']&=names_
    json.dump({'name':p['name'],'version':'1.0.0','dependencies':{x:'workspace:*' for x in sorted(p['deps'])}},open(f'{W}/{d}/package.json','w'))
    rd=' '.join(f"../../node_modules/{x}/out/r.txt" for x in sorted(p['deps']))
    cmd=f"mkdir -p out; cat src/* {rd} /dev/null > out/r.txt; echo v{p['cmd']} >> out/r.txt; echo built-$(wc -l < out/r.txt)"
    open(f'{W}/{d}/vx.config.ts','w').write("import { defineProject } from '@vzn/vx/config'\nexport default defineProject({ tasks: { "+f"{B}: {{ exec: {{ command: `{cmd.replace('$','$')}` }}, dependsOn: ['^{B}'], inputs: {{ files: ['src/**','package.json'] }}, outputs: {{ files: ['out/**'] }}, cache: true }} }} }})")
def outs(r):
  o={}
  for d in P:
    for b,_,fs in os.walk(f'{r}/{d}/out'):
      for f in fs: o[os.path.relpath(f'{b}/{f}',r)]=open(f'{b}/{f}').read()
  return o
n=0
def fresh(): 
  global n; n+=1; return f'n{n}'
def acyclic(d,x):
  byname={p['name']:p for p in P.values()}; st=[x]; seen=set()
  while st:
    c=st.pop()
    if c==P[d]['name']: return False
    if c in seen or c not in byname: continue
    seen.add(c); st+=byname[c]['deps']
  return True
write(); sh('git init -q -b main; git add -A; git commit -qm i',W)
bad=0; log=[]
for s in range(steps):
  op=R.choice(['move','renamepkg','swapname','swapdir','split','merge','rentask','edit','adddep','deldep','commit','stash','cmd','swapsrc'])
  ds=list(P); d=R.choice(ds); e=R.choice([x for x in ds if x!=d])
  if op=='move':
    nd=R.choice(['packages','libs'])+'/'+R.choice(['ui','lib','core','new'+str(R.randint(0,2))])
    if nd not in P: P[nd]=P.pop(d)
  elif op=='renamepkg':
    o=P[d]['name']; m='@x/'+R.choice(['ui','core','kit','lib2'])
    if m not in {p['name'] for p in P.values()}:
      P[d]['name']=m
      for p in P.values():
        if o in p['deps']: p['deps']=(p['deps']-{o})|{m}
  elif op=='swapname': # names swap folders, dependants keep names
    a,b=P[d],P[e]; m={a['name']:b['name'],b['name']:a['name']}; a['name'],b['name']=b['name'],a['name']
    for p in P.values(): p['deps']={m.get(x,x) for x in p['deps']}
  elif op=='swapdir': P[d],P[e]=P[e],P[d]
  elif op=='swapsrc': P[d]['src'],P[e]['src']=P[e]['src'],P[d]['src']
  elif op=='split' and len(P)<8:
    q=R.choice(['packages','libs'])+'/'+fresh(); P[q]=dict(name='@x/'+q.split('/')[1],deps=set(),src={'a.txt':P[d]['src'].get('a.txt','z')},cmd=P[d]['cmd']); P[d]['deps'].add(P[q]['name'])
  elif op=='merge' and len(P)>3:
    g=P.pop(e); P[d]['src'].update({f'{k}':v for k,v in g['src'].items()})
  elif op=='rentask': B=R.choice(['build','compile','make'])
  elif op=='edit': P[d]['src'][R.choice(['a.txt','b.txt'])]=R.choice(['one','two','three'])
  elif op=='adddep':
    if acyclic(d,P[e]['name']): P[d]['deps'].add(P[e]['name'])
  elif op=='deldep' and P[d]['deps']: P[d]['deps'].discard(R.choice(sorted(P[d]['deps'])))
  elif op=='cmd': P[d]['cmd']=R.randint(0,2)
  write(); i=sh('bun install --ignore-scripts',W)
  if i.returncode: print('INSTALL',seed,s,i.stderr[-300:]); break
  os.makedirs(W+'/node_modules/@vzn',exist_ok=True)
  for q in os.listdir(VXR+'/packages'):
    if not os.path.lexists(W+'/node_modules/@vzn/'+q): os.symlink(VXR+'/packages/'+q,W+'/node_modules/@vzn/'+q)
  log.append(f'{op} {d} {e}')
  if op=='commit': sh('git add -A; git commit -qm s',W)
  l=sh('vx lock',W)
  if l.returncode: print('LOCK',seed,s,log[-1],(l.stdout+l.stderr)[-500:]); break
  r=sh(f'vx run {B} --all',W)
  shutil.rmtree(C,ignore_errors=True)
  subprocess.run(['cp','-a',W,C]); 
  for dd in P: shutil.rmtree(f'{C}/{dd}/out',ignore_errors=True)
  c=sh(f'vx run {B} --all --no-cache',C,VX_CACHE_DIR=f'/private/tmp/dcw/rfs{seed}')
  a,b=outs(W),outs(C)
  if a!=b or r.returncode or c.returncode:
    bad+=1; print('DIFF',seed,s,log[-4:],r.returncode,c.returncode,[k for k in set(a)|set(b) if a.get(k)!=b.get(k)],(r.stdout+r.stderr)[-900:] if r.returncode else ''); break
print('seed',seed,'steps',s+1,'bad',bad)
