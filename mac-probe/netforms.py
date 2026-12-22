#!/usr/bin/env python3
"""allow / deny / ignore network entries x requests, judged against the documented rule. Nothing leaves the machine (.test names, proxies unset)."""
import os,sys,json,subprocess,tempfile,shutil,re
ENV={k:v for k,v in os.environ.items() if 'proxy' not in k.lower()}; ENV.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
E=['ex.test','EX.Test','ex.test.','ex.test:80','ex.test:443','ex.test:8080','*.ex.test','*.EX.test','*.ex.test:443','a.ex.test','test.test','x.test','[::1]:80','10.1.2.3','10.1.2.3:80','8.8.8.8:80']
Q=[('ex.test',80),('ex.test',443),('ex.test',8080),('a.ex.test',80),('a.ex.test',443),('b.a.ex.test',443),('EX.TEST',80),('ex.test.',80),('notex.test',80),('ex.test.evil.test',80),('10.1.2.3',80),('10.1.2.3',8080)]
def m(e,h,p):
  e=e.lower(); h=h.lower().rstrip('.'); mm=re.match(r'^(.*?)(?::(\d+))?$',e) if not e.startswith('[') else re.match(r'^(\[.*\])(?::(\d+))?$',e)
  eh,ep=mm[1].rstrip('.'),mm[2]
  if ep and int(ep)!=p: return False
  return h.endswith(eh[1:]) and h!=eh[2:] if eh.startswith('*.') else h==eh
b=tempfile.mkdtemp(prefix='nf',dir='/var/tmp'); ENV['HOME']=b+'/h'; w=b+'/w'; os.makedirs(w+'/.vx'); os.makedirs(b+'/h')
sh=lambda c:subprocess.run(c,shell=True,cwd=w,env=ENV,capture_output=True,text=True)
sh('git init -q .; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore')
open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}'); open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
C=[]
for mode in('allow','deny','ignore'):
  for e in E:
    sb={'allow':{'read':['.']}}
    if mode=='allow': sb['allow']['network']=[e]
    if mode=='deny': sb['allow']['network']=['*.test','ex.test','10.1.2.3','x.test'][1:]+['*.ex.test','*.evil.test','notex.test']; sb['deny']={'network':[e]}
    if mode=='ignore': sb['ignore']={'network':[e]}
    C.append((mode,e,sb))
for i,(mode,e,sb) in enumerate(C):
  d=f'{w}/p/{i}'; os.makedirs(d); json.dump({'name':f'p{i}'},open(d+'/package.json','w'))
  cmd='; '.join(f"curl -s -k -m 2 {'https' if p==443 else 'http'}://{h}:{p}/ >/dev/null 2>&1" for h,p in Q)+'; true'
  open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':cmd,'sandbox':sb}}}}))
l=sh('git add -A; vx lock'); drop=set()
while l.returncode:
  k=set(re.findall(r'p/(\d+)(?:/vx\.config|#t)',l.stdout+l.stderr))
  if not k: print((l.stdout+l.stderr)[:800]); sys.exit()
  for x in k: drop.add(int(x)); print('refused by lock',C[int(x)][:2],re.findall(r'(tasks\.t\.exec.*|.*network.*)',l.stdout+l.stderr)[:1]); shutil.rmtree(f'{w}/p/{x}')
  l=sh('vx lock')
q=sh('vx run --all t --output-logs full 2>&1').stdout; bad=0
for i,(mode,e,sb) in enumerate(C):
  if i in drop: continue
  fr=q.split(f'┌─ p/{i}#t')[1].split('└─')[0]; got=set(re.findall(r'deny network-outbound (\S+?):(\d+)',fr)); got={(h.lower().rstrip('.'),int(p)) for h,p in got}
  for h,p in Q:
    base=any(m(x,h,p) for x in sb['allow'].get('network',[]))
    want={'allow':not base,'deny':not base or m(e,h,p),'ignore':not m(e,h,p)}[mode]
    g=(h.lower().rstrip('.'),p) in got
    if g!=want: bad+=1; print('DIFF',mode,e,h,p,'reported',g,'want',want)
print('pairs',(len(C)-len(drop))*len(Q),'diff',bad); shutil.rmtree(b)
