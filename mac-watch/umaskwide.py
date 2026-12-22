#!/usr/bin/env python3
"""umaskwide.py <vx checkout> <rounds>: many builds restored side by side while others run; any folder or file that comes out writable by everyone, any task started with umask 0. Also the size vx records for a build against the disk's."""
import os,sys,json,subprocess,tempfile,shutil,re
SRC,N=sys.argv[1],int(sys.argv[2]); B=os.path.realpath(tempfile.mkdtemp(prefix='uw')); W=B+'/ws'; os.umask(0o022)
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME=B+'/h'); [E.pop(k,0) for k in('CI','GITHUB_ACTIONS','BUN_OPTIONS','NODE_ENV')]
VX=f'bun {SRC}/packages/vx/src/bin.ts '
def sh(c): return subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
def w(p,s): p=W+'/'+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
os.makedirs(W); os.makedirs(B+'/h'); sh(f'git init -q; mkdir -p node_modules/@vzn; ln -s {SRC}/packages/vx node_modules/@vzn/vx')
w('package.json','{"name":"r"}'); w('.vx/workspace.ts','export default {}'); w('.gitignore','node_modules\n.vx/cache\ndist\n')
P=60
for i in range(P):
  w(f'p/{i}/package.json','{"name":"p%d"}'%i); w(f'p/{i}/src/a','0')
  w(f'p/{i}/vx.config.mjs','export default '+json.dumps({'tasks':{'build':{'exec':{'command':'mkdir -p dist; umask > dist/umask; for a in 1 2 3 4 5 6 7 8 9; do mkdir -p dist/$a/x/y dist/$a/z; echo $a > dist/$a/x/y/f; echo $a > dist/$a/z/g; done; cat src/a > dist/a'},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True}}}))
sh('git add -A; git -c user.name=a -c user.email=b commit -qm 0'); l=sh(VX+'lock'); assert l.returncode==0,l.stdout+l.stderr
sh(VX+'run build --all'); wide=tasks0=rounds=0; ex=[]
for r in range(N):
  for i in range(P):
    if i%3==r%3: w(f'p/{i}/src/a',str(r))
    shutil.rmtree(f'{W}/p/{i}/dist',ignore_errors=True)
  o=sh(VX+'run build --all'); 
  if o.returncode: print(o.stdout[-500:]); break
  bad=0
  for i in range(P):
    if open(f'{W}/p/{i}/dist/umask').read().strip() not in('0022','022'): tasks0+=1
    for d,ds,fs in os.walk(f'{W}/p/{i}/dist'):
      for x in [d]+[d+'/'+f for f in fs]:
        m=os.lstat(x).st_mode&0o777
        if m&0o022: bad+=1; ex.append((oct(m),x[len(W):]))
  wide+=bad; rounds+=bad>0
print(f'{N} runs, {P} builds each: entries writable by others {wide}, in {rounds} runs; tasks started with another umask {tasks0}',ex[:6])
w('p/0/vx.config.mjs','export default '+json.dumps({'tasks':{'big':{'exec':{'command':'mkdir -p dist; for i in 1 2 3 4 5 6 7 8; do dd if=/dev/urandom of=dist/$i bs=1048576 count=10 2>/dev/null; done'},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True}}})); sh(VX+'lock'); sh(VX+'run p/0#big')
print('80 MB saved; vx info says',re.findall(r'cache entries.*',sh(VX+'info').stdout),'clean --dry',sh(VX+'cache clean --max-size 20MB --dry --format json').stdout[:300])
