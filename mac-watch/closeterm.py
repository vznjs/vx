#!/usr/bin/env python3
"""closeterm.py <vx checkout>: the terminal window is closed while vx run / vx watch is on screen; how vx was started: typed in zsh or bash, as the window's only program, from a script in the shell, from npm run, in the background."""
import os,sys,json,subprocess,tempfile,pty,select,time,shutil,signal
SRC=sys.argv[1]; B=os.path.realpath(tempfile.mkdtemp(prefix='ct')); W=B+'/ws'; M=str(80000+os.getpid()%9000)
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',HOME=B+'/h',TERM='xterm-256color',PS1='$ '); [E.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV','NO_COLOR')]
os.makedirs(W+'/.vx'); os.makedirs(W+'/p/src'); os.makedirs(B+'/h')
def w(p,s,x=0): open(W+'/'+p,'w').write(s); os.chmod(W+'/'+p,0o755 if x else 0o644)
def sh(c): return subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
sh(f'git init -q; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx')
w('vx',f'#!/bin/sh\nexec bun {SRC}/packages/vx/src/bin.ts "$@"\n',1); w('scr.sh','#!/bin/sh\n./vx "$@"\necho after\n',1)
w('.gitignore','node_modules\n.vx/cache\n.vx/tmp\nvx\n*.sh\n'); w('package.json',json.dumps({'name':'r','scripts':{'run1':'./vx run p#t','watch1':'./vx watch p#t'}})); w('p/package.json','{"name":"p"}'); w('.vx/workspace.ts','export default {}'); w('p/src/a','0')
w('p/vx.config.mjs','export default '+json.dumps({'tasks':{'t':{'exec':{'command':f'sleep {M}'},'inputs':{'files':['src/**']}},'dev':{'exec':{'command':f'echo ready; sleep {M}','persistent':{'readyWhen':'ready'}},'inputs':{'files':['src/**']}}}}))
sh('git add -A; git -c user.name=a -c user.email=b commit -qm 0'); l=sh('./vx lock'); assert l.returncode==0,l.stdout+l.stderr
def ps(pat): return [x.strip()[:90] for x in subprocess.run(['ps','-A','-o','pid=,command='],capture_output=True,text=True).stdout.split('\n') if pat in x and 'closeterm' not in x]
def alive(): return ps('sleep '+M)
def vxs(): return [x for x in ps('src/bin.ts') if ' run ' in x or ' watch ' in x]
def go(lbl,argv,typed):
  pid,m=pty.fork()
  if pid==0: os.chdir(W); os.environ.clear(); os.environ.update(E); os.execvp(argv[0],argv)
  def rd(t):
    e=time.time()+t
    while time.time()<e:
      if select.select([m],[],[],.05)[0]:
        try: os.read(m,65536)
        except OSError: return
  if typed: rd(1); os.write(m,typed.encode()+b'\n')
  e=time.time()+20
  while not alive() and time.time()<e: rd(.1)
  if not alive(): print(lbl,'NEVER STARTED'); os.close(m); return
  rd(.7); os.close(m); t=time.time()
  while (vxs() or alive()) and time.time()-t<12:
    time.sleep(.1)
    try: os.waitpid(pid,os.WNOHANG)
    except ChildProcessError: pass
  print(f'{lbl:34} {"gone in %.1fs"%(time.time()-t) if not(vxs() or alive()) else "STILL UP after 12s"} vx {vxs()} task {alive()}',flush=True)
  for x in vxs()+alive():
    try: os.kill(int(x.split()[0]),9)
    except ProcessLookupError: pass
  time.sleep(.5)
SH=[(n,a) for n,a in(('zsh',['zsh','-f','-i']),('bash',['bash','--norc','-i'])) if shutil.which(n)]
for v,t in(('run','p#t'),('watch','p#t'),('run','p#dev'),('watch','p#dev')):
  go(f'{v} {t} only program',['./vx',v,t],None)
  for n,a in SH:
    go(f'{v} {t} typed in {n}',a,f'./vx {v} {t}'); 
    if t=='p#t': go(f'{v} {t} script in {n}',a,f'./scr.sh {v} {t}'); go(f'{v} {t} npm run in {n}',a,f'npm run {v}1'); go(f'{v} {t} & in {n}',a,f'./vx {v} {t} > /dev/null 2>&1 &')
