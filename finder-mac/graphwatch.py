#!/usr/bin/env python3
"""graphwatch.py SEED... : `vx watch all --all` over a random graph (3 to 6 projects and a root project; tasks cached, uncached, no-op, groups, servers in the middle, committed generated files, exclusions, workspaceFiles, dependency bytes as inputs, tasks that fail while a file says bad).
Rounds of random edits (also during cycles). After each quiet: the tree's sources are copied to a new folder, built there with a new home by `vx run all --all`, and every output must be equal. Then `vx run all --all` beside the watch must be all hits for cached tasks (EXTRA lines: needless reruns).
JOBS=4 ROUNDS=4 POLL=1"""
import os,sys,random,subprocess,time,shutil,signal
from concurrent.futures import ThreadPoolExecutor as X
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'; B=os.environ.get('GWDIR','/home/user/gw')
def one(seed):
    R=random.Random(seed); D=f'{B}/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h')
    env=lambda h: dict(os.environ,HOME=h,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',RUNLOG=D+'/runs',VX_LOG_ORDER='')
    def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
    sh=lambda c,cwd=W,h=D+'/h': subprocess.run(c,shell=True,cwd=cwd,env=env(h),capture_output=True,text=True)
    n=R.randint(3,6); outs=[]; tasks=[]  # (project dir, task, output path or None)
    w('.gitignore','out/\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('.vx/workspace.ts','export default {}\n'); w('shared/s0','s0\n'); w('shared/s1','s1\n')
    dirs=['.']*(R.random()<.5)+[f'packages/p{i}' for i in range(n)]; cfg=[]
    for i,d in enumerate(dirs):
        nm='rootp' if d=='.' else d.split('/')[1]; root=d=='.'; T={}; up='' if root else '../../'
        w(f'{d}/package.json','{"name":"%s"}'%nm) if not root else w('package.json','{"name":"rootp","private":true}')
        for f in ('0','1','skip'): w(f'{d}/src/{f}',f'{nm}{f}\n')
        for k in range(R.randint(1,4)):
            t=f't{k}'; deps=R.sample(tasks,min(len(tasks),R.choice([0,1,1,2,3]))); kind=R.choice(['c','c','c','c','u','noop','group','srv','gen'])
            if kind=='group' and not deps: kind='c'
            ref=lambda x: x[1] if x[0]==d else ('//' if x[0]=='.' else x[0])+'#'+x[1]
            don='dependsOn: ['+', '.join(f"'{ref(x)}'" for x in deps)+'], ' if deps else ''
            reach=[]  # outputs this task may read: those of deps, through groups and no-ops
            def add(x):
                if x[2]: reach.append(x)
                elif x[3]!='srv':
                    for y in x[4]: add(y)
            for x in deps: add(x)
            rd=' '.join(sorted({('' if x[0]==d else up+('' if x[0]=='.' else x[0]+'/'))+x[2] for x in reach}))
            src=R.choice(['src','src','src/0 src/1','src/0']); inp={'src':"['src/**'"+(", '!src/skip'" if R.random()<.4 else '')+']','src/0 src/1':"['src/0','src/1']",'src/0':"['src/0']"}[src]
            ls='src/0 src/1 src/n0 src/n1' if '!src/skip' in inp else src
            ws=R.random()<.25; wf=", workspaceFiles: ['shared/*']" if ws else ''
            bad="grep -qs bad src/1 && exit 1; " if R.random()<.15 and src!='src/0' else ''
            sl=f'sleep {R.choice([.2,.5,1])}; ' if R.random()<.35 else ''
            body=f"{bad}echo {nm}#{t} >> $RUNLOG; {{ find {ls} -type f 2>/dev/null | LC_ALL=C sort | xargs grep -H \"\" 2>/dev/null; cat {(up+'shared/s0 '+up+'shared/s1') if ws else ''} {rd} /dev/null 2>/dev/null; true; }}"
            o=f'out/{t}/o'
            taint=any(y[5] for y in deps)
            if kind=='c': c=f"{{ {don}cache: true, inputs: {{ files: {inp}{wf} }}, outputs: {{ files: ['out/{t}/**'] }}, exec: {{ command: 'mkdir -p out/{t}; {body} > {o}.tmp; {sl}mv {o}.tmp {o}', env: {{ passThrough: ['RUNLOG'] }} }} }}"
            elif kind=='gen': o=f'gen/{t}'; c=f"{{ {don}cache: true, inputs: {{ files: {inp}{wf} }}, outputs: {{ files: ['{o}'] }}, exec: {{ command: 'mkdir -p gen; {body} > {o}', env: {{ passThrough: ['RUNLOG'] }} }} }}"
            elif kind=='u': c=f"{{ {don}exec: {{ command: 'mkdir -p out/{t}; {body} > {o}', env: {{ passThrough: ['RUNLOG'] }} }} }}" if R.random()<.3 and not don.startswith('#') and (taint:=True) else f"{{ {don}inputs: {{ files: {inp}{wf} }}, outputs: {{ files: ['out/{t}/**'] }}, exec: {{ command: 'mkdir -p out/{t}; {body} > {o}', env: {{ passThrough: ['RUNLOG'] }} }} }}"
            elif kind=='noop': o=None; c=f"{{ {don}inputs: {{ files: {inp} }} }}"
            elif kind=='group': o=None; c=f"{{ {don[:-2]} }}"
            else: o=None; c=f"{{ {don}inputs: {{ files: {inp} }}, exec: {{ command: 'sleep {R.choice([0,.3,1])}; echo ready; exec sleep 1000', persistent: {{ readyWhen: 'ready' }} }} }}"
            x=(d,t,o,kind,deps,taint); tasks.append(x); T[t]=c
        al=[f"'{t}'" for t in T]; T['all']="{ dependsOn: ["+', '.join(al)+"] }"
        w(('' if root else d+'/')+'vx.config.ts','export default { tasks: {\n'+',\n'.join(f'  {k}: {v}' for k,v in T.items())+'\n} }\n')
    sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock')
    if r.returncode: print(seed,'LOCK',(r.stdout+r.stderr)[:300]); return
    sh('git add -A; git commit -qm a')
    P=subprocess.Popen(f"exec bun {VX} watch all --all {'--poll' if os.environ.get('POLL') else ''}",shell=True,cwd=W,env=env(D+'/h'),stdout=open(D+'/log','w'),stderr=subprocess.STDOUT)
    hasbad=lambda: any(os.path.exists(f'{W}/{d}/src/1') and 'bad' in open(f'{W}/{d}/src/1').read() for d in dirs)
    def quiet(s=2.5,most=30):
        a=time.time(); t=a; z=-1
        while time.time()-t<s and time.time()-a<most:
            k=os.path.getsize(D+'/log')
            if k!=z: z=k; t=time.time()
            time.sleep(.1)
    def run(cwd,h):
        L=cwd+'.runlog'; q=subprocess.Popen(f'exec bun {VX} run all --all',shell=True,cwd=cwd,env=env(h),stdout=open(L,'w'),stderr=subprocess.STDOUT); a=t=time.time(); z=-1
        while q.poll() is None and time.time()-a<40 and time.time()-t<(2.5 if 'running' in open(L).read() else 10):
            k=os.path.getsize(L); 
            if k!=z: z=k; t=time.time()
            time.sleep(.05)
        if q.poll() is None: q.send_signal(signal.SIGTERM)
        q.wait(); return q
    rep=[]; m=0
    for rnd in range(int(os.environ.get('ROUNDS','4'))):
        steps=[]
        if rnd==0: time.sleep(R.random()*2)
        for _ in range(R.randint(1,4)):
            m+=1; d=R.choice(dirs); f=R.choice(['src/0','src/1','src/skip','src/n0','src/n1','shared']); p=f'shared/s{R.randint(0,1)}' if f=='shared' else f'{d}/{f}'
            if f.startswith('src/n') and os.path.exists(f'{W}/{p}') and R.random()<.5: os.remove(f'{W}/{p}'); steps.append('rm '+p)
            else: v='bad\n' if f=='src/1' and R.random()<.2 else f'v{m}\n'; w(p,v); steps.append(p+('=bad' if v=='bad\n' else ''))
            time.sleep(R.choice([0,.05,.3,1]))
        quiet()
        if hasbad():
            for d in dirs:
                if os.path.exists(f'{W}/{d}/src/1') and 'bad' in open(f'{W}/{d}/src/1').read(): w(f'{d}/src/1',f'good{m}\n'); steps.append('heal '+d); time.sleep(R.choice([0,.4]))
            quiet()
        if P.poll() is not None: rep.append(f'{seed} watch ended {P.returncode}'); break
        F=f'{D}/f{rnd}'; os.makedirs(F); sh(f'git ls-files -co --exclude-standard | grep -v /gen/ | grep -v ^gen/ | while read -r f; do [ -f $f ] && mkdir -p {F}/w/$(dirname $f) && cp $f {F}/w/$f; done'); os.makedirs(F+'/h')
        sh('git init -qb main; git config user.email a@b.c; git config user.name a; git add -A; git commit -qm a',cwd=F+'/w'); r=run(F+'/w',F+'/h')
        w_=[]
        for d,t,o,k,_,_t in tasks:
            if not o: continue
            g=lambda b: open(f'{b}/{d}/{o}').read() if os.path.exists(f'{b}/{d}/{o}') else None
            if g(W)!=g(F+'/w'): w_.append(f'{d}#{t}({k})')
        if w_: rep.append(f'{seed} round {rnd} WRONG {w_} (fresh exit {r.returncode}) after {steps}'); shutil.copytree(W,F+'/kept',symlinks=True); break
        z=os.path.getsize(D+'/runs'); r=run(W,D+'/h'); ran={l for l in open(D+'/runs').read()[z:].split()}
        ex=[x for x in ran for d,t,o,k,_,_t in tasks if not _t and x==('rootp' if d=='.' else d.split('/')[1])+'#'+t and k in('c','gen')]
        if ex: rep.append(f'{seed} round {rnd} EXTRA {ex} after {steps}')
        quiet(1.5); shutil.rmtree(F)
    P.send_signal(signal.SIGTERM); P.wait(); print('\n'.join(rep) or f'{seed} ok {len(tasks)} tasks',flush=True)
    if not rep: shutil.rmtree(D,ignore_errors=True)
def safe(s):
    try: one(s)
    except Exception as e: print(s,'SCRIPT',repr(e)[:200])
with X(int(os.environ.get('JOBS','4'))) as x: list(x.map(safe,[int(a) for a in sys.argv[1:]]))
