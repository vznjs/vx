#!/usr/bin/env python3
"""Every way to write x form of write grant x place x state before: a task that passed must have left its file on disk."""
import os,sys,json,subprocess,tempfile,shutil,re
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
BASE=tempfile.mkdtemp(prefix='wk',dir='/var/tmp'); HOME=BASE+'/home'; ENV['HOME']=HOME
WS=BASE+'/ws'; os.makedirs(WS+'/.vx'); os.makedirs(HOME)
def sh(c,**k): return subprocess.run(c,shell=True,cwd=WS,env=ENV,capture_output=True,text=True)
sh('git init -q .; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore')
open(WS+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
open(WS+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
PL={'own':('D','{w}/p/{i}/D'),'root':('../../D{i}','{w}/D{i}'),'rootdeep':('../../x/{i}/D','{w}/x/{i}/D'),'sib':('../s{i}/D','{w}/p/s{i}/D'),'home':('~/t{i}/D','{h}/t{i}/D'),'abs':('{b}/o{i}/D','{b}/o{i}/D')}
FORM={'dir':'{d}/','file':'{d}/f.js','star':'{d}/*','ext':'{d}/*.js','deep':'{d}/**','deepext':'{d}/**/*.js','brace':'{d}/f.{{js,ts}}','q':'{d}/?.js','upstar':'{u}/*/f.js','none':None}
ST=['missing','empty','other','there']
OP={'mk+w':'mkdir -p "$X" && echo 1 > "$X/f.js"','w':'echo 1 > "$X/f.js"','mv':'mkdir -p "$X" && echo 1 > "$X/f.js.tmp" && mv "$X/f.js.tmp" "$X/f.js"','sub':'mkdir -p "$X/s" && echo 1 > "$X/s/f.js"'}
cases=[(p,f,s,o) for p in PL for f in FORM for s in ST for o in OP if not(len(sys.argv)>1 and not re.search(sys.argv[1],f'{p}/{f}/{s}/{o}'))]
bad=ok=fail=0
B=60
for b in range(0,len(cases),B):
  sh(f'rm -rf p x D* {HOME}/t* {BASE}/o*')
  for i,(p,f,s,o) in enumerate(cases[b:b+B]):
    g,real=(x.format(w=WS,i=i,h=HOME,b=BASE) for x in PL[p]); d=f'{WS}/p/{i}'; os.makedirs(d+'/src'); open(d+'/src/a','w').write('1')
    open(d+'/package.json','w').write('{"name":"p%d"}'%i)
    if p!='own': os.makedirs(os.path.dirname(real),exist_ok=True)
    if s!='missing': os.makedirs(real)
    if s=='other': open(real+'/z.txt','w').write('0')
    if s=='there': open(real+'/f.js','w').write('0')
    gr=FORM[f] and FORM[f].format(d=g,u=os.path.dirname(g) or '.')
    X=real if p in('home','abs') else g
    c=f'X="{X}"; '+OP[o]
    json.dump
    open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':c,'sandbox':{'allow':{'read':['src/'],**({'write':[gr]} if gr else {})}}}}}}))
  sh('git add -A')
  l=sh('vx lock')
  drop=[]
  while l.returncode:
    n=set(re.findall(r'p/(\d+)/vx\.config',l.stdout+l.stderr))
    if not n: print('LOCK',(l.stdout+l.stderr)[:500]); break
    for k in n: drop.append(int(k)); shutil.rmtree(f'{WS}/p/{k}')
    l=sh('vx lock')
  q=sh('vx run --all t --output-logs full 2>&1')
  for i,(p,f,s,o) in enumerate(cases[b:b+B]):
    if i in drop: continue
    m=re.search(rf'^└─ p/?{i}#t ── \S+ (.*)$',q.stdout,re.M)
    real=PL[p][1].format(w=WS,i=i,h=HOME,b=BASE); tgt=real+('/s/f.js' if o=='sub' else '/f.js')
    got=open(tgt).read().strip() if os.path.exists(tgt) else None
    name=f'{p}/{f}/{s}/{o}'
    if not m: print('NOFRAME',name); continue
    if m[1].startswith('success'):
      if got=='1': ok+=1
      else: bad+=1; print('LOST',name,got)
    else:
      fail+=1; print('FAILED',name)
      fr=q.stdout[:m.start()].rsplit('┌─',1)[1]
      if 'vx:' not in fr and 'fix:' not in fr and 'VIOLATION' not in fr: print('SILENTFAIL',name,m[1],fr[-160:].replace('\n','~'))
print('cases',len(cases),'ok',ok,'lost',bad,'failed',fail)
shutil.rmtree(BASE)
