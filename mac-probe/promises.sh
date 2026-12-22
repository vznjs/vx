#!/bin/bash
# promises.sh : ends, signals, streams, retries, timeouts: the whole frame of a plain task against the sandboxed one.
. "$(dirname "$0")/mk.sh"
python3 - <<'P'
import json,subprocess,re,os,collections
C={'kill9':'echo a; kill -9 $$','term':'echo a; kill -TERM $$','segv':'node -e "process.abort()"','childsegv':"sh -c 'kill -SEGV $$'",'n127':'nosuchtool --x','n126':'./notexec','e255':'exit 255','e130':'exit 130','e143':'exit 143','e137':'exit 137','execfail':'exec sh -c "exit 7"','stdin':'cat; echo eof $?','read':'read x || echo rc $?','tty':'test -t 0 || echo n0; test -t 1 || echo n1; test -t 2 || echo n2','devout':'echo x >/dev/stdout; echo y >/dev/stderr; echo z | tee /dev/stderr','devtty':'echo q >/dev/tty || echo notty','order':'for i in 1 2 3 4 5; do echo o$i; echo e$i >&2; done','big':'seq 300000 | tail -c 400000','bigfail':'seq 200000; exit 3','nonl':'printf abc; exit 1','bin':"printf '\\377\\376\\000x\\n'",'cr':"printf '10%%\\r50%%\\r100%%\\n'",'pg':'kill -TERM 0','umask':'umask; ulimit -n; ulimit -c; nice','cwd':'pwd | sed "s#.*/##"; echo $PWD | sed "s#.*/##"; echo ${OLDPWD:-none}','shlvl':'echo $SHLVL; echo $0 | sed "s#.*/##"','fds':'ls /proc/self/fd | wc -l','path':'echo $PATH | tr : "\\n" | grep -c .','envdiff':'env | cut -d= -f1 | sort | tr "\\n" " "','locale':'locale | head -2','subst':'cat <(echo hi) 2>/dev/null || echo nosubst','mem':'node -e "Buffer.alloc(3e8,1);console.log(1)"','stderronly':'echo err >&2; exit 1','silentfail':'false','hup':"trap 'echo hup' HUP; kill -HUP $$; echo after",'pipefail':'set -o pipefail; false | cat; echo $?','localtime':'date +%Z','self':'echo $$ | grep -c .','sema':'node -e "console.log(require(\'os\').cpus().length>0, require(\'os\').availableParallelism())"','fork':'for i in $(seq 200); do true & done; wait; echo ok','user':'id -u; id -g; whoami; hostname | wc -l','mail':'ls /dev | tr "\\n" " "','shm':'touch /dev/shm/x$$ && echo shm; rm -f /dev/shm/x$$','tmpw':'f=$(mktemp) && echo ok >$f && cat $f; echo ${TMPDIR:+set}'}
T={}
for k,c in C.items():
  for b in 'pb':
    e={'command':c}
    if b=='b':e['sandbox']={'allow':{'read':['.']}}
    T[k+b]={'exec':e}
for b in 'pb':
  s={'sandbox':{'allow':{'read':['.'],'write':['c'+b+'/']}}} if b=='b' else {}
  T['retry'+b]={'exec':{'command':f'mkdir -p c{b}; echo x>>c{b}/n; echo try $(wc -l <c{b}/n); [ $(wc -l <c{b}/n) -ge 3 ]','retries':3,**s}}
  T['tmo'+b]={'exec':{'command':'echo start; sleep 9','timeout':'700ms',**({'sandbox':{'allow':{'read':['.']}}} if b=='b' else {})}}
C['retry']=C['tmo']=''
open('a/notexec','w').write('x');os.makedirs('a/cb',exist_ok=True)
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}));r=subprocess.run(['vx','lock'],capture_output=True,text=True);print(r.stdout[-300:],r.stderr[-300:])
def go(k,b):
  r=subprocess.run(['vx','run',f'a#{k}{b}','--output-logs','full'],capture_output=True,errors='replace',stdin=subprocess.DEVNULL,text=True)
  o=(r.stdout+r.stderr);o=re.sub(r'\n\s+Summary[\s\S]*?time +\S+','',o);o=re.sub(r'\d+(\.\d+)?m?s\b','T',o).replace(f'a#{k}{b}','TASK').replace('c'+b+'/','c/').replace('mkdir -p c'+b,'mkdir -p c')
  return r.returncode,o.strip()
d=0
for k in C:
  p,q=go(k,'p'),go(k,'b')
  if p!=q:
    d+=1;print('##',k,p[0],q[0]);A,B=p[1].split('\n'),q[1].split('\n')
    for l in [x for x in A if x not in B][:5]:print('  -',l[:330])
    for l in [x for x in B if x not in A][:5]:print('  +',l[:330])
print(len(C),'shapes,',d,'differ')
P
