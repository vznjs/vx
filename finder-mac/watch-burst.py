#!/usr/bin/env python3
"""watch-burst.py DIR [FILES] : `vx watch build --all` while FILES (5000) files change at once in src/: written, edited, deleted, switched by git, one hidden among them edited last; then small Mac shapes:
a name that changes only its case, a safe save through a side folder (TextEdit, Xcode: write to x.sb-1234/f, rename over f), a save that swaps two names, a folder replaced by another of the same name. After each step the output (list and sum of src/) must be right within 25 s."""
import os,sys,subprocess,time,shutil,signal,hashlib
D=os.path.abspath(sys.argv[1]); N=int(sys.argv[2]) if len(sys.argv)>2 else 5000; V=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
w('sum.py',"import os,hashlib\nh=hashlib.md5(); n=0\nfor d,ds,fs in os.walk('src'):\n  ds.sort()\n  for f in sorted(fs): n+=1; h.update((d+'/'+f+chr(0)+open(d+'/'+f).read()+chr(0)).encode())\nprint(n,h.hexdigest())\n")
w('.vx/workspace.ts','export default {}\n'); w('.gitignore','out.txt\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n')
for p in 'ab':
    w(f'packages/{p}/package.json','{"name":"%s"}'%p); w(f'packages/{p}/src/0','v0\n'); w(f'packages/{p}/src/Button.txt','B\n'); w(f'packages/{p}/src/two','2\n')
    w(f'packages/{p}/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**'], workspaceFiles: ['sum.py'] }, outputs: { files: ['out.txt'] }, exec: { command: 'python3 ../../sum.py > out.txt' } } } }\n")
sh(f'git init -qb main; git config user.email a@b.c; git config user.name a; bun {V} lock; git add -A; git commit -qm a')
P=subprocess.Popen(f'exec bun {V} watch build --all',shell=True,cwd=W,env=E,stdout=open(D+'/log','w'),stderr=subprocess.STDOUT); time.sleep(5); bad=0; S=W+'/packages/a/src'
def step(name,f):
    global bad; t0=time.time(); f(); t=time.time(); ok=False
    want=sh('cd packages/a && python3 ../../sum.py').stdout
    while time.time()-t<25:
        try: g=open(W+'/packages/a/out.txt').read()
        except OSError: g=''
        if g==want: ok=True; break
        time.sleep(.1)
    bad+=not ok; print(f"{'right' if ok else 'WRONG'} {time.time()-t:5.1f}s after {name} ({t-t0:.1f}s)",flush=True)
    if not ok: print('   wanted',want.strip(),'got',g.strip()); w('packages/a/src/heal',name); time.sleep(6)
    time.sleep(.5)
def many(t,n=N):
    for i in range(n):
        if i%200==0: os.makedirs(f'{S}/g/{i//200}',exist_ok=True)
        open(f'{S}/g/{i//200}/{i}','w').write(f'{t}{i}\n')
def one(t): open(f'{S}/g/3/701','w').write(t+'\n')
step(f'{N} files written',lambda: many('a')); step('one of them edited',lambda: one('x')); step(f'{N} edited, then one more',lambda:(many('b'),one('y')))
step('one edited 0.3 s into a burst elsewhere',lambda:(many('c',N//2),time.sleep(.3),one('z'),many('c',N//2),one('last')))
step('all deleted',lambda: shutil.rmtree(S+'/g')); many('d'); time.sleep(3); sh('git add -A; git commit -qm many'); 
step('git checkout of the commit before',lambda: sh('git checkout -q HEAD~1')); step('git checkout back',lambda: sh('git checkout -q main')); step('one edited after it',lambda: one('q')); step('undo',lambda: sh('git checkout -q .'))
step('Button.txt renamed to button.txt',lambda: os.rename(S+'/Button.txt',S+'/button.txt')); step('button.txt edited',lambda: open(S+'/button.txt','w').write('b2\n'))
def safe(n):
    d=S+f'/0.sb-{n}'; os.mkdir(d); open(d+'/0','w').write(f'safe{n}\n'); os.rename(d+'/0',S+'/0'); os.rmdir(d)
for i in range(4): step(f'safe save {i}',lambda: safe(i))
def swap(): os.rename(S+'/0',S+'/t'); os.rename(S+'/two',S+'/0'); os.rename(S+'/t',S+'/two')
step('two names swapped',swap)
def rep(n): os.makedirs(D+f'/n/{n}/k',exist_ok=True); open(D+f'/n/{n}/k/f','w').write(f'{n}\n'); (os.rename(S+'/r',D+f'/n/old{n}') if os.path.isdir(S+'/r') else 0); os.rename(D+f'/n/{n}',S+'/r')
for i in range(3): step(f'folder replaced by another of the same name {i}',lambda: rep(i))
step('a file in it edited',lambda: open(S+'/r/k/f','w').write('e\n')); step('the folder moved out',lambda: os.rename(S+'/r',D+'/n/out')); step('and back',lambda: os.rename(D+'/n/out',S+'/r')); step('a file in it deleted',lambda: os.remove(S+'/r/k/f'))
P.send_signal(signal.SIGTERM); P.wait(); print(f'{bad} wrong'); print(open(D+'/log').read()[-1500:] if bad else '')
