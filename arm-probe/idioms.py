#!/usr/bin/env python3
"""Shell idioms, each as a plain task and as a sandboxed one: same exit, same output, how long."""
import os,json,subprocess,tempfile,shutil,re,time
E={k:v for k,v in os.environ.items() if 'proxy' not in k.lower()}; E.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
B=lambda s:"bash -c '"+s+"'"
C=[
"trap 'kill 0' EXIT; sleep 30 & echo a",
"trap 'trap - TERM; kill 0' EXIT; sleep 30 & echo a",
"trap 'trap \"\" TERM; kill 0; wait; echo cleaned' EXIT; sleep 30 & echo a",
B('trap "trap - TERM && kill -- -$$" EXIT; sleep 30 & echo a'),
B('trap "kill 0" INT TERM; sleep 30 & echo a; kill %1; wait; echo b'),
B('set -m; sleep 30 & kill -- -$!; wait; echo $?'),
B('set -m; (sleep 30; echo x) & P=$!; sleep .2; kill -INT -$P; wait $P; echo $?'),
B('trap "echo got; exit 7" TERM; kill -TERM $$; echo no'),
B('kill -INT $$; echo no'),B('kill -KILL $$; echo no'),B('kill -SEGV $$'),B('kill -QUIT 0; echo no'),B('kill -HUP 0; echo no'),B('kill -INT 0; echo no'),B('kill -TERM 0; echo no'),B('kill -KILL 0; echo no'),
B('kill -TERM $PPID; sleep .5; echo alive'),B('kill -INT $PPID; sleep .5; echo alive'),B('kill -KILL $PPID; sleep .5; echo alive'),B('kill -HUP $PPID; sleep .5; echo alive'),B('kill -STOP $$ & sleep .1; echo s'),
'(kill -TERM $PPID; sleep .4; echo alive)','sh -c "kill -TERM 0"; echo after',"sh -c 'trap \"\" TERM; kill 0; echo in'; echo after",
'timeout 1 sleep 9; echo $?','timeout -s KILL 1 sleep 9; echo $?','timeout -k 1 1 sh -c "trap : TERM; sleep 9; sleep 9"; echo $?','timeout --foreground 1 sleep 9; echo $?',
'setsid sh -c "sleep .3; echo late"; echo x','setsid -w sh -c "kill 0"; echo $?','setsid -f sh -c "sleep .3; echo late"; sleep .6; echo x',
'nohup sh -c "echo n" 2>&1; echo $?',B('coproc cat; echo hi >&${COPROC[1]}; read -u ${COPROC[0]} l; echo $l'),B('cat <(echo p) <(echo q); echo z | tee >(cat >&2) >/dev/null; sleep .1'),
B('ulimit -t 1; while :; do :; done'),B('ulimit -a | grep -v pending'),B('ulimit -f 1; head -c 9999 /dev/zero >big; echo $?; rm -f big'),B('ulimit -u; ulimit -n 20; for i in 1 2 3; do cat f; done'),
'yes | head -1; echo $?',B('set -o pipefail; yes | head -1; echo $?'),'sh -c "exit 200"; exit 130',B('exec -a foo sleep .1; echo'),'exec sh -c "echo e; exit 4"','umask; tty; echo ${-}','read x; echo "[$x] $?"','cat; echo c','cat /dev/tty 2>/dev/null; echo $?','stty size 2>/dev/null; echo $?','script -qec "echo t; tty" /dev/null; echo $?','python3 -c "import pty;print(pty.spawn([\'sh\',\'-c\',\'test -t 0 && echo tty\']))"',
'python3 -c "import os;print(os.getpgrp()==os.getpid(),os.getsid(0)==os.getpid(),os.nice(0),sorted(os.sched_getaffinity(0)))"','nice -n 5 nice; ionice 2>/dev/null; chrt -p $$ 2>/dev/null | sed "s/pid [0-9]*//"',
'python3 -c "import signal;print([s.name for s in signal.Signals if signal.getsignal(s)==signal.SIG_IGN], signal.pthread_sigmask(signal.SIG_BLOCK,[]))"','grep -E "^(Sig(Ign|Blk)|ShdPnd|NoNewPrivs|Threads|CoreDumping|THP|Cpus)" /proc/self/status','cat /proc/self/oom_score_adj /proc/self/coredump_filter /proc/self/timerslack_ns','sort -n /proc/self/limits | tail -20',
'cat /proc/self/cgroup','ls /proc/self/fd | wc -l','gcc -fsanitize=address -g l.c -o /tmp/la$$ && /tmp/la$$; echo $?','gcc -fsanitize=leak -g l.c -o /tmp/lb$$ && /tmp/lb$$; echo $?','gcc -fsanitize=thread -g l.c -o /tmp/lc$$ && /tmp/lc$$; echo $?','gcc -fsanitize=undefined -g l.c -o /tmp/ld$$ && /tmp/ld$$; echo $?','strace -o /dev/null cat f; echo $?','strace -f -e trace=openat cat f 2>&1 | grep -c openat','gdb -batch -ex run -ex bt --args cat f 2>&1 | tail -1',
'mkfifo q; (echo v >q &); cat q; rm q','date +%Z; TZ=Asia/Tokyo date +%Z; locale 2>/dev/null | head -2','hostname; id -un; whoami; logname 2>/dev/null; echo $?','df . | tail -1 | wc -w; stat -f -c %T .','free >/dev/null; echo $?; uptime >/dev/null; echo $?; ps -e | wc -l | sed "s/.*/n/"','getconf ARG_MAX; getconf OPEN_MAX; getconf PATH_MAX .; nproc','flock f echo l; flock -n f flock -n f echo l2; echo $?','perl -e "print getppid()>0, qq(\\n); \\$SIG{ALRM}=sub{print qq(al\\n);exit 3}; alarm 1; sleep 5"','sleep 0.2 & jobs -l | wc -l; wait; echo $?','sleep infinity & kill $!; wait $!; echo $?','echo >&2 err; echo out; echo err2 >&2','printf "no newline"','head -c 300000 /dev/zero | tr "\\0" x | md5sum','(sleep .3; echo bg) & echo fg','(sleep 2; echo bg) >/dev/null 2>&1 & echo fg','sh -c "sleep 3 & disown 2>/dev/null; echo q"',
]
w=tempfile.mkdtemp(prefix='idi',dir='/var/tmp'); sh=lambda x,t=90: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=t)
sh('git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; ln -s /home/runner/vxsrc/packages/vx /home/runner/vxsrc/packages/vx-sandbox node_modules/@vzn/; echo hello >p/f')
open(w+'/p/l.c','w').write('#include <stdlib.h>\n#include <stdio.h>\nint main(){volatile char*p=malloc(77);p[0]=1;p=0;puts("ran");return 0;}\n')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
T={}
for i,c in enumerate(C):
  T[f'p{i}']={'exec':{'command':c}}; T[f's{i}']={'exec':{'command':c,'sandbox':{'allow':{'read':['.','/tmp/'],'write':['./','/tmp/']}}}}
