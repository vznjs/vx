import os as _o; VXR=_o.environ['VXREPO']
# wtwalk.py <seed> [steps]: git worktrees added, moved, removed (or deleted by hand and pruned), re-added at the same path on another branch, main checkout renamed, git gc; vx run after each step in random worktrees, two at once at times. Oracle: every output is computed from its sources
import os,sys,random,subprocess,shutil,tempfile
sd=int(sys.argv[1]); N=int((sys.argv+['14'])[2]) if len(sys.argv)>2 else 14; R=random.Random(sd); B=tempfile.mkdtemp(prefix='wt.',dir='/private/tmp'); os.makedirs(B+'/h'); os.makedirs(B+'/t')
env=dict(os.environ,HOME=B+'/h',TMPDIR=B+'/t',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',GIT_AUTHOR_NAME='a',GIT_AUTHOR_EMAIL='a@a',GIT_COMMITTER_NAME='a',GIT_COMMITTER_EMAIL='a@a')
VX=['bun',''+VXR+'/packages/vx/src/bin.ts']; log=[]
def g(w,*a,ok=True):
    r=subprocess.run(['git',*a],cwd=w,env=env,capture_output=True,text=True)
    if ok and r.returncode: raise SystemExit(f'seed {sd} PROBE git {a} in {w}: {r.stderr}')
    return r
P='abc'; DEP={'a':[],'b':['a'],'c':['a','b']}; main=B+'/main'; os.makedirs(main+'/.vx')
def wr(w,p,t): os.makedirs(os.path.dirname(f'{w}/{p}'),exist_ok=True); open(f'{w}/{p}','w').write(t)
wr(main,'.gitignore','dist\n.vx/cache\n'); wr(main,'.vx/workspace.ts','export default { plugins: [] }\n')
for p in P:
    wr(main,f'{p}/src/x',p+'0\n'); up=' '.join(f'../{d}/dist/o' for d in DEP[p])
    wr(main,f'{p}/vx.config.ts',"export default { tasks: { build: { dependsOn: %s, exec: { command: 'mkdir -p dist; cat src/* %s > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n"%([d+'#build' for d in DEP[p]],up))
g(main,'init','-q','-b','main'); r=subprocess.run(VX+['lock'],cwd=main,env=env,capture_output=True,text=True); assert not r.returncode,r.stderr
g(main,'add','-A'); g(main,'commit','-qm','x'); nb=1; wts={}; n=0
for i in range(2):
    g(main,'checkout','-qb',f'f{i}','main'); wr(main,f'{R.choice(P)}/src/x',f'f{i}\n'); g(main,'commit','-qam',f'f{i}')
g(main,'checkout','-q','main')
def want(w,p): return ''.join(open(f'{w}/{p}/src/{f}').read() for f in sorted(os.listdir(f'{w}/{p}/src')))+''.join(want(w,d) for d in DEP[p])
def start(w): return subprocess.Popen(VX+['run','build','--all'],cwd=w,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
def check(w,q):
    o=q.communicate(timeout=90)[0]
    bad=[p for p in P if not os.path.exists(f'{w}/{p}/dist/o') or open(f'{w}/{p}/dist/o').read()!=want(w,p)]
    if q.returncode or bad: print(f'seed {sd} WRONG in {w[len(B):]} rc {q.returncode} {bad} after {log[-6:]} :: {o[-300:]!r}',flush=True); return False
    return True
ok=True
for s in range(N):
    allw=[main]+list(wts); op=R.choice(['add','add','edit','edit','new','commit','remove','rmhand','move','mvmain','gc','switch','delsrc','copy'])
    w=R.choice(allw); t=f'{B}/w{R.randrange(3)}'
    if op=='add' and not os.path.exists(t):
        n+=1; g(main,'worktree','add','-q','-f','-B',f't{n}',t,R.choice(['main','f0','f1'])); wts[t]=1
    elif op=='edit': wr(w,f'{R.choice(P)}/src/x',f'e{s}{R.randrange(3)}\n')
    elif op=='new': wr(w,f'{R.choice(P)}/src/n{R.randrange(2)}',f'n{s}\n')
    elif op=='delsrc':
        f=f'{w}/{R.choice(P)}/src/n0'; os.path.exists(f) and os.remove(f)
    elif op=='commit': g(w,'add','-A'); g(w,'commit','-qm','c','--allow-empty')
    elif op=='remove' and wts: w=R.choice(list(wts)); g(main,'worktree','remove','--force',w); wts.pop(w)
    elif op=='rmhand' and wts:
        w=R.choice(list(wts)); shutil.rmtree(w); wts.pop(w); R.random()<.5 and g(main,'worktree','prune')
    elif op=='move' and wts and not os.path.exists(t): w=R.choice(list(wts)); g(main,'worktree','move',w,t); wts.pop(w); wts[t]=1
    elif op=='mvmain':
        m=B+'/main'+str(s); os.rename(main,m); main=m; g(main,'worktree','repair',*wts)
    elif op=='gc': g(main,'gc','-q','--prune=now')
    elif op=='switch': g(w,'checkout','-q','-f','--detach',R.choice(['main','f0','f1']))
    elif op=='copy' and not os.path.exists(t) and w==main: pass
    else: op+='(no)'
    log.append((op,w[len(B):])); allw=[main]+list(wts); R.shuffle(allw); use=allw[:R.choice([1,1,2,3])]; qs=[(x,start(x)) for x in use]; ok=all([check(x,q) for x,q in qs])
    if not ok: break
print(f'seed {sd}','ok' if ok else 'BAD',s+1,'steps'); ok and shutil.rmtree(B)
