#!/usr/bin/env python3
"""mac-stop.py [vx checkout]: what is still running after vx stopped a task (Ctrl-C, SIGTERM, timeout, --fail-fast), by how the task started its children, plain and sandboxed; then the CPU and memory vx records against /usr/bin/time."""
import os,json,subprocess,tempfile,re,sys,shutil,time,signal
from concurrent.futures import ThreadPoolExecutor
SRC=(sys.argv+['/home/user/vx'])[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='ms',dir='/var/tmp'); sh=lambda x,t=90: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/'); open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
open(w+'/p/ss.py','w').write("import os,sys\nif os.fork(): os._exit(0)\nos.setsid()\nif len(sys.argv)>2 and sys.argv[1]=='2':\n  if os.fork(): os._exit(0)\nd=os.open('/dev/null',2);[os.dup2(d,i) for i in(0,1,2)]\nos.execvp(sys.argv[2],sys.argv[2:])\n")
open(w+'/p/idle.mjs','w').write("setTimeout(()=>{},+process.argv[2]*1000)\n")
S={'child, system program':'/bin/sleep {n} & sleep 60','child, node':'node idle.mjs {n} & sleep 60','nohup':'nohup /bin/sleep {n} >/dev/null 2>&1 & sleep 60','own session, system program':'python3 ss.py 1 /bin/sleep {n}; sleep 60','own session, node':'python3 ss.py 1 node idle.mjs {n}; sleep 60','double fork, node':'python3 ss.py 2 node idle.mjs {n}; sleep 60','own session, sh':"python3 ss.py 1 /bin/sh -c 'while :; do sleep {n}; done'; sleep 60",'node detached spawn':'node -e "require(\'child_process\').spawn(process.execPath,[\'idle.mjs\',\'{n}\'],{{detached:true,stdio:\'ignore\'}}).unref()"; sleep 60','ignores TERM':"sh -c 'trap \"\" TERM INT; while :; do sleep {n}; done' & sleep 60"}
T={};N={};k=0
for how in sys.argv[2:] or ('INT','TERM','timeout','INTgroup'):
  for box in (0,1):
    for s,c in S.items():
      k+=1; n=70000+os.getpid()%1000*20+k; N[f't{k}']=(how,box,s,n)
      T[f't{k}']={'exec':{'command':c.format(n=n),**({'timeout':'2s'} if how=='timeout' else {}),**({'sandbox':{'allow':{'read':['.']}}} if box else {})}}
T['cpu']={'exec':{'command':"python3 -c \"x=bytearray(200<<20);import time;t=time.time()\nwhile time.time()-t<1.5: pass\""}}; T['cpuk']={'exec':{'command':"python3 -c \"import subprocess as s;[p.wait() for p in [s.Popen(['python3','-c','import time;t=time.time()\\nwhile time.time()-t<1.5: pass']) for _ in range(3)]]\""}}
for x in('cpu','cpuk'): T[x].update(cache=True,inputs={'files':['package.json']},outputs={'files':[]})
for x in('cpu','cpuk'): T['b'+x]={**T[x],'exec':{**T[x]['exec'],'sandbox':{'allow':{'read':['.']}}}}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode:
  for t in T.values(): isinstance(t['exec'].get('timeout'),str) and t['exec'].update(timeout=2000)
  open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
  if r.returncode: print(r.stdout[-900:],r.stderr[-900:]); raise SystemExit
def left(n): return [l for l in subprocess.run(['ps','-Ao','pid=,command='],capture_output=True,text=True).stdout.split('\n') if re.search(r'\b%d\b'%n,l) and 'ps -Ao' not in l]
bad=0
for t,(how,box,s,n) in ({} if 'cpu' in sys.argv else N).items():
  p=subprocess.Popen(['vx','run',f'p#{t}'],cwd=w,env=E,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,start_new_session=True)
  z=time.time()
  while not left(n) and time.time()-z<8: time.sleep(.1)
  time.sleep(.5); up=left(n); a=time.time()
  if how=='INT': p.send_signal(signal.SIGINT)
  if how=='TERM': p.send_signal(signal.SIGTERM)
  if how=='INTgroup': os.killpg(p.pid,signal.SIGINT)
  try: o=p.communicate(timeout=25)[0]
  except subprocess.TimeoutExpired: p.kill(); o='VX DID NOT END'
  d=time.time()-a; time.sleep(.3); L=[l for l in left(n)]
  if L or not up or 'DID NOT' in o or d>8:
    bad+=1; print(how,'sandboxed' if box else 'plain    ',s,'| started',bool(up),'| ended after %.1fs'%d,'| LEFT',L[:2],flush=True)
    for l in L: 
      try: os.kill(int(l.split()[0]),9)
      except OSError: pass
print('stops',len(N),'not right',bad)
for x in ('cpu','bcpu','cpuk','bcpuk'):
  o=sh(f'vx run p#{x} --verbosity 1 2>&1').stdout; m=re.findall(r'[^\n]*p#'+x+r'[^\n]*',o); print(x,'|',m[-1].strip() if m else o[-300:])
o=sh('vx last --sql "select * from entries" --format json'); print(re.sub(r'\s+',' ',o.stdout+o.stderr)[:4000])
shutil.rmtree(w,ignore_errors=True)
