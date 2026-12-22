import os as _o; VXR=_o.environ['VXREPO']
# Codegen into src/: random edits, branches, partial runs; every output compared to one computed here.
# python3 genwalk.py SEED STEPS   env VXREPO, COMMIT=1 (gen files committed), WATCH unused
import os,sys,random,subprocess,tempfile,json,glob
seed=int(sys.argv[1]); steps=int(sys.argv[2]); R=random.Random(seed); COMMIT=os.environ.get('COMMIT')=='1'; VX=os.environ.get('VXREPO',VXR)
B=tempfile.mkdtemp(prefix=f'gen-{seed}-',dir='/private/tmp'); W=B+'/ws'; os.makedirs(W); os.makedirs(B+'/home')
env={**os.environ,'HOME':B+'/home','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1','NO_COLOR':'1','CI':''}
for a in('AUTHOR','COMMITTER'): env[f'GIT_{a}_NAME']='a'; env[f'GIT_{a}_EMAIL']='a@a'
def w(p,s): p=W+'/'+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
def sh(c,ok=False):
    r=subprocess.run(c,shell=True,cwd=W,env=env,capture_output=True,text=True)
    if ok and r.returncode: print('SETUP',seed,c,(r.stdout+r.stderr)[-900:]); sys.exit(2)
    return r
N=4; deps={i:sorted(R.sample(range(i),min(i,R.randint(0,2)))) for i in range(N)}; clean={i:R.random()<.7 for i in range(N)}; mode={i:R.choice(['key','bytes']) for i in range(N)}
os.makedirs(W+'/node_modules/@vzn'); os.symlink(VX+'/packages/vx',W+'/node_modules/@vzn/vx')
w('package.json','{"name":"root","private":true,"workspaces":["packages/*"]}'); w('.vx/workspace.ts','export default {plugins:[]}')
w('.gitignore','dist\nnode_modules\n.vx/cache\n.vx/tmp\n'+('' if COMMIT else 'packages/*/src/gen\n'))
for i in range(N):
    gen='mkdir -p src/gen; for f in schema/*; do [ -e "$f" ] || continue; b=$(basename $f); { echo "gen $b"; cat $f; } >src/gen/$b.ts; done; echo index >src/gen/index.ts'
    build='mkdir -p dist; { find src -type f | LC_ALL=C sort | while read f; do echo "== $f"; cat "$f"; done; '+''.join(f'echo "dep {j}"; cat ../p{j}/dist/out; ' for j in deps[i])+'} >/tmp/gw$$; mv /tmp/gw$$ dist/out'
    bi={'files':['src/**','!src/gen/**']} if mode[i]=='key' else {'files':['src/**','src/gen/**'],'tasks': [f'packages/p{j}#build' for j in deps[i]]}
    ts={'gen':{'exec':{'command':gen},'inputs':{'files':['schema/**']},'outputs':{'files':['src/gen/**']},'cache':True},
        'build':{'dependsOn':['gen']+[f'packages/p{j}#build' for j in deps[i]],'exec':{'command':build},'inputs':bi,'outputs':{'files':['dist/**'],**({} if clean[i] else {'clean':False})},'cache':True}}
    w(f'packages/p{i}/vx.config.ts','export default '+json.dumps({'tasks':ts})); w(f'packages/p{i}/package.json',json.dumps({'name':f'p{i}'})); w(f'packages/p{i}/src/a.ts',f'a{i}\n'); w(f'packages/p{i}/schema/x','x\n'); w(f'packages/p{i}/schema/y','y\n')
V=f'bun {VX}/packages/vx/src/bin.ts '
sh('git init -qb main; git add -A; git commit -qm i'); sh(V+'lock',True); sh('git add -A; git commit -qm l',True)
def rd(p): return open(W+'/'+p).read()
def want(i):
    d=f'packages/p{i}/'; g={f'src/gen/{os.path.basename(f)}.ts':f'gen {os.path.basename(f)}\n'+open(f).read() for f in glob.glob(W+'/'+d+'schema/*')}; g['src/gen/index.ts']='index\n'
    if COMMIT:  # documented: no clean deletes a committed file, so one whose schema is gone stays as git holds it
        for f in sh(f'git ls-files {d}src/gen').stdout.split(): g.setdefault(f[len(d):],sh(f'git show :{f}').stdout)
    s={**{os.path.relpath(f,W+'/'+d):open(f).read() for f in glob.glob(W+'/'+d+'src/*.ts')},**g}
    return g,''.join(f'== {k}\n{s[k]}' for k in sorted(s,key=lambda x:x.encode()))+''.join(f'dep {j}\n'+want(j)[1] for j in deps[i])
