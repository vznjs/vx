#!/usr/bin/env python3
"""shapewalk.py SEED...: `vx watch build test [dev] --all` over two packages; `build` lists what git counts as source in src/ (name, x bit, link target, content) into out.txt.
At random moments (first run, cycles, idle): edit, chmod, a link pointed elsewhere, a folder renamed, made or removed, .gitignore edited (hides and shows a source file), commit, stash and pop, checkout of another branch and back, git clean, file <-> folder <-> link.
After each of 5 rounds and some quiet every out.txt must equal its sources. POLL=1, RUN=1 (plain runs: edits during a run, then a second run), JOBS, OPS=a,b picks steps, SRV=0 no servers."""
import sys,os,random,subprocess,time,shutil,signal
from concurrent.futures import ThreadPoolExecutor as E
VX=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'; RUN=os.environ.get('RUN')
OPS=os.environ.get('OPS','edit,edit,new,chmod,link,mvdir,rmdir,ignore,commit,stash,switch,clean,kind').split(',')
ENVB=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
LS="git ls-files -co --exclude-standard -- src | LC_ALL=C sort -u | while read -r f; do if [ -L $f ]; then echo \"$f L $(readlink $f) $(cat $f 2>/dev/null)\"; elif [ -f $f ]; then x=-; [ -x $f ] && x=x; echo \"$f $x $(cat $f)\"; fi; done"
def one(seed):
    R=random.Random(seed); D=os.environ.get('MWDIR','/home/user/sw')+f'/{seed}'; shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); ENV=dict(ENVB,HOME=D+'/h')
    def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
    sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=ENV,capture_output=True,text=True)
    base='node_modules\nout.txt\nout.tmp\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'
    w('.vx/workspace.ts','export default {}\n'); w('.gitignore',base)
    dev=seed%2 and os.environ.get('SRV')!='0'
    for p in 'ab':
        w(f'packages/{p}/package.json','{"name":"%s"}'%p)
        for f in ('0','1','d/x','d/y'): w(f'packages/{p}/src/{f}',f+'\n')
        os.symlink('0',f'{W}/packages/{p}/src/ln')
        w(f'packages/{p}/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, exec: { command: '("+LS.replace("'","\\'")+") > out.txt' } }, test: { cache: true, inputs: { files: ['src/0'] }, outputs: { files: [] }, exec: { command: 'sleep "+str(R.choice([1,2,3]))+"' } }"+(", dev: { exec: { command: 'echo ready; exec sleep 1000', persistent: { readyWhen: 'ready' } } }" if dev else '')+" } }\n")
    sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {VX} lock')
    if r.returncode: return print(seed,'LOCK',r.stdout+r.stderr)
    sh('git add -A; git commit -qm a; git checkout -qb other; echo o > packages/a/src/0; echo o > packages/b/src/o; mkdir packages/a/src/od; echo o > packages/a/src/od/x; git rm -rq packages/b/src/d; git add -A; git commit -qm o; git checkout -q main')
    CMD=f"exec bun {VX} run build test --all"
    P=None if RUN else subprocess.Popen(f"exec bun {VX} watch build test {'dev' if dev else ''} --all {'--poll' if os.environ.get('POLL') else ''}",shell=True,cwd=W,env=ENV,stdout=open(D+'/log','w'),stderr=subprocess.STDOUT)
    def bad():
        b=[]
        for p in 'ab':
            try: g=open(f'{W}/packages/{p}/out.txt').read()
            except OSError: g=None
            wt=subprocess.run(LS,shell=True,cwd=f'{W}/packages/{p}',env=ENV,capture_output=True,text=True).stdout
            if g!=wt: b.append(p)
        return b
    n=0; out=[]
    def rm(F):
        if os.path.islink(F) or os.path.isfile(F): os.remove(F)
        elif os.path.isdir(F): shutil.rmtree(F)
    for rnd in range(5):
        steps=[]; t0=time.time()
        if RUN: first=subprocess.Popen(CMD,shell=True,cwd=W,env=ENV,stdout=open(D+'/log','a'),stderr=subprocess.STDOUT); time.sleep(R.random()*1.5)
        elif rnd==0: time.sleep(R.random()*2.5)
        for _ in range(R.randint(1,4)):
            p=R.choice('ab'); op=R.choice(OPS); n+=1; S=f'{W}/packages/{p}/src'; os.makedirs(S,exist_ok=True); a=''
            if op=='edit': a=R.choice('01'); rm(S+'/'+a) if os.path.isdir(S+'/'+a) else 0; open(S+'/'+a,'w').write(f'v{n}\n')
            elif op=='new': a=f'n{R.randint(0,1)}'; rm(S+'/'+a); open(S+'/'+a,'w').write(f'v{n}\n')
            elif op=='chmod':
                a=R.choice('01')
                if os.path.isfile(S+'/'+a): os.chmod(S+'/'+a,0o755 if not os.stat(S+'/'+a).st_mode&0o111 else 0o644)
            elif op=='link': a=R.choice(['0','1','d/x','nope']); rm(S+'/ln'); os.symlink(a,S+'/ln')
            elif op=='mvdir':
                x,y=('d','e') if os.path.isdir(S+'/d') else ('e','d')
                if os.path.isdir(S+'/'+x) and not os.path.lexists(S+'/'+y): os.rename(S+'/'+x,S+'/'+y); a=x+'->'+y
            elif op=='rmdir':
                if os.path.isdir(S+'/d'): shutil.rmtree(S+'/d'); a='gone'
                else: os.makedirs(S+'/d'); open(S+'/d/x','w').write(f'v{n}\n'); a='made'
            elif op=='ignore': g=open(W+'/.gitignore').read(); a=R.choice(['n0','n1','d/']); l='packages/'+p+'/src/'+a+'\n'; open(W+'/.gitignore','w').write(g.replace(l,'') if l in g else g+l)
            elif op=='commit': sh('git add -A; git commit -qm x')
            elif op=='stash': a=sh('git stash -qu').stderr; time.sleep(R.choice([.05,.4,1.2])); a+=sh('git stash pop -q').stderr
            elif op=='switch': a=sh('git add -A; git commit -qm s; git checkout -q other').stderr; time.sleep(R.choice([.05,.4,1.2])); sh('git checkout -q main') if R.random()<.7 else 0; 
            elif op=='clean': sh('git clean -fdq packages/*/src')
            elif op=='kind': k=R.choice(['file','dir','link']); a=k; F=S+'/k'; rm(F); (open(F,'w').write(f'v{n}\n') if k=='file' else os.symlink('1',F) if k=='link' else (os.makedirs(F),open(F+'/z','w').write(f'v{n}\n')))
            steps.append(f'{time.time()-t0:.1f}s {op} {p} {a.strip()[:60]}'); time.sleep(R.choice([0,.1,.5,1.5]))
        if RUN: first.wait(); subprocess.run(CMD,shell=True,cwd=W,env=ENV,stdout=open(D+'/log','a'),stderr=subprocess.STDOUT)
        q0=time.time(); last=None
        while not RUN and time.time()-q0<16:
            s=os.path.getsize(D+'/log')
            if s!=last: last=s; tq=time.time()
            if time.time()-tq>4.5: break
            if time.time()-q0>1 and time.time()-tq>1 and not bad(): break
            time.sleep(.3)
        b=bad()
        if b:
            out.append(f'{seed} round {rnd} WRONG {b}: '+'; '.join(steps))
            for p in 'ab': os.makedirs(f'{W}/packages/{p}/src',exist_ok=True); w(f'packages/{p}/src/heal',f'heal{rnd}\n')
            time.sleep(0 if RUN else 6)
    if P: P.send_signal(signal.SIGTERM); P.wait()
    print('\n'.join(out) or f'{seed} ok',flush=True)
    if not out: shutil.rmtree(D,ignore_errors=True)
with E(int(os.environ.get('JOBS','5'))) as x: list(x.map(one,[int(a) for a in sys.argv[1:]]))
