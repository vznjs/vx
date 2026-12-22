import os as _o; VXR=_o.environ['VXREPO']
# editwalk.py <seed>: random packages (cached, uncached, no-op source tasks, groups, generated code that is committed or not), edits / undos / deletions / renames while `vx run` goes, runs ended early (STOP=1: Ctrl-C, SIGTERM; STOP=2: also Ctrl-C twice and kill -9), two checkouts on one store (WT=1). A quiet run must then give what the files say.
import os,random,subprocess,sys,shutil,json,time,signal
seed=int(sys.argv[1]); R=random.Random(seed); E=os.environ
VX=E.get('VXREPO',VXR); STEPS=int(E.get('STEPS','8')); STOP=int(E.get('STOP','0')); tag=f"ew{E.get('TAG','')}-{seed}"
W0=f"/private/tmp/cr/w/{tag}"; H=f"/private/tmp/cr/h/{tag}"
for d in (W0,H,W0+'-wt'): shutil.rmtree(d,ignore_errors=True)
os.makedirs(W0); os.makedirs(H)
env={**E,'HOME':H,'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'}
W=W0; SBX=E.get('SBX')=='1'; sb=lambda r,w:{'sandbox':{'allow':{'read':sorted(set(r)),'write':w}}} if SBX else {}
def sh(c,d=None): return subprocess.run(c,shell=True,cwd=d or W,env=env,capture_output=True,text=True,timeout=60)
def must(c):
    x=sh(c)
    if x.returncode: print('SETUP',c,x.stdout[-700:],x.stderr[-500:]); sys.exit(2)
def w(p,s): p=f"{W}/{p}"; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
def r(p):
    try: return open(f"{W}/{p}").read()
    except OSError: return None
CLI=f"bun {VX}/packages/vx/src/bin.ts"
N=5; P={}
for i in range(N):
    P[f"p{i}"]={'deps':[f"p{j}" for j in range(i) if R.random()<.5],'kind':R.choice(['cached','cached','cached','uncached','noopsrc']),'gen':R.choice([None,None,'committed','ignored']),'rdsrc':R.random()<.4,'slow':R.choice([0,.05,.15,.4])}
os.makedirs(f"{W}/node_modules/@vzn"); os.symlink(f"{VX}/packages/vx",f"{W}/node_modules/@vzn/vx")
ign='node_modules\ndist\nout\n.vx/cache\n'
for n,c in P.items():
    pn=f'packages/{n}'; w(f"{pn}/package.json",json.dumps({'name':n}))
    for f in 'abc': w(f"{pn}/src/{f}.txt",f"{n}{f} 0\n")
    w(f"{pn}/spec.txt",f"{n}spec 0\n"); T={'src':{'inputs':{'files':['src/**']}}}
    up=[]; rd=''
    if c['gen']:
        T['gen']={'exec':{**(sb(['spec.txt'],['gen/'])),'command':f"sleep {c['slow']/2}; mkdir -p gen; tr a-z A-Z < spec.txt > gen/g.txt"},'inputs':{'files':['spec.txt']},'outputs':{'files':['gen/**']},'cache':True}
        up.append('gen'); rd+=' gen/g.txt'
        if c['gen']=='ignored': ign+=f"{pn}/gen\n"
        else: w(f"{pn}/gen/g.txt",f"{n}spec 0\n".upper())
    for d in c['deps']:
        if P[d]['kind']=='noopsrc' or c['rdsrc']: up.append(f"packages/{d}#src"); rd+=f" ../{d}/src/*.txt"
        if P[d]['kind']!='noopsrc': up.append(f"packages/{d}#build"); rd+=f" ../{d}/dist/o"
    c['rd']=rd
    if c['kind']!='noopsrc':
        by=c['gen'] and R.random()<.5; c['bytes']=by; inp=['src/**']+(['gen/**'] if by else [])
        T['build']={'dependsOn':up,'exec':{**(sb(['src']+[x.replace('/*.txt','').replace('/o','').replace('/g.txt','') for x in rd.split()],['dist/'])),'command':f"sleep {c['slow']}; mkdir -p dist; cat src/*.txt{rd} > dist/o; sleep {c['slow']}"},'inputs':{'files':inp,**({'tasks':[u for u in up if u!='gen']} if by else {})},'outputs':{'files':['dist/**']},**({'cache':True} if c['kind']=='cached' else {})}
    else: T['build']={'dependsOn':['src']}
    w(f"{pn}/vx.config.mjs",'export default '+json.dumps({'tasks':T}))
w('package.json','{"name":"r","private":true,"workspaces":["packages/*"]}'); w('.gitignore',ign)
w('.vx/workspace.ts',"import { defineWorkspace } from '@vzn/vx'\n"+("import { sandbox } from '@vzn/vx-sandbox'\nexport default defineWorkspace({ plugins: [sandbox()] })\n" if SBX else "export default defineWorkspace({})\n"))
if SBX: os.symlink(f"{VX}/packages/vx-sandbox",f"{W}/node_modules/@vzn/vx-sandbox")
must("git init -q -b main . && git config user.name t && git config user.email t@t"); must(CLI+" lock"); must("git add -A && git commit -qm x")
WS=[W0]
if E.get('WT')=='1':
    must(f"git worktree add -q {W0}-wt -b wt"); os.symlink(f"{W0}/node_modules",f"{W0}-wt/node_modules"); WS.append(W0+'-wt')
