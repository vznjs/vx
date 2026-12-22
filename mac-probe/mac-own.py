#!/usr/bin/env python3
"""mac-own.py <vx checkout>: may a task read back what its write grant covers? grant form x (made in this task | there before) x way of reading; plus a hung `ls` of the workspace root looked at."""
import os,json,subprocess,tempfile,sys,shutil
SRC=sys.argv[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); [E.pop(k,None) for k in('CI','GITHUB_ACTIONS')]
w=os.path.realpath(tempfile.mkdtemp(prefix='mo',dir='/var/tmp'))
def sh(x,t=25):
  p=subprocess.Popen(x,shell=True,cwd=w,env=E,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
  try: return p.communicate(timeout=t)[0],p.returncode
  except subprocess.TimeoutExpired:
    print('HUNG',x); print(subprocess.run('ps -Ao pid,ppid,pgid,stat,command | grep -v "ps -Ao\\|/System\\|/usr/libexec" | tail -25 | cut -c1-200; P=$(pgrep -f "bin.ts run" | head -1); command -v sample >/dev/null && sample $P 1 2>/dev/null | head -60',shell=True,capture_output=True,text=True).stdout[:7000],flush=True); subprocess.run(['pkill','-9','-f',w]); p.kill(); return 'HUNG',99
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p/src; echo node_modules >.gitignore; echo i>p/src/in; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}'); open(w+'/package.json','w').write('{"private":true}')
G={'o/':['o/'],'o/**':['o/**'],'o/*.txt':['o/*.txt'],'o/a.txt':['o/a.txt'],'.':['.']}
R={'cat':'cat o/a.txt','ls':'ls o','node readdir':"node -p \"require('fs').readdirSync('o').length\"",'rm -r':'rm -rf o/s','append':'echo 2 >>o/a.txt; cat o/a.txt','cp':'cp o/a.txt $TMPDIR/x; cat $TMPDIR/x','stat':'test -f o/a.txt && echo y'}
T={};N={}
for g,(gn,gl) in enumerate(G.items()):
  for r,(rn,c) in enumerate(R.items()):
    for m in (0,1):
      T[f't{g}{r}{m}']={'exec':{'command':('mkdir -p o; echo 1 >o/a.txt; ' if m else '')+c+'; e=$?; sleep .5; exit $e','sandbox':{'allow':{'read':['src/','package.json'],'write':gl}}}}; N[f't{g}{r}{m}']=(gn,rn,'made now' if m else 'there before')
T['root']={'exec':{'command':'ls ../; sleep .4','sandbox':{'allow':{'read':['.']}}}}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); o,c=sh('vx lock'); print('locked' if c==0 else o[-900:],flush=True)
for t,n in N.items():
  sh('rm -rf p/o; mkdir -p p/o/s; echo 0 >p/o/a.txt; echo 1 >p/o/s/k.txt'); o,c=sh(f'vx run p#{t} --output-logs full')
  if c: print('FAIL',n,'|',' / '.join(l.strip() for l in o.split('\n') if 'deny' in l or 'fix:' in l or 'not permitted' in l or 'enied' in l)[:330],flush=True)
print('done',len(N)); o,c=sh('vx run p#root --output-logs full'); print('root listing rc',c,o[:900])
shutil.rmtree(w,ignore_errors=True)