log=[]; ok=0; br=1; cnt=0
for st in range(steps):
    for _ in range(R.randint(1,3)):
        i=R.randrange(N); d=f'packages/p{i}/'; cnt+=1
        op=R.choice(['src','src','schema','schema','newschema','delschema','delgen','edgen','rmdist','branch','switch','switch','stash','commit','cleanX','newsrc','revert','rmgendir'])
        if op=='src': w(d+'src/a.ts',R.choice(['one\n','two\n','three\n']))
        elif op=='newsrc': w(d+f'src/{R.choice("bcd")}.ts',R.choice(['n1\n','n2\n']))
        elif op=='schema': w(d+'schema/x',R.choice(['x\n','X2\n','X3\n']))
        elif op=='newschema': w(d+f'schema/{R.choice("zyq")}',R.choice(['s1\n','s2\n']))
        elif op=='delschema':
            fs=glob.glob(W+'/'+d+'schema/*')
            if len(fs)>1: os.remove(R.choice(fs))
        elif op=='delgen': 
            fs=glob.glob(W+'/'+d+'src/gen/*'); 
            if fs: os.remove(R.choice(fs))
        elif op=='edgen' and os.path.isdir(W+'/'+d+'src/gen'): w(d+'src/gen/x.ts','hand edit\n')
        elif op=='rmdist': sh(f'rm -f packages/p{i}/dist/out')
        elif op=='rmgendir': sh(f'rm -f packages/p{i}/src/gen/*')
        elif op=='commit': sh('git add -A; git commit -qm c')
        elif op=='branch': sh(f'git add -A; git commit -qm c; git checkout -qb b{br}'); br+=1
        elif op=='switch': sh('git add -A; git commit -qm c; git checkout -q '+R.choice(['main']+[f'b{k}' for k in range(1,br)]))
        elif op=='stash': sh('git stash -u -q'); log.append('(run between)') or sh(V+'run build --all') if R.random()<.5 else None; sh('git checkout -q .; git stash pop -q')
        elif op=='cleanX': sh('git clean -fdXq packages')
        elif op=='revert': sh('git checkout -q -- packages')
        log.append(f'{st}:{op} p{i}')
    t=R.choice([None,None]+list(range(N))); c=V+('run build --all' if t is None else f'run packages/p{t}#build'); r=sh(c); log.append(f'{st}:RUN {t} rc{r.returncode}')
    tg=set(range(N)) if t is None else set()
    if t is not None:
        q=[t]
        while q:
            k=q.pop(); tg.add(k); q+=deps[k]
    bad=[]
    if r.returncode: bad.append('rc '+(r.stdout+r.stderr)[-900:])
    else:
        for k in tg:
            g,o=want(k); have={os.path.relpath(f,W+f'/packages/p{k}'):open(f).read() for f in glob.glob(W+f'/packages/p{k}/src/gen/*')}
            if have!=g: bad.append(f'gen p{k}: have {sorted(have)} want {sorted(g)} differ {[x for x in g if have.get(x)!=g[x]]}')
            if not os.path.exists(W+f'/packages/p{k}/dist/out') or rd(f'packages/p{k}/dist/out')!=o: bad.append(f'dist p{k} wrong (mode {mode[k]} clean {clean[k]} deps {deps[k]})')
    if bad:
        print('WRONG',seed,'step',st,'commit',COMMIT,'\n  '+'\n  '.join(bad),'\n  LOG',' | '.join(log[-14:]),'\n ',W,flush=True); sys.exit(1)
    ok+=len(tg)
    r=sh(c)
    if st%3==0 and (r.returncode or ' success ' in ''.join(l for l in r.stdout.splitlines() if l.strip().startswith('└─'))): print('RERUN',seed,st,log[-6:],r.stdout[-500:],W); sys.exit(1)
print('ok',seed,ok)
