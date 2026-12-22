#!/bin/bash
# deps-rules.sh : schema.md's rules on what a sandboxed task sees of its dependencies.
. "$(dirname "$0")/mk.sh"
python3 - <<'P'
import json,os,subprocess
W=os.getcwd()
def pk(n,deps=()):
  os.makedirs(f'{n}/src',exist_ok=True);os.makedirs(f'{n}/node_modules',exist_ok=True)
  open(f'{n}/package.json','w').write(json.dumps({'name':n,'version':'1.0.0','dependencies':{d:'workspace:*' for d in deps}}))
  open(f'{n}/src/i','w').write(n+'\n')
  for d in deps:
    if not os.path.lexists(f'{n}/node_modules/{d}'):os.symlink(f'../../{d}',f'{n}/node_modules/{d}')
pk('low');pk('ui',['low']);pk('a',['ui']);pk('tools')
open('package.json','w').write(json.dumps({'name':'root','private':True,'workspaces':['a','ui','low','tools']}))
def cfg(n,t):open(f'{n}/vx.config.mjs','w').write('export default '+json.dumps({'tasks':t}))
B=lambda c,**k:{'exec':{'command':c},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True,**k}
cfg('low',{'build':B('mkdir -p dist; echo low >dist/o')})
cfg('ui',{'build':B('mkdir -p dist; echo ui >dist/o; echo un >undecl',dependsOn=['low#build']),'narrow':{'exec':{'command':'mkdir -p nd; echo j >nd/a.js; echo t >nd/a.d.ts'},'inputs':{'files':['src/**']},'outputs':{'files':['nd/*.js']},'cache':True},'grp':{'dependsOn':['build']},'noout':{'exec':{'command':'mkdir -p no; echo x >no/f'},'inputs':{'files':['src/**']},'outputs':{'files':[]},'cache':True}})
cfg('tools',{'node':{'exec':{'command':'mkdir -p out/bin; cp src/i out/bin/node; echo note >out/notes.txt'},'inputs':{'files':['src/**']},'outputs':{'files':['out/bin/**']},'cache':True}})
S=lambda c,r=['.']:{'command':c,'sandbox':{'allow':{'read':r}}}
C=lambda c,d,**k:{'exec':S(c),'dependsOn':d,'inputs':{'files':['src/**'],**k},'outputs':{'files':[]},'cache':True}
R=[('direct',C('cat ../ui/dist/o',['ui#build']),0,'ui'),('nm',C('cat node_modules/ui/dist/o node_modules/ui/src/i',['ui#build']),0,'ui'),
('nested',C('cat ../ui/node_modules/low/dist/o',['ui#build']),0,'low'),
('past',C('cat ../low/dist/o',['ui#build']),None,'low'),
('group',C('cat ../ui/dist/o',['ui#grp']),0,'ui'),
('unlinked',C('cat ../tools/out/bin/node',['tools#node']),0,'tools'),
('beside',C('cat ../tools/out/notes.txt',['tools#node']),1,''),
('srcunlinked',C('cat ../tools/src/i',['tools#node']),1,''),
('noedge',C('cat node_modules/ui/src/i',[]),1,'ui'),
('left',C('cat node_modules/ui/dist/o',['ui#build'],tasks=[]),1,'ui'),
('uncached',{'exec':S('cat node_modules/ui/src/i')},0,'ui'),
('undecl',C('cat node_modules/ui/undecl',['ui#build']),0,'undecl'),
('narrow',C('cat node_modules/ui/nd/a.d.ts',['ui#narrow']),0,'a.d.ts'),
('noout',C('cat node_modules/ui/no/f',['ui#noout']),0,'no/f'),
('pkgjson',C('cat node_modules/ui/package.json',['ui#build']),0,'package.json'),
('write',C('echo x >../ui/dist/o',['ui#build']),1,''),
('writenm',C('echo x >node_modules/ui/dist/z',['ui#build']),1,'')]
cfg('a',{n:t for n,t,*_ in R})
r=subprocess.run(['vx','lock'],capture_output=True,text=True);print(r.stdout[-900:],r.stderr[-900:])
b=0
for n,t,e,m in R:
  r=subprocess.run(['vx','run',f'a#{n}','--output-logs','full'],capture_output=True,text=True,stdin=subprocess.DEVNULL);o=r.stdout+r.stderr
  i=o.find(f'a#{n} >');x=o[i:] if i>=0 else o
  ok=(e is None or r.returncode==e) and m in o
  if not ok or e is None or n in('undecl','narrow','noout','pkgjson','noedge','left'):print(('ok ' if ok else 'BAD ')+n,'exit',r.returncode,'\n   '+'\n   '.join(l[:300] for l in o.split('\n') if 'vx' in l or 'read' in l or 'cat' in l)[:900])
P
