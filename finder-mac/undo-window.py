#!/usr/bin/env python3
"""undo-window.py DIR [--poll] : one save in package b starts a cycle of `vx watch build test --all`; OFF ms later a's source changes and HOLD ms after that it is put back
(what `git checkout other && git checkout -`, stash and pop, or undo + save do). After quiet, a's output must be of the text that is there. OFFS=0,20,.. HOLD=300 REPS=1 UNC=1 (the slow test is uncached, so it runs in every cycle and names no input) GIT=1 (branch switch instead of a write)."""
import sys,os,subprocess,time,shutil,signal
D=os.path.abspath(sys.argv[1]); POLL='--poll' if '--poll' in sys.argv else ''; V=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'
shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h'); E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
def w(p,s): os.makedirs(os.path.dirname(f'{W}/{p}'),exist_ok=True); open(f'{W}/{p}','w').write(s)
rd=lambda p: open(f'{W}/{p}').read() if os.path.exists(f'{W}/{p}') else None
sh=lambda c: subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
w('.vx/workspace.ts','export default {}\n'); w('.gitignore','out.txt\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n')
for p in 'ab':
    w(f'packages/{p}/package.json','{"name":"%s"}'%p); w(f'packages/{p}/src/0','v0\n')
    w(f'packages/{p}/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, exec: { command: 'cat src/0 > out.txt' } }, test: "+("{ exec: { command: 'sleep 1' } }" if os.environ.get('UNC') else "{ cache: true, inputs: { files: ['src/0'] }, outputs: { files: [] }, exec: { command: 'sleep 1' } }")+" } }\n")
print(sh(f'git init -qb main; git config user.email a@b.c; git config user.name a; bun {V} lock >/dev/null; git add -A; git commit -qm a; git checkout -qb other; echo other > packages/a/src/0; git commit -qam o; git checkout -q main').stderr,end='')
L=open(D+'/log','w'); P=subprocess.Popen(f'exec bun {V} watch build test --all {POLL}',shell=True,cwd=W,env=E,stdout=L,stderr=subprocess.STDOUT)
def quiet(s):
    t=time.time(); z=-1
    while time.time()-t<s:
        n=os.path.getsize(D+'/log')
        if n!=z: z=n; t=time.time()
        time.sleep(.05)
quiet(2.5); bad=0; H=int(os.environ.get('HOLD','300'))/1000; n=0
for off in [int(x) for x in os.environ.get('OFFS','0,40,80,120,160,200,240,280,320,360').split(',')]*int(os.environ.get('REPS','1')):
    n+=1; z=os.path.getsize(D+'/log'); w('packages/b/src/0',f'b{n}\n'); time.sleep(off/1000)
    if os.environ.get('GIT'): sh('git checkout -q other'); time.sleep(H); sh('git checkout -q main')
    else: w('packages/a/src/0',f'x{n}\n'); time.sleep(H); w('packages/a/src/0','v0\n')
    quiet(2.6); ok=rd('packages/a/out.txt')==rd('packages/a/src/0') and rd('packages/b/out.txt')==rd('packages/b/src/0'); bad+=not ok
    if not ok: print(f"{POLL or 'native'} off {off} ms WRONG: a/src/0 {rd('packages/a/src/0')!r} but out.txt {rd('packages/a/out.txt')!r}",flush=True); w('packages/a/src/0','heal\n'); quiet(2.6); w('packages/a/src/0','v0\n'); quiet(2.6)
P.send_signal(signal.SIGTERM); P.wait(); print(f"{POLL or 'native'}: {bad} of {n} wrong")
