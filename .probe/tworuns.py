# tworuns.py <seed> <secs> [REM=<port>: both runs as CI jobs on one remote cache (../remote-cache/server.ts); a fresh machine then builds from that cache alone] [SAME=1: one TMPDIR, the lock works] [CONT=1 SAME=1: the second run in a container of this kernel: own process ids, own /tmp of the same name] [VXB=<vx>]: two shells with own TMPDIR run vx in one checkout at once (edits between); afterwards dist is deleted and every entry replayed: a hit that is not the whole, right build is a wrong save
import os,sys,random,subprocess,time,tempfile,shutil,re
seed,secs=int(sys.argv[1]),float(sys.argv[2]); R=random.Random(seed); B=tempfile.mkdtemp(prefix='tr.',dir=os.environ.get('BASE','/home/user/p')); W=B+'/w'; VX=os.environ.get('VXB','/home/user/p/cbin/vx')
def E(n):
    t=B+('/t' if 'SAME' in os.environ else f'/t{n}'); os.makedirs(t,exist_ok=True); return dict(os.environ,HOME=B+'/h',TMPDIR=t,GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',VX_HANDED_OFF='1',**CIE)
os.makedirs(B+'/h'); os.makedirs(W+'/.vx')
REM=os.environ.get('REM'); CIE={}
if REM:
    HF='/mnt/project-files/org/hardening-findings/'; bg=subprocess.Popen(['/root/.bun/bin/bun',HF+'remote-cache/server.ts',REM,B,f'http://127.0.0.1:{REM}'],env=dict(os.environ,VXREPO='/home/user/vx'),stdout=open(B+'/server.log','w'),stderr=subprocess.STDOUT)
    import atexit; atexit.register(bg.kill)
    while not os.path.exists(B+'/feature.tok'): time.sleep(.1); assert bg.poll() is None,open(B+'/server.log').read()
    open(B+'/ev.json','w').write('{"repository":{"default_branch":"main","full_name":"acme/app"}}')
    CIE=dict(CI='1',GITHUB_ACTIONS='true',GITHUB_REPOSITORY='acme/app',GITHUB_REF='refs/heads/main',GITHUB_REF_NAME='main',GITHUB_EVENT_NAME='push',GITHUB_EVENT_PATH=B+'/ev.json',VX_CACHE_TOKEN=open(B+'/main.tok').read())
    os.makedirs(W+'/node_modules/@vzn')
    for x in ('vx','vx-cache','vx-ci'): os.symlink('/home/user/vx/packages/'+x,W+'/node_modules/@vzn/'+x)
def wr(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
wr('.gitignore','dist\nnode_modules\n.vx/cache\n'); wr('.vx/workspace.ts','export default { plugins: [] }\n' if not REM else f"import {{ vxCache }} from '@vzn/vx-cache'\nimport {{ github }} from '@vzn/vx-ci'\nexport default {{ plugins: [github(), vxCache({{ url: 'http://127.0.0.1:{REM}', issuer: 'https://token.actions.githubusercontent.com', repository: 'acme/app' }})] }}\n"); P=3; N=6
for i in range(P):
    wr(f'p{i}/src/x','v0'); wr(f'p{i}/vx.config.ts',"export default { tasks: { build: { %s exec: { command: 'mkdir -p dist; for i in 1 2 3 4 5 6; do cp src/x dist/f$i; sleep 0.0%d; done' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n"%(f"dependsOn: ['p{i-1}#build']," if i==2 else '',R.randint(1,9)))
def sh(c,n=1): p=subprocess.run(c,shell=True,cwd=W,env=E(n),capture_output=True,text=True); return p.returncode,p.stdout+p.stderr
r,o=sh(f'git init -q -b main; {VX} lock; git add -A; git -c user.name=a -c user.email=a@a commit -qm x'); assert r==0,o
def look():
    bad=[]
    for i in range(P):
        s=open(f'{W}/p{i}/src/x').read(); d=f'{W}/p{i}/dist'; got={f:open(d+'/'+f).read() for f in sorted(os.listdir(d))} if os.path.isdir(d) else {}
        if got!={f'f{k}':s for k in range(1,N+1)}: bad.append((f'p{i}',s,got))
    return bad
T=time.time(); step=wrong=live=red=far=hits=0; said={}; c=0
while time.time()-T<secs:
    step+=1; c+=1
    for i in range(P):
        if R.random()<.7: wr(f'p{i}/src/x',f'v{c}')
    a=subprocess.Popen([VX,'run','build','--all'],cwd=W,env=E(1),stdout=-1,stderr=subprocess.STDOUT,text=True); time.sleep(R.uniform(0,.6)); b=subprocess.Popen((['unshare','-mpf','--kill-child','--mount-proc','sh','-c','mount -t tmpfs t "$TMPDIR"; exec "$0" "$@"'] if 'CONT' in os.environ else [])+[VX,'run','build','--all']+(['--force'] if R.random()<.3 else []),cwd=W,env=E(2),stdout=-1,stderr=subprocess.STDOUT,text=True)
    if 'STOP' in os.environ: time.sleep(R.uniform(.15,.7)); b.send_signal(R.choice([2,9]))   # STOP=1: the second run is stopped (Ctrl-C or kill)
    oa,ob=a.communicate()[0],b.communicate()[0]
    if a.returncode or b.returncode: red+=1
    for l in (oa+ob).split('\n'):
        if '[vx]' in l or '✗' in l: k=re.sub(r'\d+','#',l)[:170]; said[k]=said.get(k,0)+1
    if look(): live+=1
    subprocess.run('rm -rf p*/dist',shell=True,cwd=W); r,o=sh(f'{VX} run build --all'); L=look()
    if REM:
        subprocess.run(['rm','-rf',W+'/.vx/cache',B+'/h2']); os.makedirs(B+'/h2'); subprocess.run('rm -rf p*/dist',shell=True,cwd=W)
        p=subprocess.run([VX,'run','build','--all'],cwd=W,env=dict(E(1),HOME=B+'/h2'),capture_output=True,text=True); o2=p.stdout+p.stderr; L2=look(); hits+=o2.count('remote')
        if L2: far+=1; print('step',step,'WRONG ON A FRESH MACHINE',L2[:2],[l for l in o2.split('\n') if 'cache  ' in l],'a',a.returncode,'b',b.returncode,flush=True)
    if L or r: wrong+=1; print('step',step,'rc',r,'WRONG SAVE',L[:2],[l for l in o.split('\n') if 'cache  ' in l],'a',a.returncode,'b',b.returncode,flush=True)
print('seed',seed,'steps',step,'wrong saves',wrong,'left wrong by the pair',live,'red pairs',red,*(['wrong on a fresh machine',far,'remote mentions',hits] if REM else [])); [print('  ',v,'x',k) for k,v in sorted(said.items(),key=lambda x:-x[1])[:6]]
