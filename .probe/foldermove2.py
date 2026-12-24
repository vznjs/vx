# foldermove2.py <vx>: foldermove.py's "back" case (two folders change places while the build reads, and back before it ends; silent, the next run must be right) and "swap", where the folders lie: root (inputs.workspaceFiles), link (behind a link in src), dep (a cached dependency's dist), depu (an uncached dependency's dist), dep2 (dist two packages down, read by a bundler)
import os,sys,subprocess as S,time,tempfile
vx=os.path.realpath(sys.argv[1]); modes=sys.argv[2:] or [a+b for a in ('root','link','dep','depu','dep2','depsrc') for b in ('-back','-swap')]
def one(m):
    k,how=m.split('-'); T=tempfile.mkdtemp(prefix='fn.'); w=T+'/w'; E={x:v for x,v in os.environ.items() if x!='CI'}|{'HOME':T,'NO_COLOR':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1'}
    def put(p,t): os.makedirs(os.path.dirname(w+'/'+p),exist_ok=True); open(w+'/'+p,'w').write(t)
    put('.gitignore','dist\n.vx/cache\n.vx/tmp\n'); put('.vx/workspace.ts','export default { plugins: [] }'); put('p/src/x','x\n')
    d={'root':'shared','link':'shared','dep':'g/dist','depu':'g/dist','dep2':'h/dist','depsrc':'g/src'}[k]; rd={'link':'src/l'}.get(k,'../'+d); base='g/src' if k in('dep','depu','depsrc') else 'h/src' if k=='dep2' else 'shared'
    put(base+'/d0/a','one\n'); put(base+'/d1/a','two\n')
    cp="mkdir -p dist; cp -r src/d0 src/d1 dist/"; gen=lambda c,dep='': "export default { tasks: { build: { %s exec: { command: '%s' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: %s } } }"%(dep,cp if c is not None else 'mkdir -p dist; echo g > dist/g','false' if c is False else 'true')
    dep=''; inp="files: ['src/**']"
    if k=='root': inp+=", workspaceFiles: ['shared/**']"
    if k=='link': os.symlink('../../shared',w+'/p/src/l')
    if k in('dep','depu','depsrc'): put('g/vx.config.ts',gen(k!='depu')); dep="dependsOn: ['g#build'],"
    if k=='dep2': put('h/vx.config.ts',gen(True)); put('g/src/x','g'); put('g/vx.config.ts',gen(None,"dependsOn: ['h#build'],")); dep="dependsOn: ['g#build'],"
    put('p/vx.config.ts',"export default { tasks: { build: { %s exec: { command: 'mkdir -p dist; touch %s/on; sleep 1; cat %s/d0/a %s/d1/a > dist/o; sleep 1.2' }, inputs: { %s }, outputs: { files: ['dist/**'] }, cache: true } } }"%(dep,T,rd,rd,inp))
    sh=lambda c: S.run(c,shell=True,cwd=w,env=E,capture_output=True,text=True)
    l=sh(f'git init -q; git config user.email a@a; git config user.name a; {vx} lock; git add -A; git commit -qm 0')
    if k.startswith('dep'): sh(f'{vx} run g#build')
    time.sleep(2.2); D=w+'/'+d; t=T+'/t'
    def swap(): os.rename(D+'/d0',t); os.rename(D+'/d1',D+'/d0'); os.rename(t,D+'/d1')
    P=S.Popen([vx,'run','p#build'],cwd=w,env=E,stdout=S.PIPE,stderr=S.STDOUT,text=True)
    e=time.time()+20
    while not os.path.exists(T+'/on') and time.time()<e: time.sleep(.01)
    time.sleep(.3); swap()
    if how=='back': time.sleep(1.1); swap()
    o=P.communicate()[0]; r=[]
    def check(n):
        x=sh(f'{vx} run p#build').stdout; want=open(D+'/d0/a').read()+open(D+'/d1/a').read(); got=open(w+'/p/dist/o').read(); r.append(f"{n} {'ok' if got==want else 'WRONG'} (got {got.split()} want {want.split()})")
    check('next run')
    if how=='swap' and (k=='depsrc' or not k.startswith('dep')): swap(); check('undone')
    print(f"{os.path.basename(vx)} {m}: {'WRONG' if any('WRONG' in x for x in r) else 'ok'} | {'; '.join(r)} | {'said' if 'changed' in o or 'moved' in o else 'silent'} {T}",flush=True)
for m in modes:
    if not os.fork():
        try: one(m)
        finally: os._exit(0)
for m in modes: os.wait()
