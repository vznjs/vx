#!/usr/bin/env python3
"""mac-list.py <vx checkout> [folder with next]: a sandboxed task lists the workspace root, its own parent and the project; then `next build` following the advice, with every violation line."""
import os,json,subprocess,tempfile,sys,shutil
SRC=sys.argv[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); [E.pop(k,None) for k in('CI','GITHUB_ACTIONS')]
w=os.path.realpath(tempfile.mkdtemp(prefix='ml',dir='/var/tmp')); sh=lambda x,t=200: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn packages/p packages/q; echo node_modules >.gitignore; echo x>README.md; echo x>packages/q/f; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/')
if len(sys.argv)>2: sh(f'cp -Rc {sys.argv[2]}/node_modules/* node_modules/ 2>/dev/null || cp -R {sys.argv[2]}/node_modules/* node_modules/; cp -R {sys.argv[2]}/node_modules/.bin node_modules/')
W=lambda p,t:(os.makedirs(os.path.dirname(w+'/'+p),exist_ok=True),open(w+'/'+p,'w').write(t))
W('.vx/workspace.ts',"import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); W('package.json','{"private":true}'); W('packages/p/package.json','{"name":"p"}')
G={'none':['.'],'root file':['.','../../package.json'],'root file+node_modules':['.','../../package.json','../../node_modules/'],'sibling file':['.','../q/f'],'root glob *':['.','../../*'],'root itself':['.','../../']}
T={}; 
for i,(g,r) in enumerate(G.items()):
  for j,d in enumerate(('../..','..','.')): T[f'g{i}{j}']={'exec':{'command':f'ls {d} | tr "\\n" " "; sleep .4','sandbox':{'allow':{'read':r}}}}
W('packages/p/vx.config.mjs','export default '+json.dumps({'tasks':T})); r=sh('vx lock'); print((r.stdout+r.stderr)[-1500:] if r.returncode else 'locked')
for i,g in enumerate(G):
  for j,d in enumerate(('root','parent','own')):
    r=sh(f"vx run 'packages/p#g{i}{j}' 2>&1"); L=[l.strip() for l in r.stdout.split('\n') if l.strip() and not l.startswith(('┌','└','p $'))]; print(f'{g:22} list {d:7} rc={r.returncode}',' | '.join(L)[:420],flush=True)
if len(sys.argv)>2:
  W('packages/p/app/page.js','export default ()=><p>hi</p>'); W('packages/p/app/layout.js','export default ({children})=><html><body>{children}</body></html>')
  for name,rd in {'grant ../../package.json':['.','../../package.json'],'grant ../../*':['.','../../*'],'grant ../../':['.','../../']}.items():
    for bg in ('next build','next build --webpack'):
      W('packages/p/vx.config.mjs','export default '+json.dumps({'tasks':{'t':{'exec':{'command':f'{bg}; r=$?; sleep .4; exit $r','env':{'define':{'NEXT_TELEMETRY_DISABLED':'1'}},'sandbox':{'allow':{'read':rd,'write':['.next/','next-env.d.ts','tsconfig.json']}}}}}})); r=sh('vx lock'); 
      if r.returncode: print(name,'LOCK',(r.stdout+r.stderr)[-500:]); continue
      sh('rm -rf packages/p/.next'); r=sh("vx run 'packages/p#t' 2>&1"); L=[l for l in r.stdout.split('\n') if 'deny' in l or 'fix:' in l or 'allow' in l or 'reading dir' in l or 'not permitted' in l or 'vx:' in l]; print('##',name,bg,'rc',r.returncode,'\n   '+'\n   '.join(x[:260] for x in L[:9]),flush=True)
shutil.rmtree(w,ignore_errors=True)
