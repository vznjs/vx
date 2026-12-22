#!/usr/bin/env python3
# who-did-it.py <seed> <rounds>: 24 sandboxed tasks at once, some touch what they may not, each in its own way; every refusal must be on the right task and none missing
import os,sys,random,subprocess as sp,shutil,tempfile,json,time,re
seed=int(sys.argv[1]);N=int(sys.argv[2]);R=random.Random(seed)
W=tempfile.mkdtemp(prefix='who');H=tempfile.mkdtemp(prefix='whoh')
E={**os.environ,'HOME':H,'NO_COLOR':'1','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'}
def sh(c): return sp.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
sh('git init -q .;mkdir -p .vx node_modules/@vzn a/src a/hid a/ro;ln -s /home/user/vx/packages/vx node_modules/@vzn/vx;ln -s /home/user/vx/packages/vx-sandbox node_modules/@vzn/vx-sandbox;echo node_modules>.gitignore;echo \'{"name":"a"}\'>a/package.json;echo s>a/src/s')
open(W+'/.vx/workspace.ts','w').write("import {sandbox} from '@vzn/vx-sandbox'\nexport default {plugins:[sandbox()]}")
for i in range(24): open(f'{W}/a/hid/h{i}','w').write('h'); open(f'{W}/a/ro/r{i}','w').write('r')
bad=0;T0=time.time();tot=0
for n in range(N):
    if time.time()-T0>48: break
    T={};K={}
    for i in range(24):
        k=R.choice(['ok','ok','read','write','net','quiet','bgread','deep']); K[i]=k
        z=f'sleep 0.{R.randrange(4)};'
        c={'ok':'cat src/s','read':f'cat hid/h{i}','write':f'echo x > ro/r{i}','net':f'python3 -c "import urllib.request as u; u.urlopen(\'http://h{i}.example.com\',timeout=5)" ','quiet':f'cat hid/h{i} 2>/dev/null; true','bgread':f'(cat hid/h{i} 2>/dev/null &) ; sleep 0.2; true','deep':f'sh -c "sh -c \'cat hid/h{i} 2>/dev/null\'; true"'}[k]
        T[f't{i}']={'exec':{'command':z+c,'sandbox':{'allow':{'read':['src/','ro/'],'write':['w/']}}}}
    T['all']={'dependsOn':[f't{i}' for i in range(24)]}
    open(W+'/a/vx.config.mjs','w').write('export default {tasks:%s}'%json.dumps(T))
    l=sh('vx lock'); 
    if l.returncode: print((l.stdout+l.stderr)[:400]); break
    r=sh('vx run a#all --concurrency 12 --output-logs full'); o=r.stdout+r.stderr
    fr={}
    for m in re.finditer(r'┌─ a#t(\d+) >.*?└─ a#t\1 [^\n]*',o,re.S): fr[int(m[1])]=m[0]
    for i,k in K.items():
        tot+=1; f=fr.get(i,''); body='\n'.join(x for x in f.split('\n') if not x.startswith('a $'))
        own={'read':f'h{i}\\b','quiet':f'h{i}\\b','bgread':f'h{i}\\b','deep':f'h{i}\\b','write':f'r{i}\\b','net':f'h{i}\\.example'}.get(k)
        others=[m for m in re.findall(r'\b([hr]\d+)\b',body) if m[1:]!=str(i)]
        failed='failed' in f.split('\n')[-1]
        if (k=='ok')==failed or (own and not re.search(own,body)) or others or not f:
            bad+=1
            if bad<4: print('BAD',seed,n,i,k,'failed',failed,'others',others[:3],'|',body[:500].replace('\n',' / '))
print('seed',seed,'tasks',tot,'bad',bad); shutil.rmtree(W);shutil.rmtree(H)
