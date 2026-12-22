#!/usr/bin/env python3
"""srcwalk.py <vx.ts> <dir> <seed> <steps>: random adds, edits (same size too), deletes, renames, git commits and
checkouts; after each, `vx run build --all`, and the output must hold what the sources hold now."""
import os,sys,random,subprocess,tempfile
VX,BASE,SEED,STEPS=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4]);R=random.Random(SEED)
env={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','NO_COLOR':'1'}
for k in('AUTHOR','COMMITTER'):env['GIT_%s_NAME'%k]='a';env['GIT_%s_EMAIL'%k]='a@a'
for k in('BUN_OPTIONS','NODE_ENV','CI','GITHUB_ACTIONS'):env.pop(k,None)
W=tempfile.mkdtemp(prefix='sw',dir=BASE);env['HOME']=tempfile.mkdtemp(prefix='swh')
def w(p,s):
    p=os.path.join(W,p);os.makedirs(os.path.dirname(p),exist_ok=True);open(p,'w').write(s)
g=lambda *a:subprocess.run(['git','-c','safe.directory=*',*a],cwd=W,env=env,capture_output=True,text=True)
env['GIT_CONFIG_COUNT']='1';env['GIT_CONFIG_KEY_0']='safe.directory';env['GIT_CONFIG_VALUE_0']='*'
w('.vx/workspace.ts','export default { plugins: [] }');w('package.json','{"name":"r","private":true}');w('.gitignore','dist\n.vx/cache\n')
CMD="mkdir -p dist; find src -type f ! -name '._*' ! -name '.fuse*' | LC_ALL=C sort | while read -r f; do echo \"$f\"; cat \"$f\"; echo; done > dist/o"
for i in range(3):
    w(f'p{i}/src/a.ts',f'{i}0');w(f'p{i}/src/lib/b.ts',f'{i}1');w(f'p{i}/package.json','{"name":"p%d"}'%i)
    import json
    w(f'p{i}/vx.config.mjs','export default '+json.dumps({'tasks':{'build':{'exec':{'command':CMD},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True}}}))
def vx(*a):
    r=subprocess.run(['bun',VX,*a],cwd=W,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=120);return r.returncode,r.stdout+r.stderr
def files(i):
    o=[]
    for d,ds,fs in os.walk(f'{W}/p{i}/src'):
        for f in fs:
            if not f.startswith('._'):o.append(os.path.relpath(os.path.join(d,f),f'{W}/p{i}'))
    return sorted(o)
def want(i):return ''.join(f'{f}\n{open(f"{W}/p{i}/{f}").read()}\n' for f in files(i))
g('init','-q');l=vx('lock')
if l[0]:sys.exit(l[1])
g('add','-A');g('commit','-qm','i');bad=0;revs=[g('rev-parse','HEAD').stdout.strip()];hits=0
for s in range(STEPS):
    ops=[]
    for _ in range(R.choice([1,1,2,3])):
        i=R.randrange(3);fs=files(i);op=R.choice(['add','add','edit','edit','del','ren','commit','checkout','none','newdir','out'])
        if op=='add':w(f'p{i}/src/{R.choice(["","lib/","n/"])}{R.choice("cdefg")}.ts',str(R.randrange(100,999)))
        elif op=='newdir':w(f'p{i}/src/z{R.randrange(3)}/y{R.randrange(3)}/k.ts',str(R.randrange(100,999)))
        elif op=='edit' and fs:w(f'p{i}/{R.choice(fs)}',str(R.randrange(100,999)))
        elif op=='del' and len(fs)>1:os.unlink(f'{W}/p{i}/{R.choice(fs)}')
        elif op=='ren' and fs:
            f=R.choice(fs);os.rename(f'{W}/p{i}/{f}',f'{W}/p{i}/{os.path.dirname(f)}/r{R.randrange(9)}.ts')
        elif op=='commit':g('add','-A');g('commit','-qm','c');revs.append(g('rev-parse','HEAD').stdout.strip())
        elif op=='checkout':g('checkout','-qf',R.choice(revs))
        elif op=='out':w(f'p{i}/dist/extra{R.randrange(3)}','x')
        ops.append(f'{op}{i}')
    rc,o=vx('run','build','--all');hits+=o.count('✓')+o.count('up-to-date')
    for i in range(3):
        try:h=open(f'{W}/p{i}/dist/o').read()
        except OSError as e:h=repr(e)
        ex=[x for x in os.listdir(f'{W}/p{i}/dist') if x!='o' and not x.startswith('._')] if os.path.isdir(f'{W}/p{i}/dist') else []
        if rc or h!=want(i) or ex:bad+=1;print('step',s,ops,'rc',rc,'p%d'%i,'STALE' if h!=want(i) else '', 'extra',ex,(o[-500:] if rc else ''))
    if bad>5:break
print('seed',SEED,'steps',s+1,'bad',bad)
