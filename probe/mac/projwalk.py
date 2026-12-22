import os as _o; VXR=_o.environ['VXREPO']
# projwalk.py <seed> [steps=22]: projects added, deleted, renamed, moved to another folder, swapped, re-added, over two branches and a stash-free checkout, with `vx lock` and `vx run` finished or killed in between. Every project's dist must be what its sources and its dependencies' say; a deleted project must not run; `vx lock --check` must agree
import os,sys,random,subprocess,shutil,tempfile,time,signal
seed=int(sys.argv[1]); R=random.Random(seed); STEPS=int((sys.argv+[0,'22'])[3] if len(sys.argv)<3 else sys.argv[2]); B=tempfile.mkdtemp(prefix='pw.',dir='/private/tmp'); W=B+'/w'; H=B+'/h'; os.makedirs(W+'/.vx'); os.makedirs(H)
env=dict(os.environ,HOME=H,GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1'); VX=['bun',''+VXR+'/packages/vx/src/bin.ts']; log=[]
def sh(*a,**k): return subprocess.run(a,cwd=W,env=env,capture_output=True,text=True,errors='replace',timeout=90,**k)
def git(*a):
    r=sh('git','-c','user.name=a','-c','user.email=a@a',*a); assert r.returncode==0,(a,r.stdout+r.stderr); return r.stdout
def wr(p,t): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(t)
P={} # name -> [folder, deps, {file:text}]
def emit(n):
    d,deps,fs=P[n]; shutil.rmtree(f'{W}/{d}/src',ignore_errors=True)
    for f,t in fs.items(): wr(f'{d}/src/{f}',t)
    rel=' '.join(os.path.relpath(P[x][0],d)+'/dist/o' for x in deps); go=R.random()<.5
    wr(f'{d}/vx.config.ts',f"export default {{ name: '{n}', tasks: {{ build: {{ dependsOn: {[x+'#build' for x in deps]}, exec: {{ command: 'mkdir -p dist; {{ echo {n}; cat src/* {rel}; }} > dist/o' }}, inputs: {{ files: ['src/**'] }}, outputs: {{ files: ['dist/**'] }}, cache: true }} }} }}\n")
def want(n): d,deps,fs=P[n]; return n+'\n'+''.join(fs[f] for f in sorted(fs))+''.join(want(x) for x in deps)
def users(n): return [x for x in P if n in P[x][1]]
def gone(d):
    # as git rm / rm -r / git mv do it: sometimes the ignored dist stays behind
    if R.random()<.5: shutil.rmtree(f'{W}/{d}',ignore_errors=True)
    else:
        shutil.rmtree(f'{W}/{d}/src',ignore_errors=True)
        for f in('vx.config.ts','vx.lock.json'):
            try: os.remove(f'{W}/{d}/{f}')
            except OSError: pass
cnt=[0]
def folder():
    used={v[0] for v in P.values()}; return R.choice([f for f in [f'{g}/{x}' for g in('packages','apps','libs') for x in 'pqrst'] if f not in used])
def add(n=None):
    n=n or R.choice([x for x in 'abcdefgh' if x not in P] or ['z%d'%len(P)]); deps=R.sample(sorted(P),min(len(P),R.randint(0,2))); P[n]=[folder(),deps,{'x':f'{n}{R.randint(0,2)}\n'}]; emit(n)
def reach(n): return {n}.union(*[reach(x) for x in P[n][1]]) if P[n][1] else {n}
def op():
    k=R.choice(['add','del','rename','move','swap','edit','file','deps','edit'])
    if k=='add' or len(P)<3: k='add'; add()
    elif k=='del':
        n=R.choice(sorted(P)); d=P[n][0]
        for u in users(n): P[u][1].remove(n)
        us=[u for u in P if u!=n]; del P[n]; gone(d); [emit(u) for u in us]
    elif k=='rename':
        n=R.choice(sorted(P)); m=R.choice([x for x in 'abcdefghij' if x not in P]); us=users(n); P[m]=P.pop(n)
        for u in us: P[u][1]=[m if x==n else x for x in P[u][1]]
        [emit(u) for u in us+[m]]
    elif k=='move':
        n=R.choice(sorted(P)); d=P[n][0]; f=folder(); 
        if R.random()<.5 and not os.path.exists(f'{W}/{f}'): os.makedirs(os.path.dirname(f'{W}/{f}'),exist_ok=True); os.rename(f'{W}/{d}',f'{W}/{f}')
        else: gone(d)
        P[n][0]=f; [emit(u) for u in users(n)+[n]]
    elif k=='swap':
        a,b=R.sample(sorted(P),2); P[a][0],P[b][0]=P[b][0],P[a][0]; [emit(x) for x in P]
    elif k=='edit': n=R.choice(sorted(P)); P[n][2][R.choice(sorted(P[n][2]))]=f'{n}{R.randint(0,2)}\n'; emit(n)
    elif k=='file':
        n=R.choice(sorted(P)); 
        if 'y' in P[n][2]: del P[n][2]['y']
        else: P[n][2]['y']='y%d\n'%R.randint(0,2)
        emit(n)
    else:
        n=R.choice(sorted(P)); c=[x for x in P if n not in reach(x)]; P[n][1]=R.sample(sorted(c),min(len(c),R.randint(0,2))); emit(n)
    return k
def vx(*a,kill=False):
    if not kill: return sh(*VX,*a)
    p=subprocess.Popen(VX+list(a),cwd=W,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True); time.sleep(R.uniform(.05,.6)); os.killpg(p.pid,signal.SIGKILL) if p.poll() is None else 0; p.wait()
def check(what):
    r=vx('lock'); q=vx('lock','--check'); 
    if r.returncode or q.returncode: return fail(what+' lock',r.stdout+r.stderr+q.stdout+q.stderr)
    sel=R.choice([['--all'],['--all'],['one']]); names=sorted(P)
    if sel==['one']: n=R.choice(names); names=sorted(reach(n)); r=vx('run',f'{n}#build')
    else: r=vx('run','build','--all')
    if r.returncode: return fail(what+' run',r.stdout+r.stderr)
    for n in names:
        try: g=open(f'{W}/{P[n][0]}/dist/o').read()
        except OSError: g=None
        if g!=want(n): return fail(f'{what} {n} in {P[n][0]}: has {g!r} wants {want(n)!r}',r.stdout+r.stderr)
    live={v[0] for v in P.values()}
    if sel!=['one'] and f' {len(P)} total' not in r.stdout+r.stderr: return fail(what+' project count',r.stdout+r.stderr)
def fail(w,o): print(f'WRONG seed {seed} {w}\n{o[-1800:]}\nlog {log}\nkept {B}',flush=True); os._exit(1)
wr('.gitignore','dist\n.vx/cache\n'); wr('.vx/workspace.ts','export default { plugins: [] }\n'); git('init','-q','-b','main')
for _ in range(3): add()
vx('lock'); git('add','-A'); git('commit','-qm','x'); git('branch','other'); import copy; S={'main':copy.deepcopy(P),'other':copy.deepcopy(P)}; cur='main'
for i in range(STEPS):
    k=[op() for _ in range(R.randint(1,3))]; log.append(k)
    if R.random()<.4: vx('lock',kill=True); log.append('klock')
    if R.random()<.3: vx('run','build','--all',kill=True); log.append('krun')
    if R.random()<.7: check(f'step {i}')
    if R.random()<.35:
        vx('lock'); git('add','-A'); git('commit','-qm','s','--allow-empty'); S[cur]=copy.deepcopy(P); cur='other' if cur=='main' else 'main'; git('checkout','-q',cur); P.clear(); P.update(copy.deepcopy(S[cur])); log.append('to '+cur); check(f'step {i} after checkout')
print(f'seed {seed} ok {STEPS} steps, {len(P)} projects',flush=True); shutil.rmtree(B)