open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); r=sh('vx lock')
if r.returncode: print(r.stdout+r.stderr); raise SystemExit
def one(n):
  t=time.time()
  try: r=sh(f'timeout 20 vx run p/p#{n} 2>&1 </dev/null',30) if 0 else sh(f'timeout 20 vx run p#{n} 2>&1 </dev/null',30)
  except subprocess.TimeoutExpired: return 'HANG','',99
  o=r.stdout; m=re.search(r'└─.*?(success.*|failed.*|aborted.*)',o); b=re.search(r'┌─[^\n]*\n(.*?)(?=├─|└─)',o,re.S)
  return (m.group(1) if m else 'rc%d '%r.returncode+o[-200:]),(b.group(1) if b else ''),time.time()-t
if os.environ.get('SHOW'): print(sh('vx run p#s1 2>&1').stdout, sh('vx run p#p6').stdout, one('p6'))
n=lambda s: re.sub(r'\[vx\] exit.*','',s) if 0 else re.sub(r'/tmp/l\w+|==\d+==|\b\d{3,}\b|0x\w+|pid=?\s*\d+','#',s)
C=C[:int(os.environ.get('FIRST','999'))]
d=0
for i,c in enumerate(C):
  a,b=one(f'p{i}'),one(f's{i}')
  if re.sub(r'\(.*?ms\) |\(\d.*?s\) ','',a[0])!=re.sub(r'\(.*?ms\) |\(\d.*?s\) ','',b[0]) or n(a[1])!=n(b[1]) or abs(a[2]-b[2])>1.5:
    d+=1; print(f'## {c[:120]}\n  plain: {a[0][:120]} {a[2]:.1f}s | {a[1][:260]!r}\n  boxed: {b[0][:160]} {b[2]:.1f}s | {b[1][:260]!r}',flush=True)
print('checked',len(C),'differ',d); shutil.rmtree(w,ignore_errors=True)
