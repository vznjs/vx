# addwalk.py <vx> <seed> <secs>: chains of 2 or 3 tasks writing one dist (each depends on the one before), files named by content, edits back and forth, kills at random moments, --force, --no-cache, single task runs, dist removed or partly removed. After a run that says done dist must be exactly what a build from nothing leaves.
import json,os,sys,random,subprocess,time,tempfile
VX,seed,secs=sys.argv[1],int(sys.argv[2]),float(sys.argv[3]); R=random.Random(seed); B=tempfile.mkdtemp(prefix='aw.',dir=os.environ.get('BASE','/home/user/p')); W=B+'/w'; os.makedirs(W+'/.vx'); os.makedirs(B+'/h')
env=dict(os.environ,HOME=B+'/h',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',VX_HANDED_OFF='1'); P=4
def wr(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=env,capture_output=True,text=True)
wr('.gitignore','dist\n.vx/cache\n.vx/tmp\n'); SAME='SAME' in os.environ; wr('.vx/workspace.ts','export default { plugins: []'+(', run: { rules: { exclusiveOutputs: false } }' if SAME else '')+' }\n')
C=[R.choice([2,3]) for _ in range(P)]; G=[R.choice(['same','ext'] if SAME else ['ext']) for _ in range(P)]; T=['a','b','c']
for i in range(P):
    ts=[]
    for k in range(C[i]):
        t=T[k]; dep=f"dependsOn: ['{T[k-1]}'], " if k else ''
        # every file: <task>-<version>.<ext> of size varying, a fixed one, a nested one present for odd versions; b also overwrites nothing of a
        cmd=f"mkdir -p dist/n && v=$(cat src/{t}) && echo $v > dist/{t}-$v.{t}x && head -c {R.choice([10,200000,3000000])} /dev/zero | tr '\\0' $v > dist/{t}.{t}x && sleep 0.0{R.randint(0,9)} && if [ $((v%2)) = 1 ]; then echo $v > dist/n/{t}.{t}x; fi"
        if k: cmd+=f" && cat dist/{T[k-1]}-*.{T[k-1]}x > dist/in-{t}.{t}x"
        g="'dist/**'" if G[i]=='same' else f"'dist/**/*.{t}x'"
        ts.append(f"{t}: {{ {dep}exec: {{ command: {json.dumps(cmd)} }}, inputs: {{ files: ['src/{t}'] }}, outputs: {{ files: [{g}] }}, cache: true }}")
        wr(f'p{i}/src/{t}','0\n')
    wr(f'p{i}/vx.config.ts','export default { tasks: { '+', '.join(ts)+' } }\n')
sh('git init -q -b main'); l=sh(f'{VX} lock'); assert l.returncode==0,l.stdout+l.stderr
def want(i,n):
    d={}
    v=[open(f'{W}/p{i}/src/{T[k]}').read().strip() for k in range(n)]
    for k in range(n):
        t=T[k]; d[f'{t}-{v[k]}.{t}x']=v[k]+'\n'; d[f'{t}.{t}x']=v[k]
        if int(v[k])%2: d[f'n/{t}.{t}x']=v[k]+'\n'
        if k: d[f'in-{t}.{t}x']=v[k-1]+'\n'
    return d
def have(i):
    d={}; r=f'{W}/p{i}/dist'
    for a,_,fs in os.walk(r):
        for f in fs:
            p=os.path.join(a,f); s=open(p).read(); q=os.path.relpath(p,r); d[q]=s[:1] if len(s)>5 and len(set(s))==1 else s
    return {k:(x[:1] if k in('a.ax','b.bx','c.cx') and len(set(x))==1 else x) for k,x in d.items()}
T0=time.time(); n=bad=kills=0; hist=[]
while time.time()-T0<secs:
    n+=1
    for _ in range(R.randint(0,3)):
        i=R.randrange(P); k=R.randrange(C[i]); v=R.randint(0,3); wr(f'p{i}/src/{T[k]}',f'{v}\n'); hist.append(f'p{i}{T[k]}={v}')
    if R.random()<.2: i=R.randrange(P); c=R.choice([f'rm -rf p{i}/dist',f'rm -f p{i}/dist/*.ax',f'rm -f p{i}/dist/b*',f'rm -rf p{i}/dist/n']); sh(c); hist.append(c)
    fl=R.choice(['','','','','--force','--no-cache']); last=R.choice(['c','c','c','b','a'])
    if R.random()<.45:
        p=subprocess.Popen(f'exec {VX} run {last} {"b" if last=="c" else ""} --all {fl}',shell=True,cwd=W,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); time.sleep(R.uniform(.05,.6)); p.send_signal(R.choice([9,9,2,15])); p.wait(); kills+=1; hist.append(f'KILL {last} {fl}'); time.sleep(.15); continue
    r=sh(f'{VX} run {last} {"b" if last=="c" else ""} --all {fl}'); hist.append(f'{last} {fl}')
    if r.returncode: print(n,'run failed',r.stdout[-300:],r.stderr[-300:]); bad+=1; continue
    for i in range(P):
        m=min(C[i],{'a':1,'b':2,'c':3}[last]); w,h=want(i,m),have(i)
        if m<C[i]: ext=tuple(f'.{T[k]}x' for k in range(m)); h={a:b for a,b in h.items() if a.endswith(ext)}
        if w!=h:
            bad+=1; bad<6 and print(n,f'WRONG p{i} {G[i]} chain {C[i]} after "{last} {fl}": extra',{a:h[a][:9] for a in h if a not in w},'missing',[a for a in w if a not in h],'differ',[(a,w[a][:5],h[a][:5]) for a in w if a in h and w[a]!=h[a]],'\n   ',hist[-9:],flush=True)
print('seed',seed,'steps',n,'kills',kills,'wrong',bad,B)
