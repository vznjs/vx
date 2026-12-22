#!/usr/bin/env python3
"""perf.py <vx checkout> <projects>: vx, Turborepo and Nx on the same workspace and machine: first build, nothing changed, restore, one edit, long quiet tasks; wall and CPU seconds, best of 3 (first build: of 2)."""
import os,sys,json,subprocess,tempfile,time,shutil,resource
SRC,N=sys.argv[1],int(sys.argv[2]); B=os.path.realpath(tempfile.mkdtemp(prefix='pf'))
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME=B+'/h',NX_DAEMON='false',TURBO_TELEMETRY_DISABLED='1',DO_NOT_TRACK='1',NX_TUI='false'); [E.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV')]
os.makedirs(B+'/h'); VX=os.environ.get('VXBIN') or f'bun {SRC}/packages/vx/src/bin.ts'; E['VX_HANDED_OFF']='1'
def mk(tool):
  W=f'{B}/{tool}'; os.makedirs(W)
  def w(p,s): p=W+'/'+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
  sh=lambda c:subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
  w('.gitignore','node_modules\ndist\n.vx/cache\n.vx/tmp\n.turbo\n.nx\n')
  for i in range(N):
    d={f'p{j}':'*' for j in {i//2,i//3} if j<i}; pj={'name':f'p{i}','version':'1.0.0'}
    if tool!='vx': pj['dependencies']=d; pj['scripts']={'build':'mkdir -p dist && cat src/* > dist/o','slow':'sleep 15'}
    w(f'packages/p{i}/package.json',json.dumps(pj)); [w(f'packages/p{i}/src/{k}.ts',f'export const a{k}={i}\n'*20) for k in range(10)]
    if tool=='vx': w(f'packages/p{i}/vx.config.mjs','export default '+json.dumps({'tasks':{'build':{'dependsOn':[f'packages/{x}#build' for x in d],'exec':{'command':'mkdir -p dist && cat src/* > dist/o'},'inputs':{'files':['**']},'outputs':{'files':['dist/**']},'cache':True},'slow':{'exec':{'command':'sleep 15'}}}}))
  if tool=='vx': w('package.json','{"name":"r","private":true}'); w('.vx/workspace.ts','export default {}'); sh(f'mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx'); cmd=VX+' run --all '
  else:
    w('package.json',json.dumps({'name':'r','private':True,'packageManager':'npm@11.0.0','workspaces':['packages/*'],'devDependencies':{'turbo':'2.11.17'} if tool=='turbo' else {'nx':'24.1.1'}}))
    if tool=='turbo': w('turbo.json','{"tasks":{"build":{"dependsOn":["^build"],"outputs":["dist/**"]},"slow":{"cache":false}}}'); cmd='node_modules/.bin/turbo run '
    else: w('nx.json','{"analytics":false,"neverConnectToCloud":true,"targetDefaults":{"build":{"dependsOn":["^build"],"outputs":["{projectRoot}/dist"],"cache":true}}}'); cmd='node_modules/.bin/nx run-many --outputStyle=static -t '
    r=sh('npm install --no-audit --no-fund'); assert r.returncode==0,r.stderr[-500:]
  sh('git init -q; git add -A; git -c user.name=a -c user.email=b commit -qm 0')
  if tool=='vx': r=sh(VX+' lock'); assert r.returncode==0,r.stdout+r.stderr; sh('git add -A; git -c user.name=a -c user.email=b commit -qm 1')
  return W,cmd,sh,w
def t(sh,c):
  a=resource.getrusage(resource.RUSAGE_CHILDREN); s=time.time(); r=sh(c); d=time.time()-s; b=resource.getrusage(resource.RUSAGE_CHILDREN)
  if r.returncode: print('FAIL',c,(r.stdout+r.stderr)[-600:])
  return d,b.ru_utime+b.ru_stime-a.ru_utime-a.ru_stime
A={k:mk(k) for k in('vx','turbo','nx')}; res={}
def rec(k,tool,x): res.setdefault(k,{}).setdefault(tool,[]).append(x)
for r in range(3):
  for tool,(W,cmd,sh,w) in A.items():
    if r<2:
      [w(f'packages/p{i}/src/0.ts',f'cold{r}{i}') for i in range(N)]; rec('first build',tool,t(sh,cmd+'build'))
    rec('nothing changed',tool,t(sh,cmd+'build'))
    [shutil.rmtree(f'{W}/packages/p{i}/dist') for i in range(N)]; rec('restore all',tool,t(sh,cmd+'build'))
    w(f'packages/p{N-1}/src/1.ts',f'x{r}'); rec('one edit',tool,t(sh,cmd+'build'))
for tool,(W,cmd,sh,w) in A.items(): rec('9 tasks sleeping 15 s',tool,t(sh,cmd.replace('--all','')+'slow '+{'vx':' '.join(f'--filter packages/p{i}' for i in range(9)),'turbo':' '.join(f'--filter p{i}' for i in range(9)),'nx':'-p '+','.join(f'p{i}' for i in range(9))}[tool]+(' --concurrency 9' if tool!='nx' else ' --parallel 9')))
for k,v in res.items(): print(f'{k:24}'+'  '.join(f'{x} {min(a for a,_ in y):6.2f}s cpu {min(b for _,b in y):6.2f}s' for x,y in v.items()))