def srcs(n):
    d=f"{W}/packages/{n}/src"; return ''.join(open(f"{d}/{f}").read() for f in sorted(os.listdir(d)) if f.endswith('.txt'))
def exp(n):
    c=P[n]; s=srcs(n)
    if c['gen']: s+=r(f"packages/{n}/spec.txt").upper()
    for d in c['deps']:
        if P[d]['kind']=='noopsrc' or c['rdsrc']: s+=srcs(d)
        if P[d]['kind']!='noopsrc': s+=exp(d)
    return s
vals=[0]
def op(st):
    n=R.choice(list(P)); d=f"packages/{n}/src"; k=R.choice(['edit','edit','edit','undo','undo','rm','ren','spec','all']+(['all']*5 if E.get('OUT')=='1' else []))
    fs=[f for f in os.listdir(f"{W}/{d}")]
    if k=='undo' and st: p,t=st.pop(); w(p,t); return f"undo {p}"
    if k=='rm' and len(fs)>1: f=R.choice(fs); st.append((f"{d}/{f}",r(f"{d}/{f}"))); os.remove(f"{W}/{d}/{f}"); return f"rm {n}/{f}"
    if k=='ren':
        f=R.choice(fs); st.append((f"{d}/{f}",r(f"{d}/{f}"))); os.rename(f"{W}/{d}/{f}",f"{W}/{d}/{R.choice('abcd')}.txt"); return f"ren {n}/{f}"
    if k=='all' and E.get('OUT')=='1':
        p=f"packages/{n}/{R.choice(['gen/g.txt','dist/o'])}"; t=r(p)
        if t is not None:
            if R.random()<.25: os.remove(f"{W}/{p}"); st.append((p,t)); return f"rm-out {p[9:]}"
            w(p,f"GARBAGE {n}\n"); st.append((p,t)); return f"edit-out {p[9:]}"
    p=f"packages/{n}/spec.txt" if k=='spec' else f"{d}/{R.choice(fs)}"
    st.append((p,r(p))); w(p,f"{n} {R.choice([1,2,3])}\n"); return f"edit {p[9:]}"
bad=0; stacks={x:[] for x in WS}
for s in range(STEPS):
    W=R.choice(WS); st=stacks[W]; acts=[op(st) for _ in range(R.choice([0,1,2]))]+['|']
    q=subprocess.Popen(f"exec {CLI} run build --all --concurrency={R.choice([1,2,4,8])}",shell=True,cwd=W,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,start_new_session=True); t0=time.time()
    for _ in range(R.choice([1,2,3,5])):
        time.sleep(R.random()*.7)
        if q.poll() is not None: break
        acts.append(f"{time.time()-t0:.2f} {op(st)}")
    side=None
    if E.get('BOTH')=='1':
        V2=[x for x in WS if x!=W][0]; side=subprocess.Popen(f"exec {CLI} run build --all",shell=True,cwd=V2,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
    if STOP and R.random()<.6 and q.poll() is None:
        time.sleep(R.random()*.8); h=R.choice(['INT','TERM']+(['INT2','KILL'] if STOP>1 else [])); acts.append(f"{time.time()-t0:.2f} {h}")
        try:
            os.killpg(q.pid,{'INT':2,'TERM':15,'INT2':2,'KILL':9}[h])
            if h=='INT2': time.sleep(R.random()*.3); os.killpg(q.pid,2)
        except ProcessLookupError: pass
    o1=q.communicate(timeout=60)[0]
    if side: o1+='\n--other worktree\n'+side.communicate(timeout=60)[0]
    if h9:=(st and R.random()<.5):
        while st: p,t=st.pop(); w(p,t)
        sh("git checkout -q -- packages && git clean -fdq packages"); acts.append('restore all')
    if R.random()<.3: sh("rm -rf packages/*/dist"); acts.append('wipe')
    WW=W
    for W in (WS if E.get('BOTH')=='1' else [WW]):
        x=sh(f"{CLI} run build --all")
        if x.returncode: bad=1; print('RC',s,acts,x.stdout[-900:],x.stderr[-600:]); break
        for n,c in P.items():
            if c['kind']!='noopsrc' and r(f"packages/{n}/dist/o")!=exp(n):
                bad=1; print(f"WRONG step {s} {W[-3:]} {n} {c} {acts}\n got {r(f'packages/{n}/dist/o')!r}\nwant {exp(n)!r}\n--first\n"+o1[-1800:]+"\n--quiet\n"+x.stdout[-900:]); break
        if bad: break
    W=WW
    if bad: break
print('BAD' if bad else 'ok',tag,flush=True)
if not bad: [shutil.rmtree(x,ignore_errors=True) for x in (W0,H,W0+'-wt')]
