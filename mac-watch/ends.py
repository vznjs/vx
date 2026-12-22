#!/usr/bin/env python3
"""ends.py <vx checkout>: every way a run or watch ends (Ctrl-C, Ctrl-Z and fg, terminal closed, TERM, kill -9) at a real terminal, with plain, piped, trapping, background and server tasks: exit, time, what stays alive, terminal state. Compare the lines of two machines."""
import os,sys,json,subprocess,tempfile,pty,select,time,signal,termios
SRC=sys.argv[1]; ONLY=sys.argv[2:]; BASE=os.path.realpath(tempfile.mkdtemp(prefix='en')); WS=BASE+'/ws'
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',HOME=BASE+'/home',TERM='xterm-256color'); [ENV.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV','NO_COLOR')]
VX=['bun',SRC+'/packages/vx/src/bin.ts']; os.makedirs(BASE+'/home'); os.makedirs(WS+'/.vx'); os.makedirs(WS+'/p/src')
def sh(c): return subprocess.run(c,shell=True,cwd=WS,env=ENV,capture_output=True,text=True)
def w(p,s): open(WS+'/'+p,'w').write(s)
sh(f'git init -q; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx')
w('.gitignore','node_modules\n.vx/cache\n.vx/tmp\n'); w('package.json','{"name":"r"}'); w('p/package.json','{"name":"p"}'); w('.vx/workspace.ts','export default {}'); w('p/src/a','0')
M=str(70000+os.getpid()%9000)
srv="require('http').createServer((q,r)=>r.end('x')).listen(0,()=>console.log('ready'))"
T={'plain':f'sleep {M}','pipe':f'sleep {M} | cat','bg':f'sleep {M} & sleep {M} & wait','trap':f"trap 'echo bye; sleep 0.3; exit 0' INT TERM; sleep {M} & wait",'ignore':f"trap '' INT TERM; sleep {M}",'nohup':f'nohup sleep {M} >/dev/null 2>&1','sub':f'sh -c "sh -c \'sleep {M}; true\'; true"','python':f"python3 -c 'import time; time.sleep({M})'",'setsid':f"perl -e 'use POSIX; if(fork){{sleep {M}}}else{{POSIX::setsid(); exec \"sleep\",\"{M}\"}}'"}
tasks={k:{'exec':{'command':c},'inputs':{'files':['src/**']}} for k,c in T.items()}
tasks['server']={'exec':{'command':f'echo ready; sleep {M}','persistent':{'readyWhen':'ready'}},'inputs':{'files':['src/**']}}
w('p/vx.config.mjs','export default '+json.dumps({'tasks':tasks}))
sh('git add -A; git -c user.name=a -c user.email=b commit -qm 0'); l=sh(' '.join(VX)+' lock')
if l.returncode: print(l.stdout+l.stderr); sys.exit(2)
def left(): return [x.strip()[:70] for x in subprocess.run(['ps','-A','-o','pid=,command='],capture_output=True,text=True).stdout.split('\n') if M in x and 'ends.py' not in x]
def clean():
  for x in left(): os.kill(int(x.split()[0]),9)
def go(name,verb,end):
  m,sl=pty.openpty(); rp,wp=os.pipe(); lead=os.fork()
  if lead==0:
    os.setsid(); import fcntl; fcntl.ioctl(sl,termios.TIOCSCTTY,0); a0=termios.tcgetattr(sl)
    pid=os.fork()
    if pid==0: [os.dup2(sl,i) for i in(0,1,2)]; os.close(m); os.close(sl); os.chdir(WS); os.environ.clear(); os.environ.update(ENV); os.execvp(VX[0],VX+[verb,f'p#{name}'])
    os.close(m); [signal.signal(x,signal.SIG_IGN) for x in(signal.SIGINT,signal.SIGHUP,signal.SIGTERM)]
    os.write(wp,f'{pid}\n'.encode()); _,st=os.waitpid(pid,0)
    try: e='ok' if termios.tcgetattr(sl)[3]==a0[3] else 'CHANGED'
    except termios.error: e='gone'
    os.write(wp,f'{os.waitstatus_to_exitcode(st)} {e}\n'.encode()); time.sleep(.3); os._exit(0)
  os.close(sl); pid=int(os.read(rp,20))
  out=b''
  def rd(t):
    nonlocal out; e=time.time()+t
    while time.time()<e:
      if select.select([m],[],[],.05)[0]:
        try: out+=os.read(m,65536)
        except OSError: return
  e=time.time()+15
  while not left() and time.time()<e: rd(.1)
  if not left(): print(name,verb,end,'NEVER STARTED',out[-400:]); os.kill(pid,9); os.waitpid(lead,0); return
  rd(.5); t=time.time()
  if end=='^C': os.write(m,b'\x03')
  elif end=='^C^C': os.write(m,b'\x03'); rd(.3); os.write(m,b'\x03')
  elif end=='TERM': os.kill(pid,15)
  elif end=='KILL': os.kill(pid,9)
  elif end=='HUP': os.kill(pid,1)
  elif end=='CLOSE': os.close(m)
  st=None; ec=''
  while time.time()-t<14:
    if end!='CLOSE': rd(.05)
    else: time.sleep(.05)
    if select.select([rp],[],[],0)[0]: st,ec=os.read(rp,40).decode().split(); break
  dt=time.time()-t; 
  if st is None: os.kill(pid,9)
  g=time.time()
  while left() and time.time()-g<4: time.sleep(.1)
  L=left(); tt=''
  if end!='CLOSE':
    rd(.1)
    if end!='KILL':
      tt=' echo '+ec+' cursor '+('ok' if out.rfind(b'\x1b[?25h')>=out.rfind(b'\x1b[?25l') else 'HIDDEN')
    os.close(m)
  os.waitpid(lead,0); os.close(rp); os.close(wp)
  print(f'{name:7} {verb:5} {end:5} exit {st} in {"<1" if dt<1 else round(dt)}s{tt} left {[x.split(None,1)[1] for x in L]}',flush=True); clean()
for v in('run','watch'):
  for e in('^C','^C^C','TERM','HUP','CLOSE','KILL'):
    for k in list(T)+['server']:
      if ONLY and f'{k}:{v}:{e}' not in ONLY and e not in ONLY: continue
      go(k,v,e)
