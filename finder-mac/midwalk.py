#!/usr/bin/env python3
"""midwalk.py SEED...: `vx watch` over two packages; `build` of each lists its inputs' contents into out.txt, beside slow tests (1 to 3 s) and, on odd seeds, a dev server.
Files of every kind (tracked, new, ignored but named as an input, root file named by workspaceFiles, tracked and ignored) are edited, made, deleted, renamed and put back at random moments: during the first run, in cycles and idle.
After 5 rounds each followed by quiet, every out.txt must equal its inputs. Prints WRONG with the round's steps. KINDS=tracked,new,ignored,root picks file kinds; POLL=1. BOOT=3: the servers of odd seeds take 3 s to start. SBX=1: tasks sandboxed. RUN=1: no watch; the edits land during a `vx run`, then a second `vx run` must leave every output right (a stale hit shows here)."""
import sys,os,random,subprocess,time,shutil,signal,glob
from concurrent.futures import ThreadPoolExecutor as E
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'; KINDS=os.environ.get('KINDS','tracked,new,ignored,igdir,root,uncached').split(',')
ENVB=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
def one(seed):
    R=random.Random(seed); D=os.environ.get('MWDIR','/home/user/mw')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); ENV=dict(ENVB,HOME=D+'/h')
    def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
    sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=ENV,capture_output=True,text=True)
    w('.vx/workspace.ts',"import { sandbox } from '"+os.path.dirname(VX)+"/../../vx-sandbox/src/index.ts'\nexport default { plugins: [sandbox()] }\n" if os.environ.get('SBX') else 'export default {}\n'); w('.gitignore','node_modules\nout.txt\nraw.txt\n.env.local\nlocal/\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('shared.txt','s0\n')
    LS=lambda ds: "(find "+ds+" -type f 2>/dev/null | LC_ALL=C sort | while read -r f; do echo \"$f $(cat $f 2>/dev/null)\"; done)"
    for p in 'ab':
        w(f'packages/{p}/package.json','{"name":"%s"}'%p); w(f'packages/{p}/src/0','0\n'); w(f'packages/{p}/src/1','1\n'); w(f'packages/{p}/.env.local','e0\n'); w(f'packages/{p}/local/cfg','c0\n')
        slow=R.choice([1,2,3])
        dev=", dev: { exec: { command: 'sleep "+os.environ.get('BOOT','0')+"; echo ready; exec sleep 1000', persistent: { readyWhen: 'ready' } } }" if seed%2 else ''
        unc=", raw: { exec: { command: '"+LS('src').replace("'","\\'")+" > raw.txt' } }" if 'uncached' in KINDS else ''
        w(f'packages/{p}/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**','.env.local','local/**'], workspaceFiles: ['shared.txt'] }, outputs: { files: ['out.txt'] }, exec: { command: '"+LS('src local .env.local ../../shared.txt')+" > out.txt' } }, test: { cache: true, inputs: { files: ['src/0'] }, outputs: { files: [] }, exec: { command: 'sleep "+str(slow)+"' } }"+unc+dev+" } }\n")
    if os.environ.get('SBX'):
        for p in 'ab':
            f=f'{W}/packages/{p}/vx.config.ts'; t=open(f).read()
            for n in ('build','test','raw'): 
                i=t.find(n+': {'); 
                if i>=0: j=t.index("exec: { command:",i); t=t[:j]+"exec: { sandbox: { allow: { read: ['.','src','local','.env.local','../../shared.txt'], write: "+{'build':"['out.txt']",'raw':"['raw.txt']",'test':'[]'}[n]+" } }, command:"+t[j+len("exec: { command:"):]
            open(f,'w').write(t)
    sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock'); 
    if r.returncode: return print(seed,'LOCK',r.stdout+r.stderr)
    sh('git add -A; git commit -qm a')
    RUN=os.environ.get('RUN'); CMD=f"exec bun {VX} run build test {'raw' if 'uncached' in KINDS else ''} --all"
    P=None if RUN else subprocess.Popen(f"exec bun {VX} watch build test {'raw' if 'uncached' in KINDS else ''} {'dev' if seed%2 else ''} --all {'--poll' if os.environ.get('POLL') else ''}",shell=True,cwd=W,env=ENV,stdout=open(D+'/log','w'),stderr=subprocess.STDOUT)
    n=0; out=[]
    def want(ds,p): return subprocess.run(LS(ds),shell=True,cwd=f'{W}/packages/{p}',capture_output=True,text=True).stdout
    def bad():
        b=[]
        for p in 'ab':
            for f,ds in [('out.txt','src local .env.local ../../shared.txt')]+([('raw.txt','src')] if 'uncached' in KINDS else []):
                try: g=open(f'{W}/packages/{p}/{f}').read()
                except OSError: g=None
                if g!=want(ds,p): b.append(f'{p}/{f}')
        return b
    for rnd in range(5):
        steps=[]; t0=time.time()
        if RUN: first=subprocess.Popen(CMD,shell=True,cwd=W,env=ENV,stdout=open(D+'/log','a'),stderr=subprocess.STDOUT); time.sleep(R.random()*1.5)
        if rnd==0 and not RUN: time.sleep(R.random()*2.5)
        for _ in range(R.randint(1,4)):
            p=R.choice('ab'); k=R.choice([x for x in KINDS if x!='uncached']); n+=1; q=f'packages/{p}/'
            if k=='tracked': f=q+'src/'+R.choice('01')
            elif k=='new': f=q+f'src/n{R.randint(0,2)}'
            elif k=='ignored': f=q+'.env.local'
            elif k=='igdir': f=q+'local/'+R.choice(['cfg','x','sub/y'])
            else: f='shared.txt'
            F=f'{W}/{f}'; op=R.choice(['edit','edit','edit','rm','atomic','undo'])
            if op=='rm' and not os.path.exists(F): op='edit'
            if op=='edit': w(f,f'v{n}\n')
            elif op=='rm': os.remove(F)
            elif op=='atomic': os.makedirs(os.path.dirname(F),exist_ok=True); open(F+'~','w').write(f'v{n}\n'); os.rename(F+'~',F)
            else:
                old=open(F).read() if os.path.exists(F) else None; w(f,f'v{n}\n'); time.sleep(R.choice([.05,.4,1.2]))
                if old is None: os.remove(F)
                else: w(f,old)
            steps.append(f'{time.time()-t0:.1f}s {op} {f}'); time.sleep(R.choice([0,.1,.5,1.5]))
        if RUN: first.wait(); subprocess.run(CMD,shell=True,cwd=W,env=ENV,stdout=open(D+'/log','a'),stderr=subprocess.STDOUT)
        q0=time.time(); last=None
        while not RUN and time.time()-q0<16:
            s=os.path.getsize(D+'/log'); 
            if s!=last: last=s; tq=time.time()
            if time.time()-tq>4.5: break
            if time.time()-q0>1 and time.time()-tq>1 and not bad(): break
            time.sleep(.2)
        b=bad()
        if b:
            out.append(f'{seed} round {rnd} WRONG {b}: '+'; '.join(steps))
            for p in 'ab': w(f'packages/{p}/src/0',f'heal{rnd}\n')
            time.sleep(0 if RUN else 6)
    if P: P.send_signal(signal.SIGTERM); P.wait()
    print('\n'.join(out) or f'{seed} ok',flush=True)
    if not out: shutil.rmtree(D,ignore_errors=True)
with E(int(os.environ.get('JOBS','8'))) as x: list(x.map(one,[int(a) for a in sys.argv[1:]]))
