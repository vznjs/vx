# watch-output.py <seed>...: random tasks and servers that log every line they print; vx watch over random saves;
# then every line a requested task or a server wrote must be in what vx watch printed (servers: exactly once, in order).
# VXREPO=<checkout>, OUTDIR, JOBS, TTY=1 (runs under `script`, a real terminal)
import os,sys,re,random,shutil,subprocess,time,signal
from concurrent.futures import ThreadPoolExecutor as X
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
def one(seed):
    R=random.Random(seed); D=os.environ.get('OUTDIR','/home/user/wo')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); os.makedirs(D+'/said')
    E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',SAID=D+'/said')
    def w(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
    w('.vx/workspace.ts','export default {}\n'); w('.gitignore','node_modules\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('package.json','{"name":"root"}')
    w('say.sh','''# name lines gap [end]: prints and records
r=$1.$$; i=0; B=0; [ -n "$4" ] && grep -q bad src/a && { B=1; echo $$ >> "$SAID/../failed"; }; while [ $i -lt $2 ]; do i=$((i+1)); l="T $r $i"; echo "$l" >> "$SAID/$1"; if [ $((i%3)) = 0 ]; then echo "$l" >&2; else echo "$l"; fi; [ $3 = 0 ] || sleep $3; done; exit $B
''')
    n=R.randint(2,4); tasks={}; servers=[]
    for p in range(n):
        w(f'p{p}/package.json','{"name":"p%d"}'%p); w(f'p{p}/src/a','v0\n'); ts=[]
        for t in range(R.randint(1,2)):
            k=R.choice(['cached','uncached','fails','server']); id=f'p{p}-t{t}'; deps=[f'p{q}#{u}' for q in range(p) for u in tasks.get(q,[]) if R.random()<.3]
            d=f"dependsOn: {deps}, " if deps else ''; g=R.choice(['0','0','0.02']); L=R.choice([1,3,40])
            cmd=f'sh ../say.sh {id} {L} {g}'
            if k=='server': servers.append(id); c=f"{d}inputs: {{ files: ['src/**'] }}, exec: {{ command: 'echo UP; exec sh ../say.sh {id} 100000 {R.choice(['0.03','0.2'])}', persistent: {{ readyWhen: 'UP' }}, env: {{ passThrough: ['SAID'] }} }}"
            else:
                if k=='fails': cmd+=' f'
                c=f"{d}inputs: {{ files: ['src/**'] }}, "+("cache: true, outputs: { files: [] }, " if k!='uncached' else '')+f"exec: {{ command: '{cmd}', env: {{ passThrough: ['SAID'] }} }}"
            ts.append((f't{t}',c))
        tasks[p]=[t for t,_ in ts]; w(f'p{p}/vx.config.ts','export default { tasks: {\n'+',\n'.join(f'  {t}: {{ {c} }}' for t,c in ts)+'\n} }\n')
    subprocess.run('git init -qb main; git config user.email a@b.c; git config user.name a',shell=True,cwd=W,env=E)
    r=subprocess.run(f'bun {VX} lock',shell=True,cwd=W,env=E,capture_output=True,text=True)
    if r.returncode: print(seed,'LOCK',r.stderr[-300:]); return
    subprocess.run('git add -A; git commit -qm a',shell=True,cwd=W,env=E)
    allids=[f'p{p}#{t}' for p in tasks for t in tasks[p]]; sel=R.choice(['all',allids,R.sample(allids,max(1,len(allids)//2)),R.sample(allids,1)])
    args='t0 t1 --all' if sel=='all' and any(len(t)>1 for t in tasks.values()) else ('t0 --all' if sel=='all' else ' '.join(sel))
    req={i.replace('#','-') for i in (allids if sel=='all' else sel)}
    cmd=f'bun {VX} watch {args}'; cmd=f"script -qfec '{cmd}' /dev/null" if os.environ.get('TTY') else cmd
    P=subprocess.Popen('exec '+cmd,shell=True,cwd=W,env=E,stdin=subprocess.DEVNULL,stdout=open(D+'/log','wb'),stderr=subprocess.STDOUT,start_new_session=True)
    time.sleep(3)
    for i in range(12):
        p=R.randrange(n); w(f'p{p}/src/a',(f'bad{i}\n' if R.random()<.25 else f'v{i+1}\n')); time.sleep(R.choice([0,.1,.4,1,2.5]))
    time.sleep(4); os.killpg(P.pid,signal.SIGINT)
    try: P.wait(20)
    except subprocess.TimeoutExpired: print(seed,'DID NOT END'); os.killpg(P.pid,signal.SIGKILL)
    raw=open(D+'/log','rb').read().decode('utf8','replace'); log=re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)','',raw).replace('\r','\n')
    got={}
    for m in re.finditer(r'T (p\d-t\d)\.(\d+) (\d+)(?!\d)',log): got.setdefault(m[1],[]).append((m[2],int(m[3])))
    bad=[]; failed=set(open(D+'/failed').read().split()) if os.path.exists(D+'/failed') else set(); broad='--all' in args
    for f in os.listdir(D+'/said'):
        said=[(a.split('.')[-1],int(b)) for _,a,b in (l.split() for l in open(f'{D}/said/{f}').read().split('\n') if l.count(' ')==2)]; g=got.get(f,[])
        if f not in req: continue
        if f in servers:
            for pid in dict.fromkeys(a for a,_ in said):
                s=[b for a,b in said if a==pid]; o=[b for a,b in g if a==pid]
                if len(o)!=len(set(o)): bad.append(f'{f}.{pid} server line twice')
                miss=[b for b in s if b not in set(o)]; tail=[b for b in miss if b>s[-1]-3]
                if len(miss)>len(tail): bad.append(f'{f}.{pid} server lost {len(miss)} of {len(s)}, first {miss[:5]}')
                for k in (0,1):
                    q=[b for b in o if (b%3==0)==bool(k)]
                    if q!=sorted(q): bad.append(f'{f}.{pid} server order')
        else:
            for pid in dict.fromkeys(a for a,_ in said):
                s=[b for a,b in said if a==pid]; o=[b for a,b in g if a==pid]
                if broad and pid not in failed: continue
                if set(s)-set(o): bad.append(f'{f}.{pid} task lost {len(set(s)-set(o))} of {len(s)}')
    print(seed,'req',len(req),'servers',len(servers),'runs',sum(len({l.split()[1] for l in open(f'{D}/said/{f}') if l.count(' ')==2}) for f in os.listdir(D+'/said')),'ok' if not bad else 'BAD '+'; '.join(bad[:6]),f'[{args}]',flush=True)
    if not bad: shutil.rmtree(D,ignore_errors=True)
def safe(s):
    try: one(s)
    except Exception as e: print(s,'SCRIPT',repr(e)[:300])
with X(int(os.environ.get('JOBS','4'))) as x: list(x.map(safe,map(int,sys.argv[1:])))
