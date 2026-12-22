#!/usr/bin/env python3
"""relock-shape.py SEED...: `vx watch t --all` while the CONFIGS change shape: dependency edges come and go, an input glob is added or dropped, the output folder is renamed, cache goes on and off, a package is added or removed; each followed by `vx lock` at a random moment, mixed with source edits.
After quiet every package's output must equal a build of the same tree in a new folder with a new home (WRONG), and a plain run beside the watch must run nothing cached (EXTRA). ROUNDS, JOBS, POLL=1, VXREPO."""
import os,sys,random,subprocess,time,shutil,signal
from concurrent.futures import ThreadPoolExecutor as X
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
def one(seed):
    R=random.Random(seed); D=os.environ.get('RSDIR','/home/user/rs')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h')
    env=lambda h:dict(os.environ,HOME=h,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',RUNLOG=D+'/runs'); sh=lambda c,cwd=W,h=D+'/h':subprocess.run(c,shell=True,cwd=cwd,env=env(h),capture_output=True,text=True,timeout=100)
    def w(p,t,b=W): os.makedirs(os.path.dirname(b+'/'+p),exist_ok=True); open(b+'/'+p,'w').write(t)
    w('.vx/workspace.ts','export default {}\n'); w('.gitignore','node_modules\nout*\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('package.json','{"name":"root"}')
    M={}; n=0; cnt=[0]
    def new(i): M[i]=dict(deps={j for j in M if j<i and R.random()<.5},b=False,out='out',cache=True,sl=R.choice([0,0,.3,1])); w(f'p{i}/src/a',f'a{i}\n'); w(f'p{i}/etc/b',f'b{i}\n'); w(f'p{i}/package.json','{"name":"p%d"}'%i)
    def conf():
        for i,m in M.items():
            files=['src/**']+(['etc/**'] if m['b'] else []); reads=' '.join(['src/*']+(['etc/*'] if m['b'] else [])+[f'../p{j}/{M[j]["out"]}/o' for j in sorted(m['deps'])])
            c=f'echo p{i} >> $RUNLOG; mkdir -p {m["out"]}; grep -H "" {reads} > {m["out"]}/.t; sleep {m["sl"]}; mv {m["out"]}/.t {m["out"]}/o'
            w(f'p{i}/vx.config.ts',f"export default {{ tasks: {{ t: {{ dependsOn: {[f'p{j}#t' for j in sorted(m['deps'])]}, inputs: {{ files: {files} }}, outputs: {{ files: ['{m['out']}/**'] }}, {'cache: true, ' if m['cache'] else ''}exec: {{ command: '{c}', env: {{ passThrough: ['RUNLOG'] }} }} }} }} }}\n")
    for i in range(R.randint(3,5)): new(i); n=i+1
    conf(); sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock'); assert r.returncode==0,r.stderr
    sh('git add -A; git commit -qm a'); open(D+'/runs','w').close()
    P=subprocess.Popen(f"exec bun {VX} watch t --all {'--poll' if os.environ.get('POLL') else ''}",shell=True,cwd=W,env=env(D+'/h'),stdout=open(D+'/log','w'),stderr=subprocess.STDOUT); rep=[]
    def quiet(q=2):
        last=None; t=time.time(); e=time.time()+45
        while time.time()<e:
            s=(os.path.getsize(D+'/log'),os.path.getsize(D+'/runs'))
            if s!=last: last=s; t=time.time()
            elif time.time()-t>q: return
            time.sleep(.1)
    try:
        for rnd in range(int(os.environ.get('ROUNDS','4'))):
            steps=[]; time.sleep(R.random()*2)
            for _ in range(R.randint(1,3)):
                if R.random()<.7:
                    i=R.choice(list(M)); m=M[i]; k=R.choice(['edge','edge','glob','out','cache','add','rm']); low=[j for j in M if j<i]
                    if k=='edge' and low: m['deps']^={R.choice(low)}
                    elif k=='glob': m['b']=not m['b']
                    elif k=='out': m['out']='out2' if m['out']=='out' else 'out'
                    elif k=='cache': m['cache']=not m['cache']
                    elif k=='add': new(n); n+=1
                    elif k=='rm' and len(M)>2: del M[i]; [x['deps'].discard(i) for x in M.values()]; shutil.rmtree(f'{W}/p{i}')
                    conf(); time.sleep(R.choice([0,.1,.6])); r=sh(f'bun {VX} lock'); steps.append(f'{k} p{i}'+('' if r.returncode==0 else ' LOCK '+r.stderr[-200:]))
                else: cnt[0]+=1; i=R.choice(list(M)); f=R.choice(['src/a','etc/b']); w(f'p{i}/{f}',f'v{cnt[0]}\n'); steps.append(f'p{i}/{f}')
                time.sleep(R.choice([0,.1,.4,1]))
            quiet()
            if P.poll() is not None: rep.append(f'{seed} WRONG watch ended'); break
            F=f'{D}/f'; shutil.rmtree(F,ignore_errors=True); os.makedirs(F+'/h'); shutil.copytree(W,F+'/w',ignore=shutil.ignore_patterns('out*','.git','cache','tmp'))
            z=os.path.getsize(D+'/runs'); f=sh(f"git init -qb main; git config user.email a@b.c; git config user.name a; git add -A; git commit -qm a; RUNLOG=/dev/null bun {VX} run t --all",F+'/w',F+'/h')
            g=lambda b,i:open(f'{b}/p{i}/{M[i]["out"]}/o').read() if os.path.exists(f'{b}/p{i}/{M[i]["out"]}/o') else None
            bad=[f'p{i}' for i in M if g(W,i)!=g(F+'/w',i) or g(W,i) is None]
            if bad: rep.append(f'{seed} round {rnd} WRONG {bad} (fresh exit {f.returncode}) after {steps}'); break
            z=os.path.getsize(D+'/runs'); sh(f'bun {VX} run t --all'); ran=set(open(D+'/runs').read()[z:].split()); ex=[x for x in ran if M[int(x[1:])]['cache'] and not any(not M[j]['cache'] for j in M)]
            if ex: rep.append(f'{seed} round {rnd} EXTRA {ex} after {steps}')
            quiet(1)
    finally: P.send_signal(signal.SIGTERM); P.wait()
    print('\n'.join(rep) or f'{seed} ok',flush=True)
    if not rep: shutil.rmtree(D,ignore_errors=True)
def safe(s):
    try: one(s)
    except Exception as e: print(s,'SCRIPT',repr(e)[:400],flush=True)
with X(int(os.environ.get('JOBS','4'))) as x: list(x.map(safe,map(int,sys.argv[1:])))
