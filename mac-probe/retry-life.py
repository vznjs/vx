#!/usr/bin/env python3
# retry-life.py <seed> <steps> [BOX=1]: base writes dist/, more adds to it (additive); each may fail first with a random mess, then pass.
# After every green run: dist equals a clean build's; after a wipe and a second run it equals it again.
import os,sys,random,subprocess as sp,shutil,tempfile,json,time,re
seed=int(sys.argv[1]);N=int(sys.argv[2]);R=random.Random(seed);BOX=os.environ.get('BOX')
W=tempfile.mkdtemp(prefix='rtl');H=tempfile.mkdtemp(prefix='rtlh');P=W+'/a'
E={**os.environ,'HOME':H,'NO_COLOR':'1','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'}
def sh(c): return sp.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
sh('git init -q .;git config user.email a@b;git config user.name a;mkdir -p .vx node_modules/@vzn a/src;ln -s /home/user/vx/packages/vx node_modules/@vzn/vx;ln -s /home/user/vx/packages/vx-sandbox node_modules/@vzn/vx-sandbox;printf "node_modules\\ndist\\ntries\\n">.gitignore;echo \'{"name":"a"}\'>a/package.json')
open(W+'/.vx/workspace.ts','w').write("import {sandbox} from '@vzn/vx-sandbox'\nexport default {run:{rules:{exclusiveOutputs:false}},plugins:[sandbox()]}" if BOX else 'export default {run:{rules:{exclusiveOutputs:false}}}')
# src/<task> holds the build's script; src/<task>.mess what a failed attempt does (not an input: read outside the key on purpose)
box=lambda: {'sandbox':{'allow':{'read':['.'],'write':['dist/','tries/']}}} if BOX else {}
cmd=lambda t:f'if [ -f tries/{t} ]; then m=$(cat tries/{t}); rm tries/{t}; eval "$m"; exit 1; fi; sh src/{t}.sh'
T={'base':{'exec':{'command':cmd('base'),'retries':1,**box()},'cache':True,'inputs':{'files':['src/base.sh']},'outputs':{'files':['dist/**']}},
 'more':{'dependsOn':['base'],'exec':{'command':cmd('more'),'retries':1,**box()},'cache':True,'inputs':{'files':['src/more.sh'],'tasks':['base']},'outputs':{'files':['dist/**/*.d','dist/types/**'],'clean':False}},
 'own':{'exec':{'command':cmd('own').replace('dist','lib'),'retries':1,**({'sandbox':{'allow':{'read':['.'],'write':['lib/','tries/']}}} if BOX else {})},'cache':True,'inputs':{'files':['src/own.sh']},'outputs':{'files':['lib/**','!lib/keep/**']}},
 'all':{'dependsOn':['more','own']}}
open(P+'/vx.config.mjs','w').write('export default {tasks:%s}'%json.dumps(T))
os.makedirs(P+'/tries')
F={'base':['dist/a','dist/b','dist/s/c'],'more':['dist/a.d','dist/s/c.d','dist/types/t','dist/types/u/v'],'own':['lib/a','lib/s/b','lib/committed']}
def script(t,v):
    ls=['set -e']+(['rm -rf dist/types; find dist -name "*.d" -exec rm -rf {} + 2>/dev/null || true'] if t=='more' else []); k=[f for f in F[t] if R.random()<.75] or [F[t][0]]
    for f in k:
        q=R.choice(['file','file','file','link','exec'])
        ls.append(f'mkdir -p {os.path.dirname(f)}'); ls.append(f'rm -rf {f}')
        if q=='link': ls.append(f'echo {v}{t} > {f}.t{"" if t!="more" else ".d"}; ln -s {os.path.basename(f)}.t{"" if t!="more" else ".d"} {f}') if not(t=='more' and 'types' not in f) else ls.append(f'echo {v}{t} > {f}')
        else: ls.append(f'echo {v}{t} > {f}')
        if q=='exec': ls.append(f'chmod +x {f}')
    return '\n'.join(ls)+'\n'
