#!/usr/bin/env python3
"""servergraph.py SEED...: random graphs of libraries, servers and cached tests under `vx watch`.
A server reads its source, its library's output and the answer of the server it depends on once, at boot (after 0 to 1 s), and answers with that (file `ans`, removed when it stops). Tests are cached and save the answers of their servers.
Servers are named, named through a group, or not named. Edits (also undone, also during a boot or a test) for 5 rounds.
Not named: after quiet every test must show the newest code. Always: after the watch ended, `vx run test` must be right (WRONG RUN = a wrong save). Also said: a watch that ends or hangs. NAMED=0|1 fixes the choice. STRICT=1: a named server too must be right in the watch. FAIL=1: a save may hold broken code: the library's build and the test fail on it, a server dies at boot (or prints nothing and hangs for a while); every round ends with good code. POLL=1. WARM=1: every test is in the cache as the watch starts, so no server is needed until a save."""
import sys,os,random,subprocess,time,shutil,signal
from concurrent.futures import ThreadPoolExecutor as X
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
def one(seed):
    R=random.Random(seed); D=os.environ.get('SGDIR','/home/user/sg')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
    def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
    def rd(p):
        try: return open(f'{W}/{p}').read()
        except OSError: return None
    sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
    nl,ns,nt=R.randint(1,2),R.randint(1,3),R.randint(1,3); libs=[f'l{i}' for i in range(nl)]; srvs=[f's{i}' for i in range(ns)]; tests=[f't{i}' for i in range(nt)]
    sd={s:(R.choice(libs+[None]),R.choice(srvs[:i]+[None])) for i,s in enumerate(srvs)}; td={t:sorted(R.sample(srvs,R.randint(1,ns))) for t in tests}
    how=R.choice(['no','no','named','some','group']) if 'NAMED' not in os.environ else ['no',R.choice(['named','some','group'])][int(os.environ['NAMED'])]
    w('.vx/workspace.ts','export default {}\n'); w('.gitignore','node_modules\nout.txt\nans\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('package.json','{"name":"root","workspaces":["*"]}')
    for l in libs: w(f'{l}/package.json','{"name":"%s"}'%l); w(f'{l}/src/a',f'{l}0\n'); w(f'{l}/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, exec: { command: 'grep -qs bad src/a && exit 1; x=$(cat src/a); sleep %s; echo \"$x\" > out.txt' } } } }\n"%R.choice([0,.3,1]))
    for s in srvs:
        l,o=sd[s]; w(f'{s}/package.json','{"name":"%s"}'%s); w(f'{s}/src/a',f'{s}0\n')
        w(f'{s}/run.sh',f"""x="$(cat src/a {f'../{l}/out.txt' if l else ''} {f'../{o}/ans' if o else ''})"
grep -qs bad src/a && {{ sleep .3; {'echo boom; exit 1' if R.random()<.7 else 'exec sleep 1000'}; }}
trap 'rm -f ans; exit 0' TERM INT
sleep {R.choice([0,.3,1])}; echo "$x" > ans; echo ready
while :; do sleep .05; done
"""); dep=[f"'{l}#build'"] if l else []; dep+=[f"'{o}#dev'"] if o else []
        w(f'{s}/vx.config.ts',"export default { tasks: { dev: { dependsOn: ["+','.join(dep)+"], inputs: { files: ['src/**','run.sh'] }, exec: { command: 'exec bash run.sh', persistent: { readyWhen: 'ready' } } } } }\n")
    for t in tests:
        w(f'{t}/package.json','{"name":"%s"}'%t); w(f'{t}/src/a',f'{t}0\n')
        w(f'{t}/vx.config.ts',"export default { tasks: { test: { dependsOn: ["+','.join(f"'{s}#dev'" for s in td[t])+"], cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, exec: { command: 'grep -qs bad src/a && exit 1; x=$(cat src/a "+' '.join(f'../{s}/ans' for s in td[t])+") || exit 1; sleep "+str(R.choice([0,.4,1.2]))+"; echo \"$x\" > out.txt' } } } }\n")
    named=srvs if how in('named','group') else [R.choice(srvs)] if how=='some' else []
    if how=='group': w('vx.config.ts',"export default { tasks: { up: { dependsOn: ["+','.join(f"'{s}#dev'" for s in srvs)+"] } } }\n")
    sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock')
    if r.returncode: print(seed,'LOCK',r.stdout+r.stderr); return
    sh('git add -A; git commit -qm a')
    def ans(s): l,o=sd[s]; return rd(f'{s}/src/a')+(rd(f'{l}/src/a') if l else '')+(ans(o) if o else '')
    def bad(): return [(t,rd(f'{t}/out.txt'),rd(f'{t}/src/a')+''.join(ans(s) for s in td[t])) for t in tests if rd(f'{t}/out.txt')!=rd(f'{t}/src/a')+''.join(ans(s) for s in td[t])]
    sel='test --all' if how in('no',) else 'test '+('up' if how=='group' else ' '.join(f'{s}#dev' for s in named))+' --all'
    if os.environ.get('WARM'): sh(f'bun {VX} run test --all')
    tag=f'{seed} named={how} servers={sd} tests={td}'
    P=subprocess.Popen(f'exec bun {VX} watch {sel} {"--poll" if os.environ.get("POLL") else ""}',shell=True,cwd=W,env=E,stdout=open(D+'/log','w'),stderr=subprocess.STDOUT); time.sleep(R.random()*5); n=0; res=[]
    try:
        for rnd in range(5):
            steps=[]
            for _ in range(R.randint(1,3)):
                n+=1; f=R.choice(libs+srvs+srvs+tests)+'/src/a'; old=rd(f); bd=os.environ.get('FAIL') and R.random()<.5; w(f,f'{"bad" if bd else "v"}{n}\n'); g=R.choice([0,.2,.6,1.5]); time.sleep(g); steps+=[f,g]
                if R.random()<.3: w(f,old); steps.append('undone')
            for f in libs+srvs+tests:
                if 'bad' in rd(f+'/src/a'): time.sleep(R.choice([0,.5,3])); n+=1; w(f+'/src/a',f'v{n}\n'); steps+=[f+' fixed']
            lg=-1; q=time.time()
            while time.time()-q<45:
                a=os.path.getsize(D+'/log'); 
                if a==lg: break
                lg=a; time.sleep(4.5)
            if P.poll() is not None: res.append(('WATCH ENDED',P.returncode,steps)); break
            if (how=='no' or os.environ.get('STRICT')) and bad(): res.append(('WRONG WATCH',rnd,steps,bad())); break
    finally:
        P.send_signal(signal.SIGTERM)
        try: P.wait(20)
        except Exception: P.kill(); res.append('NOSTOP')
    if [s for s in srvs if rd(f'{s}/ans')]: res.append('SERVER LEFT')
    r=sh(f'timeout -k 3 60 bun {VX} run test --all')
    if r.returncode or bad(): res.append(('WRONG RUN',r.returncode,bad()))
    print(tag if res else f'{seed} {how}',res or 'ok',flush=True)
with X(int(os.environ.get('JOBS','4'))) as e: list(e.map(one,map(int,sys.argv[1:])))
