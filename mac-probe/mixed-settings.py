#!/usr/bin/env python3
"""All settings mixed in one run, plus probers that try what only others were granted (plain and hermetic): each result must be that of the task run alone."""
import os,sys,json,subprocess,tempfile,shutil,re,time
N=int(os.environ.get('N','30')); ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
R={'read':['.']}
PY="python3 -c \"import socket; s=socket.create_connection(('127.0.0.1',%d),3); s.send(b'GET / HTTP/1.0\\r\\n\\r\\n'); print(s.recv(12))\""
S={ # name: (sandbox, command, expected output)
'plain':({'allow':R},'echo ok','ok'),
'tmp':({'allow':R},'echo 1 >$TMPDIR/x; mkdir $TMPDIR/d; sleep 0.05; cat $TMPDIR/x','1'),
'write':({'allow':{**R,'write':['dist/']}},'echo 1 >dist/x; cat dist/x','1'),
'writefile':({'allow':{**R,'write':['a.txt']}},'echo 1 >a.txt; cat a.txt','1'),
'sharedcache':({'allow':{**R,'write':['../../node_modules/.cache/']}},'echo 1 >../../node_modules/.cache/$$-$PPID; echo ok','ok'),
'home':({'allow':{**R,'write':['~/.tool/']}},'mkdir -p ~/.tool/a; echo ok','ok'),
'port':({'allow':{**R,'network':['localhost:18555']}},'curl -s -m 5 http://localhost:18555/','hello'),
'port-node':({'allow':{**R,'network':['localhost:18555']}},"node -e \"require('http').get('http://localhost:18555/',r=>r.pipe(process.stdout))\"",'hello'),
'listen':({'allow':R},"node -e \"const h=require('http');const s=h.createServer((q,r)=>r.end('own')).listen(0,()=>h.get('http://127.0.0.1:'+s.address().port,r=>{r.pipe(process.stdout);r.on('end',()=>s.close())}))\"",'own'),
'fixedport':({'allow':R},"node -e \"const h=require('http');const s=h.createServer((q,r)=>r.end('own')).listen(3000,()=>setTimeout(()=>h.get('http://127.0.0.1:3000',r=>{r.pipe(process.stdout);r.on('end',()=>s.close())}),100))\"",'own'),
'unix':({'allow':{**R,'unixSockets':['/tmp/mes.sock']}},"node -e \"require('net').connect('/tmp/mes.sock').on('data',d=>{console.log(String(d));process.exit()})\"",'sock'),
'git':({'allow':{'read':['.','../../.git']}},'git log --oneline | wc -l','1'),
'nested':({'weakerWhenNested':True,'allow':R},'echo ok','ok'),
'out':({'allow':R},'seq 20000 | tail -1','20000'),
'child':({'allow':R},'(sleep 0.2; echo late) & wait; echo ok','late\nok'),
'fail-read':({'allow':R},'cat ../../nogrant 2>/dev/null || echo hid','hid'),
}
import threading,http.server,socket
class H(http.server.BaseHTTPRequestHandler):
  def do_GET(s): s.send_response(200); s.send_header('content-length','5'); s.end_headers(); s.wfile.write(b'hello')
  def log_message(*a): pass
hs=http.server.ThreadingHTTPServer(('127.0.0.1',18555),H); threading.Thread(target=hs.serve_forever,daemon=True).start()
if os.path.exists('/tmp/mes.sock'): os.remove('/tmp/mes.sock')
u=socket.socket(socket.AF_UNIX); u.bind('/tmp/mes.sock'); u.listen(200)
def us():
  while 1:
    c,_=u.accept(); c.send(b'sock'); c.close()
