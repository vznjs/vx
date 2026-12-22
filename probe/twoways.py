# The tasks turbo() gives (--keep) against the ones vx init's written configs give (native): twoways.py <dir|url>...
import sys,os,subprocess as S,json,shutil,tempfile
V=os.environ['VXREPO']; env={**os.environ,'NO_COLOR':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1','TURBO_TELEMETRY_DISABLED':'1'}; env.pop('CI',None)
def sh(c,d,t=600):
    try: r=S.run(c,shell=True,cwd=d,env=env,capture_output=True,text=True,errors='replace',timeout=t); return r.returncode,r.stdout+r.stderr
    except S.TimeoutExpired: return 124,'timeout'
def parse(p):
    out={}; proj=None; last=None; seen={}; h=None
    for l in open(p):
        l=l.rstrip('\n')
        if l.startswith('\t'): out[proj+'#'+l[1:].split('\t')[0]]=last
        elif l.startswith('{'): last=seen[h]=json.loads(l)
        elif l.startswith('#') : h=l.split('\t')[0]; last=seen.get(h)
        else: proj=l.split('\t')[0]
    return out
def flat(o,p=''):
    if isinstance(o,dict):
        r={}
        for k,v in o.items(): r.update(flat(v,p+'.'+k))
        return r or {p:{}}
    if isinstance(o,list): return {p:sorted(map(json.dumps,o))}
    return {p:o}
for src in sys.argv[1:]:
    B=tempfile.mkdtemp(); name=src.rstrip('/').split('/')[-1]; locks=[]; print('=====',name,flush=True)
    if os.path.isdir(src): shutil.copytree(src,B+'/a',symlinks=True,ignore=shutil.ignore_patterns('node_modules','.vx','vx.config*')); sh('git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm x',B+'/a')
    else:
        rc,o=sh(f'git clone -q --depth 1 {src} a',B)
        if rc: print('  clone failed',o[-200:]); continue
    shutil.copytree(B+'/a',B+'/b',symlinks=True); logs=[]
    for d,mode in (('a','--keep'),('b','--native')):
        W=f'{B}/{d}'; rc,o=sh(f'bun {V}/packages/vx-migrate/src/bin.ts --from turbo {mode} --no-install --force',W); logs.append(o)
        os.makedirs(W+'/node_modules/@vzn',exist_ok=True)
        for l in os.listdir(V+'/packages'):
            if not os.path.lexists(W+'/node_modules/@vzn/'+l): os.symlink(V+'/packages/'+l,W+'/node_modules/@vzn/'+l)
        if rc: print('  migrate',mode,rc,o[-400:])
        rc,o=sh(f'bun {V}/packages/vx/src/bin.ts lock',W); 
        if rc: print('  lock',mode,rc,o[-900:])
        try: locks.append(parse(W+'/.vx/projects.lock'))
        except FileNotFoundError: locks.append(None)
    shutil.rmtree(B)
    if None in locks: continue
    a,b=locks; both=a.keys()&b.keys(); kinds={}; same=0
    for t in both:
        x,y=flat(a[t]),flat(b[t]); ds=[]
        for k in sorted(x.keys()|y.keys()):
            if x.get(k)!=y.get(k):
                if isinstance(x.get(k),list) and isinstance(y.get(k),list): d=f'{k}: keep only {[i for i in x[k] if i not in y[k]][:4]} native only {[i for i in y[k] if i not in x[k]][:4]}'
                else: d=f'{k}: keep {json.dumps(x.get(k))} native {json.dumps(y.get(k))}'
                ds.append(k); kinds.setdefault(k,[]).append((t,d))
        same+=not ds
    print(f'  tasks: keep {len(a)}, native {len(b)}, both {len(both)}, same {same}')
    for n,s in (('only in keep',a.keys()-b.keys()),('only in native',b.keys()-a.keys())):
        if s:
            g={}
            for t in s: g.setdefault(t.split('#')[1],[]).append(t)
            print('  '+n+':',{k:(len(v),v[0],json.dumps((a|b)[v[0]])[:160]) for k,v in list(g.items())[:12]})
    for k,v in kinds.items():
        print('  ',k,len(v))
        seen=set()
        for t,d in v:
            if d in seen: continue
            seen.add(d); print('      ',t,d[:420])
            if len(seen)>=4: break
    if kinds: print('   keep notes:',[l[:200] for l in logs[0].splitlines() if 'vx-migrate:' in l][:6])
