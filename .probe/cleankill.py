# cleankill.py <vx> <seed> <secs>: vx cache clean (with and without limits) beside runs, either of them killed -9 at random; afterwards every run must pass with right outputs and the index must hold no build whose files are gone
import os,sys,random,subprocess,time,tempfile,glob,sqlite3
VX,seed,secs=sys.argv[1],int(sys.argv[2]),float(sys.argv[3]); R=random.Random(seed); B=tempfile.mkdtemp(prefix='ck.',dir=os.environ.get('BASE','/home/user/p')); W=B+'/w'; [os.makedirs(d) for d in(W+'/.vx',B+'/h')]; P=8
env=dict(os.environ,HOME=B+'/h',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',VX_HANDED_OFF='1')
def wr(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=env,capture_output=True,text=True)
wr('.gitignore','dist\n.vx/cache\n.vx/tmp\n'); wr('.vx/workspace.ts','export default { plugins: [] }\n'); S=[R.choice([100,300000,3000000]) for _ in range(P)]
for i in range(P): wr(f'p{i}/src/x','0\n'); d=f"dependsOn: ['p{i-1}#build'], " if i%3 else ''; wr(f'p{i}/vx.config.ts',f"export default {{ tasks: {{ build: {{ {d}exec: {{ command: 'mkdir -p dist/n; cat src/x > dist/o; head -c {S[i]} /dev/zero > dist/n/b' }}, inputs: {{ files: ['src/**'] }}, outputs: {{ files: ['dist/**'] }}, cache: true }} }} }}\n")
sh('git init -q -b main; git add -A; git -c user.name=a -c user.email=a@a commit -qm x'); assert sh(f'{VX} lock').returncode==0; T0=time.time(); n=bad=kills=gone=0
while time.time()-T0<secs:
    n+=1; vs=[str(R.randint(0,3)) for _ in range(P)]; [wr(f'p{i}/src/x',vs[i]+'\n') for i in range(P)]
    if R.random()<.5: sh('rm -rf p*/dist')
    ps=[subprocess.Popen('exec '+c,shell=True,cwd=W,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True) for c in R.sample([f'{VX} run build --all',f'{VX} cache clean',f'{VX} cache clean --max-size {R.choice(["1M","5M","12M"])}',f'{VX} cache clean --older-than 1s',f'{VX} run build --all --force'],R.randint(1,3)) if not time.sleep(R.uniform(0,.12))]
    ks=set()
    for p in ps:
        if R.random()<.45: time.sleep(R.uniform(0,.2)); p.kill(); ks.add(p); kills+=1
    for p in ps:
        o=p.communicate()[0]
        if p not in ks and p.returncode: bad+=1; bad<6 and print(n,'FAILED beside',p.args[-40:],p.returncode,o[-400:],flush=True)
    r=sh(f'{VX} run build --all')
    w=[i for i in range(P) if not os.path.exists(f'{W}/p{i}/dist/o') or open(f'{W}/p{i}/dist/o').read().strip()!=vs[i] or os.path.getsize(f'{W}/p{i}/dist/n/b')!=S[i]]
    if w or r.returncode: bad+=1; bad<6 and print(n,'WRONG',w,r.returncode,r.stdout[-300:],r.stderr[-300:],flush=True)
    elif 'dropped' in r.stdout+r.stderr or 'orrupt' in r.stdout+r.stderr: gone+=1; gone<4 and print(n,'said:',[l for l in (r.stdout+r.stderr).split('\n') if 'dropped' in l or 'orrupt' in l][:2],flush=True)
print('seed',seed,'rounds',n,'kills',kills,'bad',bad,'warned',gone,B)
