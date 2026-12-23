# crashwalk.py <seed> <secs> [SBX=1] [WATCH=1: watch sessions killed too] [FEAT=1: inputs.tasks picks, mutable inputs, committed out/]: random workspaces whose tasks share folders (gen -> build -> types in one dist, bundles, shared root files), file names that depend on the input;
# each step: edits, then a run that is killed / Ctrl-C'd / has tasks failing from outside, sometimes a filter, sometimes reverts; then a normal run. All outputs vs a clean copy built cold
import json,os,sys,random,subprocess,time,tempfile,signal,shutil
seed,secs=int(sys.argv[1]),float(sys.argv[2]); R=random.Random(seed); SBX='SBX' in os.environ; FEAT='FEAT' in os.environ; LN='LN' in os.environ; RO='RO' in os.environ; EX='EX' in os.environ   # LN=1: outputs hold links: to the newest file, to a folder, into another output folder, sometimes a file where a link was;
#  # EX=1: outputs and inputs at the workspace root, a keyed variable, retries (not with SBX)
VXC=os.environ['VXC'].split() if 'VXC' in os.environ else [os.environ.get('VXBUN','/root/.bun/bin/bun'),'/home/user/vx/packages/vx/src/bin.ts']   # VXC=/path/vx, with VXDIR its folder: a compiled vx
B=tempfile.mkdtemp(prefix='cw.',dir=os.environ.get('BASE','/home/user/p')); W=B+'/w'; FL=B+'/fl'; os.makedirs(B+'/h'); os.makedirs(FL)
def E(h): return dict(os.environ,HOME=h,GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',PATH=os.environ.get('VXDIR','/home/user/bin')+':/root/.bun/bin:'+os.environ['PATH'])
env=E(os.environ.get('SHH') or B+'/h'); hist=[]   # SHH=<home> SEED2=<n>: several walks of one seed are checkouts of one repository on one store, each with its own steps
for k in('GIT_AUTHOR_DATE','GIT_COMMITTER_DATE'): env[k]='2026-01-01T00:00:00Z'
def sh(c,w=None,e=None,t=90): return subprocess.run(c,shell=True,cwd=w or W,env=e or env,capture_output=True,text=True,errors='replace',timeout=t)
N=R.randint(3,5); P=[f'p{i}' for i in range(N)]; deps={p:R.sample(P[:i],R.randint(0,min(2,i))) for i,p in enumerate(P)}; OUTS=['gen','dist','out']
def wr(p,t): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(t)
WSO={p for p in P if EX and R.random()<.6}
def tasks(p):
    lk=LN and R.random()<.8; kind=R.randrange(4)
    LK=['ln -sfn $(ls dist/*.js | head -1 | xargs basename) dist/latest','mkdir -p dist/v-$(head -c2 src/a) && cp src/b dist/v-$(head -c2 src/a)/f && ln -sfn v-$(head -c2 src/a) dist/current','if grep -q w1 src/a; then rm -rf dist/sw && ln -s main0 dist/sw; else rm -rf dist/sw && mkdir dist/sw && cp src/a dist/sw/f; fi; cp src/b dist/main0','ln -sfn ../src/b dist/srclink; ln -sfn ../../node_modules_none dist/dangling'][kind]
    T={}; c=lambda x: 'true' if x else 'false'; sl=lambda: f'sleep 0.{R.randint(0,2)}{R.randint(1,9)}'; fail=lambda t: f"test ! -e {'../../fl' if 'SHH' in os.environ else FL}/{p}.{t}"
    def T_(n,dep,cmd,inp,out,cache,ws=None):
        tk=''
        if FEAT:
            own=[d for d in dep if d in('gen','build','types')]; pick=[d for d in own if R.random()<.5]
            if n=='pack' and pick: pick=own
            if pick: tk=', tasks: '+str([d for d in dep if d not in pick]); inp=inp+[{'gen':'gen/**','build':'dist/**','types':'dist/types/**'}[d] for d in pick]+(['!dist/types/**'] if 'build' in pick and 'types' not in pick else [])
            if n=='types' and pick: inp=[i for i in inp if i!='dist/types/**']
            if R.random()<.3: tk+=", stability: { strategy: 'mutable' }"
        o=f"files: {out}"+(f", workspaceFiles: {ws}" if ws else '')
        sb=''
        if SBX: sb=", sandbox: { allow: { read: ['.', %s'%s'], write: [%s] } }"%(''.join(f"'../{d}/dist/', " for d in deps[p]),FL+'/',', '.join(f"'{x}/'" for x in sorted({o.split('/')[0] for o in out if o[0]!='!'})))
        if RO: cmd='{ '+cmd+'; } && { find '+' '.join(sorted({o.split('/')[0] for o in out if o[0]!='!'}))+' -type f -exec chmod a-w {} +; '+('find out -depth -type d -exec chmod a-w {} +; ' if n=='pack' else '')+'}'   # RO=1: a task leaves its files read-only, and pack its folders too; run as an ordinary user
        T[n]=f"{n}: {{ dependsOn: {dep}, exec: {{ command: `{cmd}`{sb} }}, inputs: {{ files: {inp}{tk} }}, outputs: {{ {o} }}, cache: {c(cache)} }}"
    has=R.random()<.6; wsout=p in WSO; rootin=EX and R.random()<.6; keyv=EX and R.random()<.5; retr=EX and R.random()<.3
    if has: T_('gen',[],f"mkdir -p gen; for w in $(cat src/names); do echo g-$w > gen/$w; {sl()}; done; {fail('gen')}",['src/names'],['gen/**'],R.random()<.7)
    ups=' '.join(f'../{d}/dist/main' for d in deps[p])
    T_('build',(['gen'] if has else [])+[f'{d}#build' for d in deps[p]],f"mkdir -p dist; for w in $(cat src/a); do echo $w > dist/$w.js; done; {sl()}; {fail('build')} && cat src/a src/b {'gen/*' if has else ''} {ups} > dist/main"+(''.join(f' && cat ../shared/{d}.json >> dist/main' for d in deps[p] if d in WSO))+(' && cat ../base.cfg >> dist/main' if rootin else '')+(' && echo v=$KEYV >> dist/main' if keyv else '')+(f' && mkdir -p ../shared && (echo {p}; cat dist/main) > ../shared/{p}.json' if wsout else ''),['src/**'],['dist/**','!dist/types/**'],R.random()<.85,[f'shared/{p}.json'] if wsout else None)
    if lk: T['build']=T['build'].replace(f"command: `mkdir -p dist; for w in $(cat src/a); do echo $w > dist/$w.js; done;",f"command: `mkdir -p dist; for w in $(cat src/a); do echo $w > dist/$w.js; done; {LK};")
    if rootin: T['build']=T['build'].replace("inputs: { files:","inputs: { workspaceFiles: ['base.cfg'], files:")
    if LF: T['build']=T['build'].replace('> dist/main',f'> dist/main && python3 /home/user/p/clos.py {p} >> dist/main',1)
    if keyv: T['build']=T['build'].replace("inputs: {","inputs: { env: ['KEYV'],",1)
    if retr: T['build']=T['build'].replace("exec: {","exec: { retries: 1,",1)
    if R.random()<.7: T_('types',['build'],f"mkdir -p dist/types; for w in $(cat src/b); do (echo t-$w; cat dist/main) > dist/types/$w.d; done; {sl()}; {fail('types')}",['src/b'],['dist/types/**'],R.random()<.85)
    if R.random()<.6: T_('pack',['build']+(['types'] if 'types' in T else []),f"mkdir -p out; {sl()}; (cd dist && find -L . -type f 2>/dev/null | LC_ALL=C sort | xargs cat) > out/pack; {fail('pack')}",['src/b'],['out/**'],R.random()<.85)
    return T
word=lambda: 'w%d'%R.randrange(6)
os.makedirs(W+'/.vx'); wr('.gitignore','dist\ngen\nout\nshared\nnode_modules\n.vx/cache\n'); wr('.vx/workspace.ts','export default { plugins: [] }\n')
if SBX:
    os.makedirs(W+'/node_modules/@vzn'); wr('.vx/workspace.ts',"import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n")
    for x in('vx','vx-sandbox'): os.symlink('/home/user/vx/packages/'+x,W+'/node_modules/@vzn/'+x)
ALL={}
LF=os.environ.get('LF')   # LF=npm|bun: a lockfile plugin over a hand-made lockfile (no installs); versions and edges change between runs, each build prints its own closure (clos.py)
XS=[f'x{i}' for i in range(6)]; XV={x:1 for x in XS}; XE={(a,b) for a in XS for b in XS if a<b and R.random()<.25}; XD={p:R.sample(XS,R.randint(0,3)) for p in P}
def lockfile():
    D=lambda l:{x:'*' for x in l}; e=lambda x:D(sorted(b for a,b in XE if a==x))
    if LF=='npm': wr('package-lock.json',json.dumps({'name':'r','lockfileVersion':3,'requires':True,'packages':{'':{'name':'r','workspaces':P},**{p:{'name':p,'version':'1.0.0','dependencies':D(XD[p])} for p in P},**{'node_modules/'+p:{'resolved':p,'link':True} for p in P},**{'node_modules/'+x:{'version':f'1.0.{XV[x]}','resolved':f'https://r.test/{x}-1.0.{XV[x]}.tgz','integrity':'sha512-%s%d'%(x,XV[x]),'dependencies':e(x)} for x in XS}}},indent=2)+'\n')
    else: wr('bun.lock',json.dumps({'lockfileVersion':1,'workspaces':{'':{'name':'r'},**{p:{'name':p,'version':'1.0.0','dependencies':D(XD[p])} for p in P}},'packages':{**{p:[f'{p}@workspace:{p}'] for p in P},**{x:[f'{x}@1.0.{XV[x]}','',{'dependencies':e(x)},'sha512-%s%d'%(x,XV[x])] for x in XS}}},indent=2)+'\n')
if LF:
    wr('.vx/workspace.ts',"import { %s } from '@vzn/vx-lockfile'\nexport default { plugins: [%s()] }\n"%(LF,LF)); wr('package.json',json.dumps({'name':'r','private':True,'workspaces':P})); lockfile()
    for p in P: wr(p+'/package.json',json.dumps({'name':p,'version':'1.0.0','dependencies':{x:'*' for x in XD[p]}}))
if EX: wr('base.cfg','base0\n'); env['KEYV']='0'
def links(w):
    if SBX or LF:
        os.makedirs(w+'/node_modules/@vzn')
        for x in('vx','vx-sandbox','vx-lockfile'): os.symlink('/home/user/vx/packages/'+x,w+'/node_modules/@vzn/'+x)
for p in P:
    for f in('names','a','b'): wr(f'{p}/src/{f}',word()+'\n')
    ALL[p]=tasks(p); wr(f'{p}/vx.config.ts','export default { tasks: {\n'+',\n'.join(ALL[p].values()).replace("False","false")+'\n} }\n')
if FEAT and R.random()<.5: wr('.gitignore','dist\ngen\nshared\n'+''.join(f'/{p}/out\n' for p in P if R.random()<.5)+'node_modules\n.vx/cache\n'); hist.append('some out committed')
if LF: links(W)
r=sh('git init -q -b main; '+('git remote add origin https://example.test/o/r%d; '%seed if 'SHH' in os.environ else '')+'vx lock'); 
if r.returncode: print('lock',r.stdout+r.stderr,B); sys.exit(1)
G='git -c user.name=a -c user.email=a@a '; sh(f'git add -A; {G}commit -qm x')
names=sorted({t for p in P for t in ALL[p]}); RUN='run '+' '.join(names)+' --all'
def outs(w):
    o={}
    for p in P+(['.'] if EX else []):
        for x in OUTS if p!='.' else ['shared']:
            for d,_,fs in os.walk(f'{w}/{p}/{x}'):
                for f in fs+[x for x in _ if os.path.islink(d+'/'+x)]:
                    q=d+'/'+f; o[os.path.relpath(q,w)]='link '+os.readlink(q) if os.path.islink(q) else open(q).read()
    return o
def cold():
    c=B+'/c'; sh(f'chmod -R u+w {c}; rm -rf {c}'); sh(f'mkdir {c}; tar cf - --exclude=dist --exclude=gen --exclude=out --exclude=shared --exclude=node_modules --exclude=.git --exclude=./.vx/cache . | tar xf - -C {c}'); links(c); h=tempfile.mkdtemp(dir=B); r=sh('git init -q; git add -A; vx '+RUN,c,dict(E(h),KEYV=env.get('KEYV',''))); return r,outs(c)
def edit():
    if LF and R.random()<.35:
        global XE
        if R.random()<.7: x=R.choice(XS); XV[x]=R.randint(1,3); hist.append(f'{x}={XV[x]}')
        else: a,b=sorted(R.sample(XS,2)); XE=XE^{(a,b)}; hist.append(f'edge {a}-{b}')
        lockfile(); return
    if EX and R.random()<.25:
        q=R.randrange(3)
        if q==0: wr('base.cfg',word()+'\n'); hist.append('base')
        elif q==1: env['KEYV']=str(R.randrange(3)); hist.append('KEYV='+env['KEYV'])
        else: shutil.rmtree(W+'/shared',ignore_errors=True); hist.append('rm shared')
        return
    k=R.randrange(10)
    if k<6: 
        p=R.choice(P); f=R.choice(['names','a','b']); wr(f'{p}/src/{f}',' '.join(sorted({word() for _ in range(R.randint(1,3))}))+'\n'); hist.append(f'edit {p}/{f}')
    elif k<7: sh(f'git add -A; {G}commit -qm c'); hist.append('commit')
    elif k<8: sh(f'{G}checkout -q HEAD~{R.randint(1,2)} -- '+' '.join(f'{p}/src' for p in P)); hist.append('old src')
    elif k<9: p=R.choice(P); x=R.choice(OUTS); sh(f'chmod -R u+w {p}/{x}; rm -rf {p}/{x}'); hist.append(f'rm {p}/{x}')
    else: sh('git checkout -q -- .'); hist.append('undo')
def relock():   # sometimes a vx lock that is killed first
    if R.random()<.3:
        q=subprocess.Popen([*VXC,'lock'],cwd=W,env=env,stdout=-3,stderr=-3); time.sleep(R.uniform(.02,.4)); q.kill(); q.wait(); hist.append('lock killed')
    r=sh('vx lock')
    if r.returncode: print('LOCK',B,r.stdout+r.stderr,hist[-6:]); sys.exit(1)
MIX='MIX' in os.environ
def mix():
    if 'ID' in os.environ and R.random()<.6:   # ID=1: the repository's store changes between commands: remote added, changed or removed, .git gone and made again, another home, no home, a cache folder of its own; vx moves entries then
        q=R.choice(['remote','remote','noremote','home','nohome','xdg','own','regit'])
        if q=='remote': sh('git remote remove origin; git remote add origin https://example.test/o/r%d'%R.randrange(2))
        elif q=='noremote': sh('git remote remove origin')
        elif q=='home': env['HOME']=B+R.choice(['/h','/h2']); os.makedirs(env['HOME'],exist_ok=True); env.pop('VX_CACHE_DIR',None); env.pop('XDG_CACHE_HOME',None)
        elif q=='nohome': env['HOME']='/dev/null/none'
        elif q=='xdg': env['XDG_CACHE_HOME']=B+'/xdg'
        elif q=='own': env['VX_CACHE_DIR']=B+'/own'
        elif q=='regit' and not LF: sh(f'rm -rf .git; git init -q -b main'+R.choice(['',f'; git add -A; {G}commit -qm again; {G}commit -q --allow-empty -m two; {G}commit -q --allow-empty -m three']))
        hist.append(q)
    if not MIX: return
    for k,v in (('VX_CACHE_STORE_EMBEDDINGS',['false','20B','32KiB','1MiB']),('VX_CACHE_STORE_DECOMPRESS',['true','false'])):
        env.pop(k,None)
        if R.random()<.7: env[k]=R.choice(v); hist.append(k[9:]+'='+env[k])
    if R.random()<.15: r=sh('vx cache clean --max-size '+R.choice(['200B','2KB','10KB'])); hist.append(f'prune {r.returncode}')
def watched():
    mix(); f=open(B+'/watch.log','w')
    p=subprocess.Popen([*VXC,'watch',*names,'--all'],cwd=W,env=env,stdout=f,stderr=f,start_new_session=True,preexec_fn=lambda:signal.signal(signal.SIGINT,signal.SIG_DFL))
    time.sleep(R.uniform(.3,1.5)); hist.append('watch')
    for _ in range(R.randint(1,4)):
        if R.random()<.3: q=R.choice(P); t=R.choice(list(ALL[q])); open(f'{FL}/{q}.{t}','w'); hist.append(f'fails {q}.{t}')
        edit(); time.sleep(R.choice([.05,.3,.6,1.2,2]))
        if R.random()<.5:
            for x in os.listdir(FL): os.remove(FL+'/'+x)
    how=R.choice(['int','kill','killg','killg'])
    if p.poll() is not None: print('watch ended by itself',p.returncode,B,open(B+'/watch.log').read()[-900:]); sys.exit(1)
    if how=='int': p.send_signal(signal.SIGINT)
    elif how=='kill': p.kill()
    else: os.killpg(p.pid,signal.SIGKILL)
    p.wait(60); hist.append(f'watch {how} -> {p.returncode}')
    for x in os.listdir(FL): os.remove(FL+'/'+x)
def broken():
    if 'ID' in os.environ and not MIX and 'WATCH' not in os.environ: mix()
    if 'WATCH' in os.environ and R.random()<.7: return watched()
    mix()
    for p in P:
        for t in ALL[p]:
            if R.random()<.08: open(f'{FL}/{p}.{t}','w'); hist.append(f'fails {p}.{t}')
    if LF: relock()
    c=RUN if R.random()<.7 else f'run {R.choice(names)} --filter {R.choice(P)}'
    c+=R.choice(['','','',' --force',' --fail-fast',' --no-cache',' --retries 1',' --concurrency 1'])
    extra=[]
    if 'PAR' in os.environ:   # PAR=1: other vx commands in the same checkout at the same moment, some killed while others wait for them
        for _ in range(R.randint(1,3)):
            x=R.choice([RUN,RUN,f'run {R.choice(names)} --filter {R.choice(P)}',RUN+' --force','lock','lock --check','cache clean','cache clean --max-size 2KB','last','show','watch '+names[0]+' --all'])
            extra.append((x,subprocess.Popen([*VXC]+x.split(),cwd=W,env=env,stdout=subprocess.DEVNULL,stderr=open(B+f'/x{len(extra)}','w'),start_new_session=True,preexec_fn=lambda:signal.signal(signal.SIGINT,signal.SIG_DFL)))); time.sleep(R.choice([0,0,.1,.3]))
    p=subprocess.Popen([*VXC]+c.split(),cwd=W,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True,preexec_fn=lambda:signal.signal(signal.SIGINT,signal.SIG_DFL))
    how=R.choice(['end','int','kill','killg','edit']); t=R.uniform(.2,1.4)
    if 'MID' in os.environ:   # MID=1: while tasks run, edits, edits put back, branch switches; then the kill
        for _ in range(R.randint(1,3)):
            try: p.wait(R.uniform(.05,.4)); break
            except subprocess.TimeoutExpired: pass
            q=R.randrange(4)
            if q==0: edit()
            elif q==1:
                f=f'{W}/{R.choice(P)}/src/'+R.choice(['names','a','b']); old=open(f).read() if os.path.exists(f) else None; open(f,'w').write(word()+'\n'); time.sleep(R.uniform(.02,.3))
                if old is None: os.remove(f)
                else: open(f,'w').write(old)
                hist.append('there and back '+f[len(W)+1:])
            elif q==2: sh('git stash -q'); time.sleep(R.uniform(.02,.3)); sh('git stash pop -q'); hist.append('stash and pop')
            else: sh(f'{G}checkout -q HEAD~1 -- '+' '.join(f'{p_}/src' for p_ in P)); hist.append('old src mid-run')
        t=R.uniform(.02,.4)
    try: p.wait(t)
    except subprocess.TimeoutExpired:
        if how=='int': p.send_signal(signal.SIGINT)
        elif how=='kill': p.kill()
        elif how=='killg': os.killpg(p.pid,signal.SIGKILL)
        elif how=='edit' and not LF: edit()
    for x,q in extra:
        h=R.choice(['end','end','kill','killg','int'])
        if x.startswith('watch') and h=='end': h='int'
        if h!='end' and R.random()<.5: time.sleep(R.uniform(0,.3))
        if q.poll() is None:
            if h=='kill': q.kill()
            elif h=='killg': os.killpg(q.pid,signal.SIGKILL)
            elif h=='int': q.send_signal(signal.SIGINT)
        hist.append(f'+{x} [{h}]')
    for i,(x,q) in enumerate(extra):
        try: q.wait(60)
        except subprocess.TimeoutExpired: print('STUCK',seed,B,x,q.pid,hist[-8:],open(B+f'/x{i}').read()[-600:]); sys.exit(1)
        if q.returncode not in (0,1,-9,-2,130): print('ODD EXIT',seed,B,x,q.returncode,open(B+f'/x{i}').read()[-900:])
        e=open(B+f'/x{i}').read()
        if 'internal error' in e.lower() or '    at ' in e or 'SQLITE' in e: print('CRASH TEXT',seed,B,x,e[-900:])
    p.wait(60); hist.append(f'{c} [{how} {t:.2f}] -> {p.returncode}')
    for f in os.listdir(FL): os.remove(FL+'/'+f)
if 'SEED2' in os.environ: R=random.Random(int(os.environ['SEED2']))
t0=time.time(); st=0
while time.time()-t0<secs:
    st+=1
    for _ in range(R.randint(1,3)): edit()
    for _ in range(R.randint(1,3)):
        broken()
        if R.random()<.4: edit()
    if LF: relock()
    mix(); r=sh('vx '+RUN); hist.append(f'RUN -> {r.returncode}'); a=outs(W); rc,b=cold()
    if r.returncode or rc.returncode or a!=b:
        print(f'seed {seed} step {st} rc {r.returncode}/{rc.returncode} dir {B}\n diff',[(k,a.get(k,'-')[:60],b.get(k,'-')[:60]) for k in sorted(set(a)|set(b)) if a.get(k)!=b.get(k)][:6],'\n hist',hist[-14:],'\n deps',deps,'\n out',(r.stdout+r.stderr)[-900:] if r.returncode else '',(rc.stdout+rc.stderr)[-500:] if rc.returncode else ''); break
print(f'seed {seed} steps {st}')
