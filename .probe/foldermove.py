# foldermove.py <vx> [mode ...]: a source folder is renamed while a build's command runs (or, wait-*, while the build waits for a slow dependency). Then the run is repeated, the move undone and run again: each dist must be what a cold build of the sources of that moment gives.
# modes: swap, back (swapped and put back before the command ends), in, out, edit (control: files written in place)
import os,sys,subprocess as S,time,tempfile
vx=os.path.realpath(sys.argv[1]); modes=sys.argv[2:] or ['edit','swap','back','in','out','nested','wait-swap','wait-in','tool','mutable']
def one(m):
    wait=m.startswith('wait-'); k=m.split('-')[-1]; T=tempfile.mkdtemp(prefix='fm.'); w=T+'/w'; s=w+'/p/src'; E={x:v for x,v in os.environ.items() if x!='CI'}|{'HOME':T,'NO_COLOR':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1'}
    def put(p,t): os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(t); os.utime(p,(1.7e9,1.7e9))
    put(s+'/d0/x/a','one\n'); put(s+'/d1/x/a','two\n'); put(T+'/new/x/a','three\n'); os.makedirs(w+'/.vx'); os.makedirs(w+'/g/src'); open(w+'/g/src/a','w').write('g')
    open(w+'/.gitignore','w').write('dist\n.vx/cache\n.vx/tmp\n'); open(w+'/.vx/workspace.ts','w').write('export default { plugins: [] }')
    read='cat $(find src -type f | sort)'; st=", stability: { strategy: 'mutable' }" if k=='mutable' else ''
    c=f'sleep 1.2; {read} > dist/o' if wait or k!='back' else f'touch {T}/on; sleep 1; {read} > dist/o; sleep 1.2'
    if k=='back' : pass
    elif not wait: c=f'touch {T}/on; '+c
    open(w+'/p/vx.config.ts','w').write("export default { tasks: { build: { %s exec: { command: 'mkdir -p dist; %s' }, inputs: { files: ['src/**']%s }, outputs: { files: ['dist/**'] }, cache: true } } }"%("dependsOn: ['g#gen']," if wait else '',c,st))
    if wait: open(w+'/g/vx.config.ts','w').write("export default { tasks: { gen: { exec: { command: 'touch %s/on; sleep 1.5' } } } }"%T)
    sh=lambda c,**q: S.run(c,shell=True,cwd=w,env=E,capture_output=True,text=True,**q)
    sh(f'git init -q; git config user.email a@a; git config user.name a; {vx} lock; git add -A; git commit -qm 0'); time.sleep(2.2)
    mv=os.rename; t=T+'/t'
    def swap(a=s+'/d0',b=s+'/d1'): mv(a,t); mv(b,a); mv(t,b)
    do={'swap':swap,'mutable':swap,'tool':swap,'nested':lambda:swap(s+'/d0/x',s+'/d1/x'),'back':swap,'in':lambda:mv(T+'/new',s+'/n'),'out':lambda:mv(s+'/d1',T+'/away'),'edit':lambda:(open(s+'/d0/x/a','w').write('two\n'),open(s+'/d1/x/a','w').write('one\n'))}[k]
    un={'in':lambda:mv(s+'/n',T+'/new'),'out':lambda:mv(T+'/away',s+'/d1'),'edit':lambda:(open(s+'/d0/x/a','w').write('one\n'),open(s+'/d1/x/a','w').write('two\n')),'back':lambda:None}.get(k,do)
    P=S.Popen([vx,'run','p#build'],cwd=w,env=E,stdout=S.PIPE,stderr=S.STDOUT,text=True)
    while not os.path.exists(T+'/on'): time.sleep(.01)
    time.sleep(.3); do()
    if k=='back': time.sleep(1.1); swap()
    o=P.communicate()[0]; r=[]
    def check(n):
        x=sh(f'{vx} run p#build').stdout; want=S.run('cat $(find src -type f | sort)',shell=True,cwd=w+'/p',capture_output=True,text=True).stdout; got=open(w+'/p/dist/o').read(); r.append(f"{n} {'ok' if got==want else 'WRONG'} ({'hit' if '1✓' in x or '1↓' in x or '2✓' in x else 'ran'}: {got.split()} want {want.split()})")
    check('next run'); un(); check('undone'); print(f"{os.path.basename(vx)} {m}: {'WRONG' if any('WRONG' in x for x in r) else 'ok'} | {'; '.join(r)} | {'said' if 'changed after' in o or 'moved' in o or 'appeared' in o else 'silent'} {T}",flush=True)
ch=[]
for m in modes:
    if m=='tool': continue
    p=os.fork()
    if not p:
        try: one(m)
        finally: os._exit(0)
for m in modes:
    if m!='tool': os.wait()
