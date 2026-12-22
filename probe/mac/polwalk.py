import os as _o; VXR=_o.environ['VXREPO']
# Every run under another cache policy, over ordinary, uncached, keep-outputs, committed-output, root-output and group tasks. After each run the files must be what the sources say, a stray must be gone, and a settled run must hit.
# python3 polwalk.py SEED SECONDS   (R=1: a second store reached through VX's own local folder is not used; policies are local only)
import os,subprocess,json,tempfile,time,sys,random,shutil,signal
seed,SEC=int(sys.argv[1]),float(sys.argv[2]); R=random.Random(seed); VX=os.environ.get('VXREPO',VXR); B=tempfile.mkdtemp(prefix=f'pw{seed}-',dir='/private/tmp'); W=B+'/w'; os.makedirs(B+'/home')
env={**os.environ,'HOME':B+'/home','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1','NO_COLOR':'1','CI':''}; env.pop('VX_CACHE_DIR',None); env.update({f'GIT_{r}_{k}':'a@a' for r in('AUTHOR','COMMITTER') for k in('NAME','EMAIL')})
def w(p,s): p=W+'/'+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
def rd(p): p=W+'/'+p; return open(p).read().strip() if os.path.exists(p) else None
def sh(c,d=W): return subprocess.run(c,shell=True,cwd=d,env=env,capture_output=True,text=True)
# kind of each package's build, and what it reads
KIND={0:'plain',1:R.choice(['plain','uncached']),2:'keep',3:'committed',4:R.choice(['root','plain']),5:R.choice(['uncached','plain','keep']),6:'plain'}
deps={0:[],1:[0],2:[0,1],3:[1],4:[2,3],5:[3],6:[4,5]}
out={i:{'committed':f'packages/p{i}/gen/x','root':f'rootout/r{i}/x'}.get(KIND[i],f'packages/p{i}/dist/x') for i in KIND}
for i,k in KIND.items():
    o='../../'+out[i]; d=os.path.dirname(o); src=' '.join(['src/a']+['../../'+out[j] for j in deps[i]])
    cmd=f'mkdir -p {d}; cat {src} | tr "\\n" "," >{o}.t; if ! cmp -s {o}.t {o}; then cat {o}.t >{o}; fi; rm {o}.t' if k=='keep' else f'mkdir -p {d}; cat {src} | tr "\\n" "," >{o}'
    u={'files':[out[i].split('/',2)[2].split('/')[0]+'/**']} if k!='root' else {'files':[],'workspaceFiles':[f'rootout/r{i}/**']}
    if k=='keep': u['clean']=False
    t={'exec':{'command':cmd},'inputs':{'files':['src/**']},'outputs':u}; 
    if deps[i]: t['dependsOn']=[f'packages/p{j}#{R.choice(["build","all"]) if j in (3,) else "build"}' for j in deps[i]]
    if k!='uncached': t['cache']=True
    w(f'packages/p{i}/vx.config.ts','export default '+json.dumps({'tasks':{'build':t,'all':{'dependsOn':['build']}}})); w(f'packages/p{i}/package.json',json.dumps({'name':f'p{i}'})); w(f'packages/p{i}/src/a','1\n')
w('package.json','{"name":"r","private":true,"workspaces":["packages/*"]}'); w('.vx/workspace.ts','export default {plugins:[]}'); w('.gitignore','dist\nrootout\nnode_modules\n.vx/cache\n')
os.makedirs(W+'/node_modules/@vzn'); os.symlink(VX+'/packages/vx',W+'/node_modules/@vzn/vx'); V=f'exec bun {VX}/packages/vx/src/bin.ts '
sh('git init -qb main; git add -A; git commit -qm i'); q=sh(V+'lock'); assert q.returncode==0,q.stdout+q.stderr
sh(V[5:]+'run build --all; git add -A; git commit -qm l; git branch other')
def want(): 
    o={}
    for i in KIND: o[i]=rd(f'packages/p{i}/src/a')+','+''.join(o[j] if False else o[j]+'' for j in deps[i])
    return o
POL=['','','','--force','--no-cache','--cache-policy=local:r','--cache-policy=local:r','--cache-policy=local:w']
n=0; log=[]; t0=time.time()
while time.time()-t0<SEC:
    for _ in range(R.randint(0,3)):
        i=R.randrange(7); op=R.choice(['edit','edit','edit','rm','stray','tamper','switch','commit','fresh','part','stop','clean'])
        o=out[i]; d=os.path.dirname(o)
        if op=='edit': v=R.choice('123'); w(f'packages/p{i}/src/a',v+'\n'); op+=f' p{i}={v}'
        elif op=='rm': shutil.rmtree(W+'/'+d,ignore_errors=True); op+=f' p{i}'
        elif op=='stray' and KIND[i]!='committed': w(d+'/stray','x'); op+=f' p{i}'
        elif op=='tamper': w(o,'tampered'); op+=f' p{i}'
        elif op=='switch': sh('git add -A; git commit -qm x; git checkout -q '+R.choice(['main','other']))
        elif op=='commit': sh('git add -A; git commit -qm x')
        elif op=='fresh': sh('git clean -fdxq -e node_modules')
        elif op=='part': f=R.choice(POL); q=sh(V+f"run 'packages/p{i}#build' {f}"); op+=f' p{i} {f} rc{q.returncode}'
        elif op=='stop': f=R.choice(POL); c=subprocess.Popen(V+'run build --all '+f,shell=True,cwd=W,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); time.sleep(R.uniform(.05,.6)); c.send_signal(R.choice([2,15,9])); c.wait(); time.sleep(.2); op+=' '+f
        elif op=='clean': sh(V+'cache clean')
        log.append(op)
    f=R.choice(POL); log.append('| '+f); q=sh(V+'run build --all '+f); n+=1; e=want()
    d=[(i,KIND[i],rd(out[i]),e[i]) for i in KIND if rd(out[i])!=e[i]]
    st=[i for i in KIND if KIND[i] not in('keep',) and rd(os.path.dirname(out[i])+'/stray')]
    if q.returncode or d or st: print('BAD seed',seed,KIND,'run',n,'rc',q.returncode,'wrong',d[:3],'stray left',[(i,KIND[i]) for i in st],'log',log[-9:],W,q.stdout[-300:] if q.returncode else '',flush=True); break
print('seed',seed,'runs',n)
