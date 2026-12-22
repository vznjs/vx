#!/usr/bin/env python3
"""starved.py <core> [busy loops] [rounds] [vx checkout]: 48 sandboxed tasks of 8 kinds with a known verdict and output, run together, all pinned to one core beside busy loops."""
import os,json,subprocess,tempfile,re,sys,shutil,time
c=sys.argv[1]; nb=int((sys.argv+['3']*3)[2]); R=int(sys.argv[3]) if len(sys.argv)>3 else 3; SRC=sys.argv[4] if len(sys.argv)>4 else '/home/user/vx'
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); w=tempfile.mkdtemp(prefix='st',dir='/var/tmp')
sh=lambda x,t=100: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; mkdir -p p; echo s>p/hid; echo x>p/in; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/'); open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
K={'ok':('cat in > dist{i}/o; seq 1 3000',1),'read':('cat hid 2>/dev/null; true',0),'write':('echo x > other{i} 2>/dev/null; true',0),'net':('curl -s -m 5 http://example.org >/dev/null; true',0),'bgread':('(cat hid 2>/dev/null) & sleep .05; true',0),'lastwrite':('seq 1 200 > dist{i}/o; exec sh -c "echo x > other{i}" 2>/dev/null',0),'fail':('echo no; exit 3',0),'many':('for j in $(seq 40); do cat in >> dist{i}/o; done; cat dist{i}/o | wc -l',1)}
T={};X={}
for i in range(48):
  k=list(K)[i%8]; T[f't{i}']={'exec':{'command':K[k][0].format(i=i),'sandbox':{'allow':{'read':['in'],'write':[f'dist{i}/']}}},'cache':True,'inputs':{'files':['in']},'outputs':{'files':[f'dist{i}/**']}}; X[f't{i}']=k
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print((r.stdout+r.stderr)[-900:]); raise SystemExit
B=[subprocess.Popen(['taskset','-c',c,'sh','-c','while :; do :; done']) for _ in range(nb)]; bad=0
try:
  for q in range(R):
    sh('rm -rf p/dist* p/other*'); z=time.time(); o=sh(f'taskset -c {c} vx run --all --force --concurrency 12 --output-logs full '+' '.join(T)+' 2>&1',300).stdout
    for t,k in X.items():
      m=re.findall(r'└─ p#'+t+r' ── \([^)]*\) ([^\n]*)',o); g=m[-1] if m else 'MISSING'; ok='failed' not in g and bool(m); i=t[1:]
      f=w+f'/p/dist{i}/o'; n=len(open(f).read().split()) if os.path.exists(f) else 0
      want=K[k][1]; wrong=ok!=bool(want) or (k!='fail' and not ok and 'violation' not in g) or (k=='ok' and n!=1) or (k=='many' and n!=40)
      if wrong: bad+=1; print(q,t,k,g,'lines',n,flush=True)
    print('round',q,'%.0fs'%(time.time()-z),'wrong so far',bad,flush=True)
finally:
  [b.kill() for b in B]
if bad: open(f'/tmp/starved-{c}.txt','w').write(o)
shutil.rmtree(w,ignore_errors=True)
