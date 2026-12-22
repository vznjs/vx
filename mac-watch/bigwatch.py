#!/usr/bin/env python3
"""bigwatch.py <vx checkout>: vx watch where a Mac's file events differ from Linux's: 6,000 files at once, a branch switch over 3,000, saves in folders made a moment ago, saves by many programs at once, an open file kept being written, a workspace reached through a link, idle for a while, a dev server's restart, CPU while idle."""
import os,sys,json,subprocess,tempfile,time,signal
SRC=sys.argv[1]; B=tempfile.mkdtemp(prefix='bw'); real=os.path.realpath(B); W=B+'/ws'
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME=real+'/h'); [E.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV')]
VX=f'bun {SRC}/packages/vx/src/bin.ts '
def sh(c,cwd=None): return subprocess.run(c,shell=True,cwd=cwd or W,env=E,capture_output=True,text=True)
def w(p,s): p=W+'/'+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
os.makedirs(W); os.makedirs(real+'/h'); sh(f'git init -q -b main; git config user.email a@b; git config user.name t; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx')
w('.gitignore','node_modules\n.vx/cache\n.vx/tmp\ndist\n'); w('package.json','{"name":"r"}'); w('.vx/workspace.ts','export default {}'); w('p/package.json','{"name":"p"}'); w('p/src/a','0')
w('p/vx.config.mjs','export default '+json.dumps({'tasks':{'build':{'exec':{'command':'mkdir -p dist; find src -type f | xargs cat | LC_ALL=C sort | cksum > dist/o'},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True},'dev':{'exec':{'command':'echo $$ >> ../pids; echo ready; sleep 9999','persistent':{'readyWhen':'ready'}},'inputs':{'files':['src/**']}}}}))
w('.gitignore','node_modules\n.vx/cache\n.vx/tmp\ndist\npids\n'); sh('git add -A; git commit -qm 0'); l=sh(VX+'lock'); assert l.returncode==0,l.stdout+l.stderr
sh('git add -A; git commit -qm 1; git checkout -qb many; mkdir p/src/m; for i in $(seq 3000); do echo $i > p/src/m/$i; done; git add -A; git commit -qm m; git checkout -q main')
def ok():
  w_=sh('find src -type f | xargs cat | LC_ALL=C sort | cksum',W+'/p').stdout
  try: return open(W+'/p/dist/o').read()==w_
  except OSError: return False
def wait(name,t=40):
  s=time.time()
  while time.time()-s<t:
    if ok(): print(f'{name}: right after {time.time()-s:.2f}s',flush=True); return
    time.sleep(.05)
  print(f'{name}: STALE after {t}s\n',open(B+'/log').read()[-800:],flush=True)
def start(task,cwd=None): 
  p=subprocess.Popen('exec '+VX+'watch '+task,shell=True,cwd=cwd or W,env=E,stdout=open(B+'/log','w'),stderr=subprocess.STDOUT)
  s=time.time()
  while 'watching' not in open(B+'/log').read() and time.time()-s<30: time.sleep(.1)
  return p
def cpu(p): 
  t=sh(f'ps -o time= -p {p.pid}').stdout.strip().replace('-',':').split(':'); return sum(float(x)*60**i for i,x in enumerate(t[::-1]))
for where in('real','link'):
  d=W
  if where=='link': os.symlink(real+'/ws',real+'/lnk'); d=real+'/lnk'
  P=start('p#build',d); print('##',where); wait('start')
  [w(f'p/src/n{i%60}/{i}',f'{i}') for i in range(6000)]; wait('6000 new files')
  sh('git stash -qu; git checkout -q many'); wait('switch to 3000 more'); sh('git checkout -q main; git stash pop -q'); wait('back')
  sh('rm -r p/src/n*'); wait('6000 deleted')
  for i in range(8): w(f'p/src/q/w{i}/e/r/f',str(time.time()))
  wait('new deep folders'); time.sleep(1); w('p/src/q/w3/e/r/f','x'); wait('save in one of them')
  sh('for i in $(seq 40); do (for j in $(seq 20); do echo $i$j > p/src/par$((i%7)); done) & done; wait'); wait('40 writers at once')
  h=open(W+'/p/src/open','w'); 
  for i in range(30): h.write(f'{i}\n'); h.flush(); time.sleep(.1)
  wait('file held open and written'); h.write('end\n'); h.close(); wait('closed')
  c=cpu(P); time.sleep(20); print('cpu while idle 20s:',round(cpu(P)-c,2),'s'); w('p/src/a',str(time.time())); wait('after idle')
  sh('mv p/src p/src2; sleep 0.5; mv p/src2 p/src; echo back > p/src/a'); wait('src moved away and back')
  sh('mv p/src/q p/src/q2; echo z > p/src/q2/w1/e/r/f'); wait('folder renamed and saved in'); time.sleep(1); w('p/src/q2/w1/e/r/f','late'); wait('later save in it')
  P.send_signal(2); print('exit',P.wait(20)); sh('git stash -qu; git stash drop -q')
P=start('p#dev'); time.sleep(1)
for i in range(5): w('p/src/a',f'd{i}'); time.sleep(1.5)
pids=open(W+'/pids').read().split(); alive=[x for x in pids if sh('kill -0 '+x).returncode==0]; print('dev server starts',len(pids),'alive',len(alive)); P.send_signal(2); print('exit',P.wait(20)); time.sleep(.5); print('alive after',[x for x in pids if sh('kill -0 '+x).returncode==0])
