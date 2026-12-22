#!/usr/bin/env python3
# link-matrix.py <seed> <n>: random links inside a package, random grants spelled through them; every granted read and write must work and land
import signal,os,sys,random,subprocess as sp,shutil,tempfile,json
seed=int(sys.argv[1]);N=int(sys.argv[2]);R=random.Random(seed)
H=tempfile.mkdtemp(prefix='lkmh');E={**os.environ,'HOME':H,'NO_COLOR':'1','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'}
W=tempfile.mkdtemp(prefix='lkm');P=W+'/a'
def sh(c): return sp.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
sh('git init -q .;mkdir -p .vx node_modules/@vzn a;ln -s /home/user/vx/packages/vx node_modules/@vzn/vx;ln -s /home/user/vx/packages/vx-sandbox node_modules/@vzn/vx-sandbox;echo node_modules>.gitignore')
open(W+'/.vx/workspace.ts','w').write("import {sandbox} from '@vzn/vx-sandbox'\nexport default {plugins:[sandbox()]}")
open(P+'/package.json','w').write('{"name":"a"}')
seen={};bad=0;ran=0;lockno=0
import time; T0=time.time()
for n in range(N):
    if time.time()-T0>45: break
    for x in os.listdir(P):
        if x not in('package.json',):
            q=P+'/'+x; shutil.rmtree(q) if os.path.isdir(q) and not os.path.islink(q) else os.remove(q)
    for d in ('real/one','real/two','src/deep'):
        os.makedirs(P+'/'+d)
        open(f'{P}/{d}/f','w').write(d)
    open(P+'/real/top','w').write('top')
    links=[]
    for name,tg in R.sample([('dist','real'),('cur','real/one'),('real/latest','one'),('src/gen','../real/two'),('src/file','../real/top'),('via','dist'),('lf','src/deep/f'),('real/two/back','../one'),('src/deep/up','../../real')],R.choice([1,1,2,3])):
        os.symlink(tg,P+'/'+name); links.append(f'{name}->{tg}')
    # every readable path through links up to depth 4
    paths=[]
    def walk(rel,depth):
        for x in sorted(os.listdir(P+'/'+rel) if rel else ['real','src','dist','cur','via','lf']):
            r=(rel+'/' if rel else '')+x
            if not os.path.exists(P+'/'+r): continue
            isd=os.path.isdir(P+'/'+r); paths.append((r,isd))
            if isd and depth<4: walk(r,depth+1)
    walk('',1)
    def spell(p):
        r,isd=p; return (r+R.choice(['/','/**'])) if isd else r
    rd=R.sample(paths,R.choice([0,1,2])); wr=R.sample(paths,R.choice([0,1,1,2]))
    reads=[spell(p) for p in rd]+(['.'] if R.random()<.5 else ['package.json']); writes=[spell(p) for p in wr]
    cmds=[];wants=[]
    for i,(r,isd) in enumerate(rd):
        t=r+'/f' if isd and os.path.exists(f'{P}/{r}/f') else r
        if not os.path.isdir(P+'/'+t): cmds.append(f'cat {t} >/dev/null || echo RFAIL {t}')
        else: cmds.append(f'ls {t} >/dev/null || echo RFAIL {t}')
    for i,(r,isd) in enumerate(wr):
        t=r+f'/new{i}' if isd else r
        cmds.append(f'echo w{i} >> {t} || echo WFAIL {t}'); wants.append((t,f'w{i}'))
    c='; '.join(cmds) or 'true'
    open(P+'/vx.config.mjs','w').write('export default {tasks:{t:{exec:{command:%s,sandbox:{allow:{read:%s,write:%s}}}}}}'%(json.dumps(c),json.dumps(reads),json.dumps(writes)))
    l=sh('vx lock')
    if l.returncode: lockno+=1; k='LOCK '+[x for x in (l.stdout+l.stderr).split('\n') if x.strip()][1][:140]; seen.setdefault(k[:60],k); continue
    r=sh('vx run a#t --output-logs full'); o='\n'.join(x for x in (r.stdout+r.stderr).split('\n') if not x.startswith('a $ ')); ran+=1
    lost=[t for t,m in wants if not (os.path.exists(P+'/'+t) and m in open(P+'/'+t).read())]
    if r.returncode or 'FAIL ' in o or lost:
        lines=[x.strip() for x in o.split('\n') if any(w in x for w in('bwrap','vx]','FAIL ','internal','fix:'))]
        import re
        key=re.sub(r'/tmp/\S+|"[^"]*"|\S*/\S*','P',(lines or ['?'])[0])[:70]+(' LOST' if lost and not r.returncode else '')
        bad+=1
        if key not in seen: seen[key]=1; print('BAD',seed,n,key,'| links',links,'read',reads,'write',writes,'rc',r.returncode,'lost',lost,'|',[x.replace(P,'A')[:230] for x in lines][:3])
print('seed',seed,'ran',ran,'refused at lock',lockno,'bad',bad,[v for v in seen.values() if v!=1][:4])
shutil.rmtree(W);shutil.rmtree(H)
