#!/usr/bin/env python3
"""rerunmodel.py SEED...: under `vx watch`, exactly which tasks run after one save? Random workspaces (cached, uncached, failing, no-op and group tasks, servers, a shared root file), one save at a time, quiet between.
Expected, from docs/cli.md "What a cycle runs": a task runs when the save moves its key; an uncached or failing one also when the save lies in its project or something below it ran; the rest keeps its result or hits. NOTRUN = too few, EXTRA = needless.
SRV=0: no servers. OPS=1: saves also put old text back (a cached task then hits), add and remove files. BURST=1: each step saves up to 6 files at once (a branch switch). POLL=1. SBX=1: every task sandboxed. TASKS=1: inputs.tasks leaves some dependencies out of the key.. RUN=1: no watch, a `vx run` after each save (then every uncached and failing task runs)."""
import sys,os,random,subprocess,time,shutil,signal,json
from concurrent.futures import ThreadPoolExecutor as X
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
def one(seed):
    R=random.Random(seed); D=os.environ.get('RMDIR_','/home/user/rm')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
    def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}') or W,exist_ok=True); open(f'{W}/{p}','w').write(s)
    sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
    SB=os.environ.get('SBX'); w('.vx/workspace.ts',"import { sandbox } from '"+os.path.dirname(VX)+"/../../vx-sandbox/src/index.ts'\nexport default { plugins: [sandbox()] }\n" if SB else 'export default {}\n'); w('.gitignore','node_modules\nout*\nlog\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('package.json','{"name":"root"}'); w('shared.txt','0\n')
    np=R.randint(2,4); T={}; order=[]
    for p in range(np):
        w(f'p{p}/package.json','{"name":"p%d"}'%p); w(f'p{p}/README','r\n')
        for x in 'ab': w(f'p{p}/{x}/f','0\n')
        for t in range(R.randint(1,3)):
            k=R.choices(['cached','uncached','fail','noop','group','server'],[5,3,2,1,1,2 if os.environ.get('SRV')!='0' else 0])[0]
            ids=[i for i in order]; deps=R.sample(ids,min(len(ids),R.choice([0,1,1,2])))
            if k=='group' and not deps: k='cached'
            inp=[] if k=='group' else [x for x in 'ab' if R.random()<.6] or ['a']; sharedf=k in('cached','uncached') and R.random()<.2
            T[f'p{p}#t{t}']=dict(p=p,k=k,deps=deps,inp=inp,shared=sharedf,fold=(R.sample(deps,R.randint(0,len(deps))) if os.environ.get('TASKS') and k!='group' and deps and R.random()<.5 else None)); order.append(f'p{p}#t{t}')
    for p in range(np):
        ts=[]
        for i,t in T.items():
            if t['p']!=p: continue
            n=i.split('#')[1]; s='dependsOn: ['+','.join(f"'{d}'" for d in t['deps'])+'], ' if t['deps'] else ''
            inp="inputs: { files: ["+','.join(f"'{x}/**'" for x in t['inp'])+"]"+(", workspaceFiles: ['shared.txt']" if t['shared'] else '')+("" if t['fold'] is None else ", tasks: ["+','.join(f"'{d}'" for d in t['fold'])+"]")+" }, "
            log=f"echo {i} >> log/{n}"
            ts.append(f"{n}: {{ {s}"+{'cached':"cache: true, "+inp+"outputs: { files: ['out-%s'] }, exec: { command: 'date +%%N > out-%s; %s' }"%(n,n,log),'uncached':inp+"exec: { command: '%s' }"%log,'fail':"cache: true, outputs: { files: [] }, "+inp+"exec: { command: '%s; exit 1' }"%log,'noop':inp,'group':'','server':inp+"exec: { command: '%s; echo up; exec sleep 1000', persistent: { readyWhen: 'up' } }"%log}[t['k']]+" }")
        if SB: ts=[x if 'persistent' in x or 'exec:' not in x else x.replace('exec: {',"exec: { sandbox: { allow: { read: ['.','../shared.txt'], write: ['log/'"+(",'out-"+x.split(':')[0]+"'" if 'out-' in x else '')+"] } },",1) for x in ts]
        w(f'p{p}/vx.config.ts','export default { tasks: { '+', '.join(ts)+' } }\n')
    w('vx.config.ts',"export default { tasks: { all: { dependsOn: ["+','.join(f"'{i}'" for i in order if T[i]['k']!='server')+"] } } }\n")
    sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock')
    if r.returncode: print(seed,'LOCK',(r.stdout+r.stderr)[:600]); return
    sh('git add -A; git commit -qm a'); [os.makedirs(f'{W}/p{q}/log',exist_ok=True) for q in range(np)]; rl=lambda: [x for q in range(np) for y in sorted(os.listdir(f'{W}/p{q}/log')) for x in open(f'{W}/p{q}/log/{y}').read().split()]
    names=sorted({i.split('#')[1] for i in order}); sel=' '.join(i for i in order if T[i]['k'] not in('server','group','noop'))
    if not sel: print(seed,'ok (empty)'); return
    def below(i,seen=None):
        seen=set() if seen is None else seen
        for d in T[i]['deps']:
            if d not in seen: seen.add(d); below(d,seen)
        return seen
    def folds(i):
        o=set(); q=[i]
        while q:
            for d in (T[q[0]]['deps'] if T[q[0]]['fold'] is None else T[q[0]]['fold']):
                if d not in o: o.add(d); q.append(d)
            q.pop(0)
        return o
    # tasks the selection reaches
    scope=set(sel.split()); [scope.update(below(i)) for i in list(scope)]
    broken={i for i in scope if any(T[d]['k']=='fail' for d in below(i))}   # skipped for good
    # a server runs only while something runnable needs it
    def need(i): return any(i in below(j) and j not in broken and T[j]['k'] not in('server','group','noop') for j in scope)
    P=None; RUN=os.environ.get('RUN')
    if RUN: sh(f'timeout 60 bun {VX} run {sel}')
    else: P=subprocess.Popen(f'exec bun {VX} watch {sel} {"--poll" if os.environ.get("POLL") else ""}',shell=True,cwd=W,env=E,stdout=open(D+'/out','w'),stderr=subprocess.STDOUT)
    def quiet():
        time.sleep(1.2); a=-1
        while a!=os.path.getsize(D+'/out')+len(rl()) if P else False: a=os.path.getsize(D+'/out')+len(rl()); time.sleep(1)
    time.sleep(1.5); quiet(); pos=rl(); bad=[]; up={i for i in scope if T[i]['k']=='server'}
    seen={}
    def state(i): return tuple(sorted((g,open(W+'/'+g).read()) for j in {i}|folds(i) for g in ([f'p{T[j]["p"]}/{x}/{y}' for x in T[j]['inp'] for y in(os.listdir(f'{W}/p{T[j]["p"]}/{x}') if os.path.isdir(f'{W}/p{T[j]["p"]}/{x}') else [])]+(['shared.txt'] if T[j]['shared'] else []))))
    for i in scope: seen[i]={state(i)}
    first=set(rl()); want={i for i in scope if i not in broken and T[i]['k'] in('cached','uncached','fail')}
    if {i for i in first if T[i]['k']!='server'}!=want: bad.append(('FIRST',sorted(want^{i for i in first if T[i]['k']!='server'})))
    for n in range(1,9):
        f=R.choice([f'p{R.randrange(np)}/{x}/f' for x in 'ab']*2+[f'p{R.randrange(np)}/README','shared.txt'] ); 
        if os.environ.get('OPS') and f[0]=='p' and 'README' not in f:
            d=os.path.dirname(f); o=R.choice(['save','old','add','rm'])
            if o=='old': cur=open(W+'/'+f).read() if os.path.exists(W+'/'+f) else ''; w(f,'0\n' if cur!='0\n' else f'{seed}.{n}\n')
            elif o=='add': f=d+f'/n{R.randint(0,2)}'; w(f,f'{seed}.{n}\n')
            elif o=='rm' and [y for y in os.listdir(W+'/'+d) if y!='f']: f=d+'/'+[y for y in os.listdir(W+'/'+d) if y!='f'][0]; os.remove(W+'/'+f)
            else: w(f,f'{seed}.{n}\n')
        else: w(f,f'{seed}.{n}\n')
        fs=[f]
        if os.environ.get('BURST'):
            for _ in range(R.randint(0,5)): g=R.choice([f'p{R.randrange(np)}/{x}/f' for x in 'ab']*2+[f'p{R.randrange(np)}/README','shared.txt']); w(g,f'{seed}.{n}b\n'); fs.append(g)
        if RUN: sh(f'timeout 60 bun {VX} run {sel}')
        quiet(); L=rl(); got=list(L); [got.remove(x) for x in pos]; pos=L
        ps={int(g[1]) for g in fs if g[0]=='p'}; root='shared.txt' in fs and any(T[i]['shared'] for i in scope); hit=lambda t: (t['shared'] and root) or any(g[0]=='p' and int(g[1])==t['p'] and g.split('/')[1] in t['inp'] for g in fs)
        moved={i for i in scope if hit(T[i]) or any(hit(T[d]) for d in folds(i))}
        ran=set(); anyc=bool(moved) or any(T[i]['k'] in('uncached','fail') and T[i]['p'] in ps for i in scope)
        for i in order:
            t=T[i]
            if i not in scope or i in broken: continue
            u=any(d in ran for d in t['deps'])
            if t['k'] in('group','noop'):
                if u: ran.add(i)
            elif t['k']=='server':
                if i in moved: ran.add(i)
            elif i in moved:
                if t['k']!='cached' or state(i) not in seen[i]: ran.add(i)
                if t['k']=='cached': seen[i].add(state(i))
            elif t['k'] in('uncached','fail') and (RUN or t['p'] in ps or (root and (moved or anyc)) or u): ran.add(i)
        w_={i for i in ran if T[i]['k'] in('cached','uncached','fail')}; g_={i for i in got if T[i]['k']!='server'}
        if w_!=g_ or len([i for i in got if i in g_])!=len(g_): bad.append((n,fs,'NOTRUN',sorted(w_-g_),'EXTRA',sorted(g_-w_),'TWICE',sorted({i for i in g_ if got.count(i)>1})))
    if P:
        P.send_signal(signal.SIGTERM)
        try: P.wait(20)
        except Exception: P.kill(); bad.append('NOSTOP')
    print(seed,'ok' if not bad else bad,'' if not bad else json.dumps({i:[t['k'],t['deps'],t['inp']]+(['shared'] if t['shared'] else []) for i,t in T.items()}),flush=True)
with X(int(os.environ.get('JOBS','4'))) as e: list(e.map(one,map(int,sys.argv[1:])))
