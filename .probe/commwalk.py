# commwalk.py <seed> <secs> [VXB=<vx>]: tasks whose outputs are committed (gen), or lie in a folder another task fills (post adds to build's dist), with retries and timeouts; an attempt told to fail first damages what it finds. Runs end normally, by kill -9 of vx, Ctrl-C, SIGTERM, a timeout or a failure; edits, commits, checkouts between.
# After a normal run: every file must be what the sources say; a second run must do nothing; an unchanged committed output must leave git status clean
import os,sys,random,subprocess,time,tempfile,json,signal
seed,secs=int(sys.argv[1]),float(sys.argv[2]); R=random.Random(seed); B=tempfile.mkdtemp(prefix='cm.',dir=os.environ.get('BASE','/home/user/p')); W=B+'/w'; FL=B+'/fl'; VX=os.environ.get('VXB','/home/user/p/cbin/vx')
os.makedirs(FL); os.makedirs(B+'/h'); os.makedirs(B+'/t'); os.makedirs(W+'/.vx')
env=dict(os.environ,HOME=B+'/h',TMPDIR=B+'/t',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',VX_HANDED_OFF='1'); env.pop('CI',None)
G='/usr/bin/git -c user.name=a -c user.email=a@a '
def sh(c,t=60): p=subprocess.run(c,shell=True,cwd=W,env=env,capture_output=True,text=True,timeout=t); return p.returncode,p.stdout+p.stderr
def wr(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
def rd(p):
    try: return open(W+'/'+p).read()
    except FileNotFoundError: return None
N=R.randint(2,4); P=[f'p{i}' for i in range(N)]; dep={p:R.sample(P[:i],min(i,R.randint(0,2))) for i,p in enumerate(P)}; F={}
wr('.gitignore','dist\n.vx/cache\n'); wr('.vx/workspace.ts','export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }\n')
for p in P:
    f=F[p]=dict(gc=R.random()<.8,bc=R.random()<.85,pc=R.random()<.85,post=R.random()<.75,r={t:R.choice([0,0,1,2]) for t in('gen','build','post')},wide=R.random()<.5,to={t:R.random()<.3 for t in('gen','build','post')},over=R.random()<.4,cl=R.random()<.15,pick=R.random()<.4)
    def T(n,deps,cmd,inp,out,cache,dmg):
        c=f"echo {p}#{n} >> {FL}/log; if [ -e {FL}/{p}.{n} ]; then k=$(cat {FL}/{p}.{n}); if [ $k -le 1 ]; then rm {FL}/{p}.{n}; else echo $((k-1)) > {FL}/{p}.{n}; fi; {dmg}; "+("sleep 9; " if f['to'][n] else '')+f"exit 3; fi; {cmd}"
        return f"{n}: {{ dependsOn: {json.dumps(deps)}, exec: {{ command: `{c.replace('$','$')}`, retries: {f['r'][n]}, timeout: '1500ms' }}, inputs: {{ files: {json.dumps(inp)}{TK(n)} }}, outputs: {{ files: {json.dumps(out)} }}, cache: {'true' if cache else 'false'} }}"
    TK=lambda n: ', tasks: '+json.dumps([f"{d}#{'post' if F[d]['post'] and f['wide'] else 'build'}" for d in dep[p]]) if n=='build' and f['pick'] else ''
    s=f"sleep 0.0{R.randint(1,9)}"
    ups=' '.join(f'../{d}/dist/main' for d in dep[p]); upp=' '.join(f'../{d}/dist/post' for d in dep[p] if F[d]['post'])
    t=[T('gen',[],f"mkdir -p src/gen; for w in m1 m2; do (echo g-$w; cat spec) > src/gen/$w.ts; {s}; done; cat spec > src/gen/index.ts",['spec'],['src/gen/**'],f['gc'],"echo bad > src/gen/index.ts; "+R.choice(['rm -f src/gen/m*','echo junk > src/gen/junk.ts','rm -rf src/gen',':']))]
    t.append(T('build',['gen']+[f"{d}#{'post' if F[d]['post'] and f['wide'] else 'build'}" for d in dep[p]],f"mkdir -p dist; {s}; cat $(ls src/*.ts src/gen/*.ts | LC_ALL=C sort) {ups}{' '+upp if f['wide'] else ''} > dist/main; for w in $(cat spec); do echo $w > dist/$w.js; {s}; done",['src/**','spec'] if f['pick'] else ['src/*.ts','spec'],['dist/**','!dist/post','!dist/p-*'] if not f['over'] else ['dist/**'],f['bc'],R.choice(['mkdir -p dist; echo bad > dist/main','mkdir -p dist; echo z > dist/zz',':'])))
    if f['post']: t.append(T('post',['build'],f"{s}; (echo post; cat dist/main) > dist/post; for w in $(cat src/b.ts); do echo $w > dist/p-$w; done",['src/b.ts'],['dist/post','dist/p-*'],f['pc'],R.choice(['echo bad > dist/main','rm -rf dist','echo z > dist/p-zz','rm -f dist/w*',':'])))
    wr(p+'/vx.config.ts','export default { tasks: { '+', '.join(t)+' } }\n'); wr(p+'/spec','w0 w1\n'); wr(p+'/src/a.ts','a0\n'); wr(p+'/src/b.ts','b0\n')
def exp():
    o={}
    for p in P:
        sp=rd(p+'/spec').split(); src={'src/a.ts':rd(p+'/src/a.ts'),'src/b.ts':rd(p+'/src/b.ts'),**{f'src/gen/{w}.ts':f'g-{w}\n'+rd(p+'/spec') for w in('m1','m2')},'src/gen/index.ts':rd(p+'/spec')}
        m=''.join(src[k] for k in sorted([k for k in src if '/gen/' not in k]+[k for k in src if '/gen/' in k])); m+=''.join(o[f'{d}/dist/main'] for d in dep[p])
        if F[p]['wide']: m+=''.join(o[f'{d}/dist/post'] for d in dep[p] if F[d]['post'])
        o.update({f'{p}/{k}':v for k,v in src.items() if '/gen/' in k}); o[f'{p}/dist/main']=m; o.update({f'{p}/dist/{w}.js':w+'\n' for w in sp})
        if F[p]['post']: o[f'{p}/dist/post']='post\n'+m; o.update({f'{p}/dist/p-{w}':w+'\n' for w in rd(p+'/src/b.ts').split()})
    return o
def got():
    o={}
    for p in P:
        for r in('src/gen','dist'):
            for d,_,fs in os.walk(f'{W}/{p}/{r}'):
                for x in fs: q=os.path.relpath(d+'/'+x,W); o[q]=rd(q)
    return o
def ran():
    try: s=open(FL+'/log').read().split()
    except FileNotFoundError: s=[]
    open(FL+'/log','w').close(); return s
def clear(): [os.remove(FL+'/'+x) for x in os.listdir(FL) if x!='log']
r,o=sh(f'{G}init -q -b main; {VX} lock'); assert r==0,o
r,o=sh(f'{VX} run build post --all'); assert r==0,o
sh(f'{G}add -A; {G}commit -qm x')
T0=time.time(); n=bad=again=dirty=red=0; hist=[]; words=lambda: ' '.join(sorted(R.sample([f'w{i}' for i in range(5)],R.randint(1,3))))+'\n'
cached={f'{p}#{t}' for p in P for t,k in(('gen','gc'),('build','bc'),('post','pc')) if F[p][k]}
def tainted():  # below an uncached task nothing is promised about a second run
    un=set()
    for p in P:
        g=not F[p]['gc']; b=g or not F[p]['bc'] or any(f'{d}#x' in un for d in dep[p])
        if g: un.add(p+'#gen')
        if b: un|={p+'#build',p+'#x'}
        if b or not F[p]['pc']: un.add(p+'#post'); 
        if not F[p]['pc']: un.add(p+'#x')
    return un
UN=tainted()
while time.time()-T0<secs:
    n+=1; ev=[]
    for _ in range(R.randint(0,2)):
        p=R.choice(P); k=R.random()
        if k<.4: wr(p+'/spec',words()); ev.append('spec '+p)
        elif k<.7: wr(p+'/src/a.ts',f'a{R.randrange(4)}\n'); ev.append('a '+p)
        elif k<.85: wr(p+'/src/b.ts',words().replace('w','b')); ev.append('b '+p)
        elif k<.93 and not ev: sh(f'{G}add -A; {G}commit -qm s'); ev.append('commit')
        else: sh(f'{G}checkout -q -- .; {G}clean -fdq'); ev.append('checkout')
    for p in P:
        for t in('gen','build','post'):
            if R.random()<.2: k=R.choice([1,1,2,3]); open(f'{FL}/{p}.{t}','w').write(str(k)); ev.append(f'fail{k} {p}#{t}')
    if R.random()<.75:
        c=subprocess.Popen([VX,'run','build','post','--all']+R.choice([[],[],['--force'],['--no-cache'],['--fail-fast']]),cwd=W,env=env,stdout=-1,stderr=subprocess.STDOUT,text=True)
        k=R.choice([None,9,9,2,15] if 'NOKILL' not in os.environ else [None,2,15]); ev.append(f'end {k} {c.args[5:]}')
        if k is not None:
            time.sleep(R.choice([R.uniform(.1,1.2),R.uniform(.1,.5)]))
            if c.poll() is None: c.send_signal(k)
        c.communicate(timeout=60)
    clear(); hist.append(ev)
    if R.random()<.3: subprocess.run(['rm','-rf',f'{W}/{R.choice(P)}/dist']); ev.append('rm dist')
    r,o=sh(f'{VX} run build post --all'); a=ran(); e,g=exp(),got()
    if r: red+=1; print('step',n,'RED',hist[-2:],o[-900:],flush=True); continue
    if e!=g: bad+=1; print('step',n,'WRONG',{k:(g.get(k),e.get(k)) for k in set(e)|set(g) if e.get(k)!=g.get(k)},hist[-3:],'ran',a,B,flush=True); sh('rm -rf p*/dist .vx/cache; '+VX+' run build post --all --force')
    o1=o; r,o=sh(f'{VX} run build post --all'); a=[x for x in ran() if x not in UN]
    if a and 'NOAGAIN' not in os.environ:
        w=sh(f'{VX} why {a[0]}')[1]; print([l for l in o1.split(chr(10)) if '[vx]' in l],w[:1500])
        r,o=sh(f'{VX} run build post --all'); a2=[x for x in ran() if x not in UN]; again+=1
        print('step',n,'RAN AGAIN',a,'and a third time',a2,hist[-2:],flush=True)
    if got()!=exp(): print('step',n,'WRONG AFTER SECOND',flush=True); bad+=1
    s=sh(f'{G}status --porcelain')[1].split('\n'); ch={l[3:].split('/')[0] for l in s if l.endswith('/spec')}
    d=[l for l in s if '/src/gen' in l and l[3:].split('/')[0] not in ch]
    if d: dirty+=1; print('step',n,'DIRTY',d,flush=True); sh(f'{G}add -A; {G}commit -qm s')
print('seed',seed,'steps',n,'wrong',bad,'again',again,'dirty',dirty,'red',red)
if not(bad or again or dirty or red): subprocess.run(['rm','-rf',B])
