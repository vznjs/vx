#!/usr/bin/env python3
"""mac-cost.py [vx checkout]: what the sandbox costs per task: 1, 8 and 40 tasks, plain and sandboxed, passing, failing and refused, 1 and 8 at once; wall time and CPU of the whole vx process tree; then warm runs."""
import os,json,subprocess,tempfile,sys,shutil,time,resource
SRC=(sys.argv+['/home/user/vx'])[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); w=tempfile.mkdtemp(prefix='mc',dir='/var/tmp')
sh=lambda x,t=120: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; echo s>p/hid; echo i>p/in; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/'); open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
T={}
for i in range(40):
  for k,c in {'pass':'cat in >/dev/null','fail':'exit 3','refused':'cat hid 2>/dev/null; true'}.items():
    for b in (0,1): T[f'{k}{"-box" if b else "-plain"}-{i}']={'exec':{'command':c,**({'sandbox':{'allow':{'read':['in']}}} if b else {})}}
  T[f'warm-box-{i}']={**T[f'pass-box-{i}'],'cache':True,'inputs':{'files':['in']},'outputs':{'files':[]}}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print((r.stdout+r.stderr)[-900:]); raise SystemExit
def go(names,c):
  best=None
  for _ in range(2):
    a=resource.getrusage(resource.RUSAGE_CHILDREN); z=time.time(); r=sh(f'vx run --all --concurrency {c} '+' '.join(names)); d=time.time()-z; b=resource.getrusage(resource.RUSAGE_CHILDREN)
    m=(d,b.ru_utime+b.ru_stime-a.ru_utime-a.ru_stime); best=m if best is None or m<best else best
  return best
for k in ('pass','fail','refused'):
  for n,c in ((1,1),(40,1),(40,8)):
    p,b=[go([f'{k}-{x}-{i}' for i in range(n)],c) for x in ('plain','box')]
    print(f'{k:8} {n:3} tasks, {c} at once: plain {p[0]:.2f}s cpu {p[1]:.2f} | sandboxed {b[0]:.2f}s cpu {b[1]:.2f} | per task +{(b[0]-p[0])/n*1000:.0f} ms wall, +{(b[1]-p[1])/n*1000:.0f} ms cpu',flush=True)
N=[f'warm-box-{i}' for i in range(40)]; go(N,8); a=go(N,8); print('40 hits %.2fs cpu %.2f'%a); shutil.rmtree(w,ignore_errors=True)
