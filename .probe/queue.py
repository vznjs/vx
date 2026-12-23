# queue.py <vx> <n> [kill]: n vx runs of one 0.1 s uncached task at once in one checkout: total time, idle time between turns, longest wait, CPU of the waiters; kill: a third of the waiting ones are killed or Ctrl-C'd
import os,sys,subprocess,time,tempfile,resource,random
VX,N=sys.argv[1],int(sys.argv[2]); K=len(sys.argv)>3; B=tempfile.mkdtemp(prefix='qu.',dir='/home/user/p'); W=B+'/w'; os.makedirs(W+'/.vx'); os.makedirs(W+'/p'); os.makedirs(B+'/h'); os.makedirs(B+'/t')
env=dict(os.environ,HOME=B+'/h',TMPDIR=B+'/t',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',NO_COLOR='1',VX_HANDED_OFF='1')
open(W+'/.vx/workspace.ts','w').write('export default { plugins: [] }\n'); open(W+'/.gitignore','w').write('.vx/cache\n.vx/tmp\n')
open(W+'/p/vx.config.ts','w').write("export default { tasks: { t: { exec: { command: 'date +%s.%N >> ../../log; sleep 0.1; date +%s.%N >> ../../log' } } } }\n")
subprocess.run('git init -q -b main',shell=True,cwd=W); subprocess.run([VX,'lock'],cwd=W,env=env,capture_output=True)
a=time.time(); subprocess.run([VX,'run','p#t'],cwd=W,env=env,capture_output=True); one=time.time()-a; os.remove(B+'/log')
c0=resource.getrusage(resource.RUSAGE_CHILDREN); a=time.time(); ps=[subprocess.Popen([VX,'run','p#t'],cwd=W,env=env,stdout=-1,stderr=subprocess.STDOUT) for _ in range(N)]; k=0
if K:
    for p in ps[::3]: time.sleep(.2); p.send_signal(random.choice([9,2,15])); k+=1
outs=[(p.communicate(timeout=100)[0],p.returncode) for p in ps]; T=time.time()-a; c1=resource.getrusage(resource.RUSAGE_CHILDREN)
L=[float(x) for x in open(B+'/log')]; gaps=[L[i+1]-L[i] for i in range(1,len(L)-1,2)] if len(L)%2==0 else []; over=any(L[i]<L[i-1] for i in range(1,len(L)))
print(f'n {N} killed {k}: one run alone {one:.2f}s, all {T:.2f}s, {len(L)//2} ran, overlap {over}, gap between turns max {max(gaps or [0]):.2f}s mean {sum(gaps)/max(1,len(gaps)):.2f}s, CPU {c1.ru_utime+c1.ru_stime-c0.ru_utime-c0.ru_stime:.1f}s, codes {sorted(r for _,r in outs)}'); 
