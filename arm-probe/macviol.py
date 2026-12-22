#!/usr/bin/env python3
"""macviol.py [root of the vx checkout]: every task does one forbidden thing and hides its failure. On macOS vx learns of it only from the system log, so: how many are named, by how many tasks at once, under load, after a flood of other refusals, for very short tasks."""
import os,json,subprocess,tempfile,shutil,re,sys,time,multiprocessing as mp
SRC=(sys.argv+['/home/user/vx'])[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='mv',dir='/var/tmp'); E['HOME']=w+'-h'; os.makedirs(w+'-h')
sh=lambda x,t=170: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p q; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/; echo hello >q/f; echo hi >root.txt; echo 1 >p/f; echo 1 >p/hid')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
K={'inside':'cat hid >/dev/null 2>&1; true','inside child':'sh -c "sh -c \'cat hid\'" >/dev/null 2>&1; true','inside then work':'cat hid >/dev/null 2>&1; sleep 1; true','inside at end':'sleep 1; cat hid >/dev/null 2>&1','flood inside':'i=0; while [ $i -lt 400 ]; do cat hid$i hid >/dev/null 2>&1; i=$((i+1)); done; (echo x >stray) 2>/dev/null; true','read':'cat ../root.txt >/dev/null 2>&1; true','write':'(echo x >stray) 2>/dev/null; true','list':'ls ../q >/dev/null 2>&1; true','net':'curl -s -m 2 http://192.0.2.1/ >/dev/null 2>&1; true','ok':'cat f >/dev/null'}
N=24; T={f'{k.replace(" ","-")}-{i}':{'exec':{'command':c+f' # {i}','sandbox':{'allow':{'read':['f']}}}} for k,c in K.items() for i in range(N)}
for k in K: T['g-'+k.replace(' ','-')]={'dependsOn':[f'{k.replace(" ","-")}-{i}' for i in range(N)]}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print(r.stdout[-900:],r.stderr[-900:]); raise SystemExit
def spin():
  while 1: pass
for load in (0,8):
  P=[mp.Process(target=spin,daemon=True) for _ in range(load)]; [p.start() for p in P]
  for conc in (1,4,24):
    for k in K:
      if 'flood' in k and conc==1: continue
      t=time.time()
      try: r=sh(f'vx run p#g-{k.replace(" ","-")} --concurrency {conc} --output-logs full 2>&1')
      except subprocess.TimeoutExpired: print('HANG',load,conc,k,flush=True); continue
      o=r.stdout; f=len(set(re.findall(r'(?:└─|✗) *p#(\S+?-\d+)[^\n]*(?:failed|violation)',o))); m=re.search(r'tasks +([^\n]*)',o)
      want=0 if k=='ok' else N
      print('ok  ' if f==want else 'DIFF',f'load {load} at once {conc} {k}: named {f} of {want} | {m and m.group(1)} | {time.time()-t:.1f}s',flush=True)
      if f!=want and not os.environ.get('Q'): print('   ',o[-600:].replace('\n','\n    ')); os.environ['Q']='1'
  [p.terminate() for p in P]
shutil.rmtree(w,ignore_errors=True)
