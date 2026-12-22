#!/usr/bin/env python3
"""N tasks at once for each sandbox setting; every task must pass and print the same as alone."""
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
'writeroot':({'allow':{**R,'writeRoot':True}},'echo 1 >../../made-$PPID-$$.txt && rm ../../made-$PPID-$$.txt; echo ok','ok'),
'writeroot-same':({'allow':{**R,'writeRoot':True}},'echo ok | tee ../../same.txt','ok'),
'gitconfig':({'allow':{'read':['.','../../.git'],'gitConfig':True}},'git config user.name','a'),
'binding':({'allow':{**R,'localBinding':[20000]}},"node -e \"const h=require('http');const s=h.createServer((q,r)=>r.end('own')).listen(20000,()=>h.get('http://127.0.0.1:20000',r=>{r.pipe(process.stdout);r.on('end',()=>s.close())}))\"",'own'),
'binding-any':({'allow':{**R,'localBinding':True}},"node -e \"const h=require('http');const s=h.createServer((q,r)=>r.end('own')).listen(3000,()=>h.get('http://127.0.0.1:3000',r=>{r.pipe(process.stdout);r.on('end',()=>s.close())}))\"",'own'),
'sysinfo':({'allow':{**R,'systemInfo':True}},'nproc >/dev/null; echo ok','ok'),
'sockets':({'allow':{**R,'unixSockets':True}},"node -e \"const n=require('net');const p=process.env.TMPDIR+'/s';const s=n.createServer(c=>c.end('own')).listen(p,()=>n.connect(p).on('data',d=>{console.log(String(d));s.close()}))\"",'own'),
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
for k,(sb,cmd,exp) in S.items():
  if len(sys.argv)>1 and not re.search(sys.argv[1],k): continue
  b=tempfile.mkdtemp(prefix='me'); ENV['HOME']=b+'/h'; w=b+'/w'; os.makedirs(w+'/.vx'); os.makedirs(b+'/h')
  sh=lambda c:subprocess.run(c,shell=True,cwd=w,env=ENV,capture_output=True,text=True)
  sh('git init -q .; git config user.email a@b; git config user.name a; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore; echo 1 >nogrant')
  open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
  open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
  for i in range(N):
    d=f'{w}/p/{i}'; os.makedirs(d+'/src'); open(d+'/src/a','w').write('1'); json.dump({'name':f'p{i}'},open(d+'/package.json','w'))
    open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':cmd,'sandbox':sb}}}}))
  sh('git add -A; git commit -qm x'); l=sh('vx lock')
  if l.returncode: print(k,'LOCK',(l.stdout+l.stderr)[:400]); continue
  for rep in range(2):
    t=time.time(); q=sh('vx run --all t --output-logs full 2>&1'); t=time.time()-t; bad=[]; good=0
    for fr in q.stdout.split('┌─ ')[1:]:
      m=re.search(r'^└─ (\S+) ── \S+ (.*)$',fr,re.M); o=re.search(r'├─ OUTPUT ─+\n(.*?)(?=\n├─ |\n└─ )',fr,re.S); o='\n'.join(x for x in (o[1] if o else '').split('\n') if x)
      if m and m[2].startswith('success') and o==exp: good+=1
      else: bad.append((m and m[2],o[:200],fr[-300:] if not o else ''))
    print(k,rep,f'{good}/{N}',f'{t:.1f}s','rc',q.returncode,bad[:2],[x for x in q.stdout.split('\n') if x.startswith('[vx]')][:1],flush=True)
  left=sh('git status --porcelain').stdout.strip()
  if left and k not in('write','writefile'): print('   left:',left[:200])
  shutil.rmtree(b)