threading.Thread(target=us,daemon=True).start()
HB={'read':['.','/usr/bin','/usr/lib','/lib','/lib64','/usr/local','/opt','/etc','/root/.bun']}
TRY={'t-port':'curl -s -m 3 http://localhost:18555/ || echo no','t-unix':S['unix'][1].replace(".on('data'",".on('error',()=>{console.log('no');process.exit()}).on('data'"),'t-home':'cat ~/.tool/s 2>/dev/null || echo no','t-homew':'mkdir ~/.tool/z$$ 2>/dev/null && echo yes || echo no','t-git':'git log --oneline 2>/dev/null | wc -l','t-cache':'echo 1 >../../node_modules/.cache/t$$ 2>/dev/null && echo yes || echo no','t-sib':'cat ../0/src/a 2>/dev/null || echo no','t-root':'cat ../../nogrant 2>/dev/null || echo no','t-tmp':'ls /tmp/vx-tasks-*/ 2>/dev/null | grep -v "$(basename $TMPDIR)" | wc -l'}
for k in ('plain','port','port-node','unix','git','listen','home','write'):
  sb,c,e=S[k]; a=dict(sb['allow']); a['read']=HB['read']+[x for x in a['read'] if x!='.']; S['h-'+k]=({'hermetic':True,'allow':a},c,e)
for k,c in TRY.items(): S[k]=({'allow':R},c,None); S['h-'+k]=({'hermetic':True,'allow':HB},c,None)
C=int(os.environ.get('C','3')); L=[(k,j) for j in range(C) for k in S]
import random
b=tempfile.mkdtemp(prefix='mx',dir='/var/tmp'); ENV['HOME']=b+'/h'; ENV['TMPDIR']=b+'/t'; os.makedirs(b+'/t'); w=b+'/w'; os.makedirs(w+'/.vx'); os.makedirs(b+'/h/.tool'); open(b+'/h/.tool/s','w').write('homesecret\n')
sh=lambda c:subprocess.run(c,shell=True,cwd=w,env=ENV,capture_output=True,text=True)
sh('git init -q .; git config user.email a@b; git config user.name a; mkdir -p node_modules/@vzn node_modules/.cache; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore; echo 1 >nogrant')
open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
idx={}
def res(q):
  o={}
  for fr in q.split('┌─ ')[1:]:
    m=re.search(r'^└─ (\S+)#t ── \S+ (.*)$',fr,re.M); t=re.search(r'├─ OUTPUT ─+\n(.*?)(?=\n├─ |\n└─ )',fr,re.S)
    if m: o[re.sub(r'\D','',m[1])]=(m[2],'\n'.join(x for x in (t[1] if t else '').split('\n') if x)[:160])
  return o
random.seed(int(os.environ.get('SEED','1'))); random.shuffle(L)
for i,(k,j) in enumerate(L):
  d=f'{w}/p/{i}'; os.makedirs(d+'/src'); open(d+'/src/a','w').write('1'); json.dump({'name':f'p{i}'},open(d+'/package.json','w'))
  sb,c,e=S[k]; open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':c,'sandbox':sb}}}}))
sh('git add -A; git commit -qm x'); l=sh('vx lock')
if l.returncode: print('LOCK',(l.stdout+l.stderr)[:900]); sys.exit()
alone={}
for i,(k,j) in enumerate(L):
  if k not in alone: alone[k]=list(res(sh(f'vx run p/{i}#t --output-logs full 2>&1').stdout).values()); alone[k]=alone[k][0] if alone[k] else None
print({k:v for k,v in alone.items()})
for rep in range(int(os.environ.get('REPS','4'))):
  q=sh('vx run --all t --output-logs full 2>&1').stdout; r=res(q); n=0
  for i,(k,j) in enumerate(L):
    g=r.get(str(i))
    if k.endswith('t-tmp') and g and alone[k] and g[0]==alone[k][0]: g=alone[k] if g[1]=='0' or alone[k][1]!='0' else g
    if g!=alone[k]: n+=1; print('DIFF',rep,k,g,'alone',alone[k])
  print(rep,'tasks',len(r),'diffs',n,flush=True)
shutil.rmtree(b)
