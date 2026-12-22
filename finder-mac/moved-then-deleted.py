#!/usr/bin/env python3
"""moved-then-deleted.py [tool,..] : under watch (vx, turbo, nx) a folder with files x and y comes into src/ and the build runs; then file x in it is deleted. The build lists src/ and must end without x.
How it comes in: `mvin` (mv from elsewhere), `rename` (a tracked folder of src/ renamed), `renamequick` (the same, x deleted 50 ms later), `cp` (cp -r), and `mvin-edit` (x edited instead of deleted). `replace`: src/n is renamed away and another folder n (same names inside, a file two levels down differs) renamed into its place, twice. `oldfile`: a file last saved a year ago is moved in, then a second one. `case`: x renamed to X. HOWS=a,b picks. WAIT=seconds to wait for the build (8). For a Mac: only there one event covers the whole moved folder."""
import os,sys,subprocess,time,shutil,signal
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__))); import rivals
B=os.environ.get('MTDIR',os.path.expanduser('~/mtd')); WT=float(os.environ.get('WAIT','8')); bad=0
for tool in (sys.argv[1] if len(sys.argv)>1 else 'vx,turbo,nx').split(','):
    for how in os.environ.get('HOWS','mvin,rename,renamequick,cp,mvin-edit,replace,oldfile,case').split(','):
        D=f'{B}/{tool}-{how}'; shutil.rmtree(D,ignore_errors=True); shutil.rmtree(D+'.new',ignore_errors=True)
        rivals.mk(D,tool,2,2,inputs='src',command='mkdir -p dist; find src -type f | LC_ALL=C sort | xargs grep -H . > dist/o')
        S=D+'/packages/p0/src'
        if how.startswith('rename'): os.makedirs(S+'/a'); [open(f'{S}/a/{f}','w').write(f+'\n') for f in 'xy']
        os.makedirs(D+'.new/n'); [open(f'{D}.new/n/{f}','w').write(f+'\n') for f in 'xy']
        rivals.sh(D,'git init -qb main; git config user.email a@b.c; git config user.name a'+(f'; bun {rivals.V}/packages/vx/src/bin.ts lock' if tool=='vx' else '')+'; git add -A; git commit -qm a')
        rivals.sh(D,rivals.cmd(tool))
        P=subprocess.Popen(rivals.watch(tool),shell=True,cwd=D,env=rivals.env(D),stdout=open(D+'.log','w'),stderr=subprocess.STDOUT,start_new_session=True)
        out=lambda: open(D+'/packages/p0/dist/o').read() if os.path.exists(D+'/packages/p0/dist/o') else ''
        want=lambda: subprocess.run('find src -type f | LC_ALL=C sort | xargs grep -H .',shell=True,cwd=D+'/packages/p0',capture_output=True,text=True).stdout
        def wait():
            t=time.time()
            while time.time()-t<WT:
                if out()==want(): return f'right after {time.time()-t:.1f}s'
                time.sleep(.1)
            return 'WRONG'
        time.sleep(6)
        if how in('replace','oldfile','case'):
            def rep(i): os.makedirs(f'{D}.new/r{i}/k'); open(f'{D}.new/r{i}/k/f','w').write(f'{i}\n'); (os.rename(S+'/r',f'{D}.new/old{i}') if os.path.isdir(S+'/r') else 0); os.rename(f'{D}.new/r{i}',S+'/r')
            def old(i): F=f'{D}.new/o{i}'; open(F,'w').write(f'{i}\n'); os.utime(F,(time.time()-3e7,)*2); os.rename(F,f'{S}/o{i}')
            def case(i): os.rename(S+'/0',S+'/zero') if i==0 else os.rename(S+'/zero',S+'/ZERO')
            r=[]
            for i in range(3): {'replace':rep,'oldfile':old,'case':case}[how](i) if how!='case' or i<2 else 0; r.append(wait()); time.sleep(1.5)
            bad+='WRONG' in r; print(f'{tool:6}{how:12} {r}',flush=True); os.killpg(P.pid,signal.SIGTERM); P.wait()
            if tool=='nx': rivals.sh(D,'node_modules/.bin/nx reset')
            continue
        if how.startswith('mvin'): os.rename(D+'.new/n',S+'/n')
        elif how=='cp': shutil.copytree(D+'.new/n',S+'/n')
        else: os.rename(S+'/a',S+'/n')
        a='-'
        if how=='renamequick': time.sleep(.05)
        else: a=wait(); time.sleep(1.5)
        if how=='mvin-edit': open(S+'/n/x','w').write('edited\n')
        else: os.remove(S+'/n/x')
        b=wait(); bad+=b=='WRONG'; print(f'{tool:6}{how:12} folder in: {a:18} then x gone or edited: {b}',flush=True)
        os.killpg(P.pid,signal.SIGTERM); P.wait()
        if tool=='nx': rivals.sh(D,'node_modules/.bin/nx reset')
