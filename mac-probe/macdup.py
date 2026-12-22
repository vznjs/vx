#!/usr/bin/env python3
"""macdup.py [vx checkout]: 24 tasks each hide one refused read or write, then work for a second. All the same file, or a file each; 1, 4 or 24 at once. How many are named?"""
import os,json,subprocess,tempfile,re,sys,shutil,time
SRC=(sys.argv+['/home/user/vx'])[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='md',dir='/var/tmp'); E['HOME']=w+'-h'; os.makedirs(w+'-h')
sh=lambda x: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=170)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/; for i in $(seq 0 23); do echo 1 >p/hid$i; done')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
K={'read same':lambda i:'cat hid0 >/dev/null 2>&1; sleep 1; true','read own':lambda i:f'cat hid{i} >/dev/null 2>&1; sleep 1; true','write same':lambda i:'(echo 1 >s) 2>/dev/null; sleep 1; true','write own':lambda i:f'(echo 1 >s{i}) 2>/dev/null; sleep 1; true','read own, no work after':lambda i:f'cat hid{i} >/dev/null 2>&1; true','read own, 50 ms after':lambda i:f'cat hid{i} >/dev/null 2>&1; sleep .05; true','read own, 300 ms after':lambda i:f'cat hid{i} >/dev/null 2>&1; sleep .3; true'}
T={}
for n,(k,f) in enumerate(K.items()):
  for i in range(24): T[f'k{n}-{i}']={'exec':{'command':f(i)+f' # {i}','sandbox':{'allow':{'read':['package.json']}}},'inputs':{'files':['package.json']},'outputs':{'files':[]},'cache':True}
  T[f'g{n}']={'dependsOn':[f'k{n}-{i}' for i in range(24)]}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print(r.stdout[-900:],r.stderr[-900:]); raise SystemExit
for conc in (1,4,24):
  for n,k in enumerate(K):
    a=[]
    for _ in range(2 if conc>1 else 1): a.append((re.search(r'tasks +([^\n]*)',sh(f'vx run p#g{n} --force --concurrency {conc} 2>&1').stdout) or [0,'?'])[1])
    print(f'{conc} at once, {k}:',' / '.join(a),flush=True)
o=sh('vx run p#g4 2>&1').stdout; print('next plain run:',re.search(r'tasks +([^\n]*)',o)[1],'|',re.search(r'cache +([^\n]*)',o)[1])
shutil.rmtree(w,ignore_errors=True)