def mess(t):
    d='lib' if t=='own' else 'dist'; o=F[t]
    M=[f'mkdir -p {d}/junk; echo j > {d}/junk/z',f'mkdir -p {o[1]}; echo j > {o[1]}/in',f'mkdir -p {os.path.dirname(o[1])}; ln -sfn nowhere {o[1]}',f'mkdir -p {d}; echo bad > {o[0]}; chmod 600 {o[0]}',f'mkdir -p {d}/empty/deep','true',f'mkdir -p {d}; ln -sfn ../src {d}/l']
    if t=='more': M=['mkdir -p dist/types/junk; echo j > dist/types/junk/z','echo j > dist/z.d','mkdir -p dist/q/w; echo j > dist/q/w/e.d','true','mkdir -p dist/types; ln -sfn nowhere dist/types/l','mkdir -p dist/types/empty']
    if t=='own': M+=['mkdir -p lib/keep; echo k > lib/keep/k']
    return '; '.join(R.sample(M,R.choice([1,2])))
def tree():
    o={}
    for d in('dist','lib'):
        for b,ds,fs in os.walk(f'{P}/{d}'):
            for x in fs+[y for y in ds if os.path.islink(b+'/'+y)]:
                p=b+'/'+x;r=os.path.relpath(p,P)
                if r.startswith('lib/keep'): continue
                o[r]=('L',os.readlink(p)) if os.path.islink(p) else ('F',open(p).read().strip(),os.stat(p).st_mode&0o111!=0)
    return o
S={t:[script(t,v) for v in (1,2,3)] for t in F}
cur={t:0 for t in F}
def put():
    for t in cur: open(f'{P}/src/{t}.sh','w').write(S[t][cur[t]])
put(); l=sh('vx lock')
if l.returncode: print('LOCK',(l.stdout+l.stderr)[:600]); sys.exit()
open(P+'/.x','w').close()
def want():
    c=tempfile.mkdtemp(prefix='rtlc'); shutil.copytree(P+'/src',c+'/src')
    global P0; 
    for t in('base','more','own'): sp.run(['sh',f'src/{t}.sh'],cwd=c,check=True)
    o=P; globals()['P']=c; r=tree(); globals()['P']=o; shutil.rmtree(c); return r
bad=0;retr=0;T0=time.time();n=0
for n in range(N):
    if time.time()-T0>45: break
    for t in cur:
        if R.random()<.5: cur[t]=R.randrange(3)
    put()
    ms={}
    for t in cur:
        f=f'{P}/tries/{t}'
        if os.path.exists(f): os.remove(f)
        if R.random()<.6: ms[t]=mess(t); open(f,'w').write(ms[t])
    if R.random()<.25: shutil.rmtree(P+'/dist',ignore_errors=True)
    fl=R.choice(['','','','--force','--no-cache'])
    r=sh('vx run a#all '+fl); o=r.stdout+r.stderr; w=want(); g=tree(); retr+=o.count('retrying')
    def cmpr(tag,g):
        global bad
        if g!=w:
            bad+=1; print('BAD',seed,n,tag,fl,'missing',[(k,w[k]) for k in w if k not in g][:3],'extra',[(k,g[k]) for k in g if k not in w][:3],'diff',[(k,w[k],g[k]) for k in w if k in g and w[k]!=g[k]][:3],'mess',ms,[x for x in o.split('\n') if 'vx]' in x or 'retrying' in x][:3],W)
    if r.returncode: bad+=1; print('RC',seed,n,ms,[x for x in o.split('\n') if 'vx]' in x or 'cannot' in x or 'fix' in x][:4],W); 
    else:
        cmpr('run',g)
        for t in cur:
            f=f'{P}/tries/{t}'
            if os.path.exists(f): os.remove(f)
        if R.random()<.5: shutil.rmtree(P+'/dist',ignore_errors=True);shutil.rmtree(P+'/lib',ignore_errors=True)
        r=sh('vx run a#all'); o=r.stdout+r.stderr; cmpr('again',tree())
    if bad>2: break
print('seed',seed,'steps',n+1,'retries',retr,'bad',bad)
shutil.rmtree(H)
if not bad: shutil.rmtree(W)
