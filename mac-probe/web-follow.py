#!/usr/bin/env python3
"""web-follow.py <vx checkout> <folder with node_modules of: vite vitest typescript eslint jest esbuild rollup webpack webpack-cli next react react-dom> [names]: start at `read ['.'], write ['dist/']`, add exactly what vx prints until the task passes, then run it 5 times more. Linux or macOS."""
import os,json,subprocess,tempfile,re,sys,shutil
from concurrent.futures import ThreadPoolExecutor
SRC,NM=sys.argv[1],sys.argv[2]+'/node_modules'
E={k:v for k,v in os.environ.items() if 'proxy' not in k.lower() and k!='GITHUB_ACTIONS'}; E.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',NEXT_TELEMETRY_DISABLED='1')
FILES={'src/i.ts':'export const a: number = 1\nconsole.log(a)\n','src/i.js':'export const a = 1\nconsole.log(a)\n','index.html':'<script type="module" src="/src/i.ts"></script>','tsconfig.json':'{"compilerOptions":{"rootDir":"src","outDir":"dist","strict":true,"types":[],"skipLibCheck":true},"include":["src/*.ts"]}','v.test.ts':"import {test,expect} from 'vitest'\ntest('x',()=>expect(1).toBe(1))\n",'j/x.test.js':"test('x',()=>expect(1).toBe(1))\n",'eslint.config.mjs':'export default [{files:["src/*.js"],rules:{"no-undef":0}}]','app/page.js':'export default ()=><p>hi</p>','app/layout.js':'export default ({children})=><html><body>{children}</body></html>','n.test.mjs':"import t from 'node:test';t('x',()=>{})"}
C={'tsc':('tsc -p .',{}),'tsc -b':('tsc -b',{}),'vite build':('vite build',{}),'vitest run':('vitest run v.test.ts',{}),'vitest threads':('vitest run --pool=threads v.test.ts',{}),'jest':('jest x.test.js',{}),'jest -w 2':('jest -w 2 --cacheDirectory=dist/jc x.test.js',{}),'eslint':('eslint src',{}),'eslint --cache':('eslint --cache --cache-location dist/ec src',{}),'esbuild':('esbuild src/i.ts --bundle --outfile=dist/o.js',{}),'rollup':('rollup src/i.js -o dist/r.js',{}),'webpack':('webpack --mode production --entry ./src/i.js -o dist',{}),'next build':('next build',{'write':['.next/']}),'node --test':('node --test n.test.mjs',{})}
def go(name):
  cmd,x=C[name]; w=tempfile.mkdtemp(prefix='wf',dir='/var/tmp'); env={**E,'HOME':w+'-h'}; os.makedirs(w+'-h')
  sh=lambda c: subprocess.run(c,shell=True,cwd=w,env=env,capture_output=True,text=True,timeout=200)
  sh(f'git init -q .; mkdir -p .vx p; echo node_modules >.gitignore; cp -cR {NM} node_modules 2>/dev/null || cp -R {NM} node_modules; rm -rf node_modules/@vzn; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/')
  open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
  open(w+'/package-lock.json','w').write('{"name":"r","lockfileVersion":3,"packages":{}}'); open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p"]}')
  for f,s in FILES.items(): os.makedirs(os.path.dirname(w+'/p/'+f),exist_ok=True); open(w+'/p/'+f,'w').write(s)
  if name.startswith('next'): sh('rm p/tsconfig.json p/*.ts p/src/*.ts')
  g={'read':['.'],'write':['dist/']}
  for k,v in x.items(): g[k]=g.get(k,[])+v
  def lock(sb):
    open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':cmd,**({'sandbox':{'allow':g}} if sb else {})}}}})); return sh('vx lock')
  lock(False); r=sh('vx run p#t 2>&1 </dev/null')
  if r.returncode: shutil.rmtree(w,ignore_errors=True); return name,'PLAIN FAILS '+r.stdout[:1500]
  sh('rm -rf p/dist p/.next'); res=''; hist=[]
  for n in range(14):
    l=lock(True)
    if l.returncode: res='ADVICE REFUSED BY LOCK '+re.sub(r'\s+',' ',l.stdout+l.stderr)[:400]; break
    r=sh('vx run p#t 2>&1 </dev/null'); o=r.stdout
    if r.returncode==0:
      L=[sh('vx run p#t 2>&1 </dev/null') for _ in range(5)]; bad=[q.stdout for q in L if q.returncode]
      res=f'passes after {n} rounds; then {5-len(bad)} of 5 | '+json.dumps(hist)+(''.join('\n      '+m for m in dict.fromkeys(re.sub(r'\(\d+\)','()',d) for q in bad for d in re.findall(r'\S+ deny[^\n]*',q)))); break
    new=[]
    for b in re.findall(r'(?:fix: exec\.sandbox\.)?allow: \{([^}]*)\}',o):
      for k,v in re.findall(r'(\w+): (\[[^\]]*\]|true)',b):
        if v=='true':
          if g.get(k) is not True: g[k]=True; new.append(k)
          continue
        for e in re.findall(r"'([^']*)'",v):
          if e not in g.setdefault(k,[]): g[k].append(e); new.append(k+' '+e)
    hist.append(new)
    if not new: res=f'STUCK in round {n} | '+json.dumps(hist)+'\n'+o.split('  Summary')[0][-1100:]; break
  else: res='NOT DONE after 14 | '+json.dumps(hist)[-900:]
  sh('chmod -R u+w .'); shutil.rmtree(w,ignore_errors=True); shutil.rmtree(w+'-h',ignore_errors=True); return name,res
with ThreadPoolExecutor(2) as ex:
  for c,r in ex.map(go,sys.argv[3:] or list(C)): print('##',c,'=>',r,flush=True)
