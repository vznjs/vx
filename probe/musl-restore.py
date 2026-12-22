#!/usr/bin/env python3
"""musl-restore.py VX_CHECKOUT BUN ROUNDS [NOFILE]: restores of missing and swapped 2,000-file folders, half of them stopped by kill -9 at a random moment; after each, a full run must leave the right files. Prints restore times."""
import os,sys,subprocess,random,shutil,tempfile,time,signal,resource
vx,bun,N=sys.argv[1],sys.argv[2],int(sys.argv[3])
lim=int(sys.argv[4]) if len(sys.argv)>4 else None
env=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_AUTHOR_NAME='a',GIT_AUTHOR_EMAIL='a@a',GIT_COMMITTER_NAME='a',GIT_COMMITTER_EMAIL='a@a')
w=tempfile.mkdtemp(); env['HOME']=w+'-home'; os.makedirs(env['HOME'])
P=[f'p{i}' for i in range(12)]
def wr(p,s):
    os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
wr(w+'/.vx/workspace.ts','export default {}'); wr(w+'/.gitignore','dist\nnode_modules\n'); wr(w+'/package.json','{"name":"r","private":true}')
os.makedirs(w+'/node_modules/@vzn'); os.symlink(vx+'/packages/vx',w+'/node_modules/@vzn/vx')
for p in P:
    wr(f'{w}/packages/{p}/package.json','{"name":"%s"}'%p); wr(f'{w}/packages/{p}/src/in','A\n')
    wr(f'{w}/packages/{p}/vx.config.ts',"export default {name:'%s',tasks:{build:{exec:{command:'v=$(cat src/in); mkdir -p dist/s; i=0; while [ $i -lt 2000 ]; do echo $v$i > dist/s/$i; i=$((i+1)); done'},inputs:{files:['src/**']},outputs:{files:['dist/**']},cache:true}}}"%p)
def pre():
    os.setsid()
    if lim: resource.setrlimit(resource.RLIMIT_NOFILE,(lim,resource.getrlimit(resource.RLIMIT_NOFILE)[1]))
def run(*a,kill=None):
    t=time.time(); p=subprocess.Popen([bun,vx+'/packages/vx/src/bin.ts',*a],cwd=w,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,preexec_fn=pre)
    if kill is not None:
        time.sleep(kill); p.kill(); p.communicate(); return None,0,''
    o=p.communicate()[0].decode(); return p.returncode,time.time()-t,o
subprocess.run('git init -q; git add -A; git commit -qm i',shell=True,cwd=w,env=env)
assert run('lock')[0]==0
def setv(v):
    for p in P: open(f'{w}/packages/{p}/src/in','w').write(v+'\n')
def bad(v):
    n=0
    for p in P:
        d=f'{w}/packages/{p}/dist/s'
        got=os.listdir(d) if os.path.isdir(d) else []
        if len(got)!=2000: n+=1; continue
        n+= any(open(f'{d}/{i}').read()!=f'{v}{i}\n' for i in range(2000))
    return n
for v in 'AB':
    setv(v); c,t,o=run('run','build','--all'); print(f'cold {v}: exit {c}, {t:.1f} s, bad {bad(v)}')
    if c: print(o[-1500:])
R=random.Random(1); wrong=0; miss=[]; swap=[]; v='B'
for i in range(N):
    kind=R.choice(['missing','swap'])
    if kind=='missing':
        for p in P: shutil.rmtree(f'{w}/packages/{p}/dist',ignore_errors=True)
    else: v='A' if v=='B' else 'B'; setv(v)
    killed=R.random()<.5
    if killed: run('run','build','--all',kill=R.uniform(.1,1.2))
    c,t,o=run('run','build','--all')
    b=bad(v)
    if c or b: wrong+=1; print(f'round {i} {kind} killed={killed}: exit {c} bad {b}\n',o[-800:])
    if not killed: (miss if kind=='missing' else swap).append(t)
f=lambda x: f'{min(x):.2f}/{sorted(x)[len(x)//2]:.2f}' if x else '-'
print(f'rounds {N} wrong {wrong}; restore of a missing folder min/median {f(miss)} s, swap {f(swap)} s')
shutil.rmtree(w); shutil.rmtree(env['HOME'],ignore_errors=True)
