#!/usr/bin/env python3
"""What came before a build x what happens during it, many rounds in ONE workspace.
usage: roundwalk.py <vx> <seed> <seconds>   env: CLEAN=0 (outputs.clean false), CACHE=0 (uncached), DISTGIT=1 (dist committed), ONLY=<during>  DEP=1 (a second package builds from dist and the page)
A task writes one generated line in a committed page beside hand-written text, and dist. It must end with:
every hand-written line in the page or in vx's kept copies, one generated line of the source, dist of the source."""
import os,random,shutil,signal,subprocess,sys,tempfile,time,glob
V,SEED,SECS=sys.argv[1],int(sys.argv[2]),float(sys.argv[3])
CLEAN=os.environ.get('CLEAN','1')=='1'; CACHE=os.environ.get('CACHE','1')=='1'; DISTGIT=os.environ.get('DISTGIT')=='1'; DEP=os.environ.get('DEP')=='1'
R=random.Random(SEED); T=os.path.realpath(tempfile.mkdtemp(prefix='rw.')); W=T+'/w'; os.makedirs(W+'/p/src/d'); os.makedirs(W+'/.vx'); os.makedirs(T+'/h'); os.makedirs(T+'/ctl')
E={'PATH':os.environ['PATH'],'HOME':T+'/h','GIT_CONFIG_GLOBAL':'/dev/null','NO_COLOR':'1','GIT_AUTHOR_NAME':'a','GIT_AUTHOR_EMAIL':'a@a','GIT_COMMITTER_NAME':'a','GIT_COMMITTER_EMAIL':'a@a'}
def w(f,s):
    with open(W+'/'+f,'w') as h: h.write(s)
def r(f):
    try: return open(W+'/'+f).read()
    except OSError: return None
def git(*a,ok=False):
    p=subprocess.run(['git',*a],cwd=W,env=E,capture_output=True,text=True)
    if p.returncode and not ok: raise SystemExit('git '+' '.join(a)+': '+p.stderr)
    return p.returncode==0
w('.vx/workspace.ts','export default {}\n'); w('package.json','{"name":"w","private":true,"workspaces":["p"]}'); w('p/package.json','{"name":"p"}')
w('.gitignore','.vx/cache\n.vx/tmp\n'+('' if DISTGIT else 'dist\n'))
gen=T+'/gen.sh'
open(gen,'w').write(f'''C={T}/ctl
n=$(cat $C/n 2>/dev/null || echo 0); n=$((n+1)); echo $n > $C/n
touch $C/start$n; while [ -e $C/hold_start$n ]; do sleep 0.01; done
s=$(cat src/d/a.txt)
grep -v "^gen: " PAGE.md > $C/page.$n; echo "gen: $s" >> $C/page.$n; cat $C/page.$n > PAGE.md
mkdir -p dist; echo "$s" > dist/o.txt; echo "$s" > dist/s-$s.txt
touch $C/wrote$n; while [ -e $C/hold_wrote$n ]; do sleep 0.01; done
[ -e $C/fail$n ] && exit 1
exit 0
''')
w('p/vx.config.mjs',"export default { tasks: { build: { %s exec: { command: 'sh %s', retries: 1 }, inputs: { files: ['src/**'] }, outputs: { files: ['PAGE.md','dist/**'] %s } } } }\n"%('cache: true,' if CACHE else '',gen,'' if CLEAN else ', clean: false'))
if DEP:
    os.makedirs(W+'/q/src'); w('package.json','{"name":"w","private":true,"workspaces":["p","q"]}'); w('q/package.json','{"name":"q","dependencies":{"p":"*"}}'); w('q/src/x','x\n')
    w('q/vx.config.mjs',"export default { tasks: { build: { cache: true, dependsOn: ['p#build'], exec: { command: 'mkdir -p dist; cat ../p/dist/o.txt > dist/app.txt; grep \"^gen: \" ../p/PAGE.md >> dist/app.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } } } }\n")
w('p/src/d/a.txt','s0'); w('p/PAGE.md','hand 0\n')
git('init','-q','-b','main')
p=subprocess.run([V,'lock'],cwd=W,env=E,capture_output=True,text=True)
if p.returncode: raise SystemExit(p.stdout+p.stderr)
hand=['hand 0']; src='s0'; H=[]; k=0; bad=0; rounds=0; hits=0
def ctl(*names):
    for f in glob.glob(T+'/ctl/*'): os.remove(f)
    for n in names: open(T+'/ctl/'+n,'w').close()
def rel(n):
    try: os.remove(T+'/ctl/'+n)
    except OSError: pass
def start(*names):
    ctl(*names); time.sleep(0.02)
    return subprocess.Popen([V,'run','build','--all'],cwd=W,env=E,stdout=open(T+'/out','w'),stderr=subprocess.STDOUT,start_new_session=True)
def until(P,n,t=20):
    e=time.time()+t
    while time.time()<e:
        if os.path.exists(T+'/ctl/'+n): return True
        if P.poll() is not None: return False
        time.sleep(0.005)
    return False
def end(P):
    try: P.wait(40)
    except subprocess.TimeoutExpired: print('HANG',H[-6:],T); os._exit(3)
    for f in glob.glob(T+'/ctl/hold*'): os.remove(f)
def kill(P):
    P.send_signal(signal.SIGKILL); P.wait()
    for f in glob.glob(T+'/ctl/hold*'): os.remove(f)
    time.sleep(0.15)
def run(*names):
    P=start(*names); end(P); return P.returncode
def edit():
    global src,k; k+=1; src='s%d'%k; w('p/src/d/a.txt',src)
def write(top=None):
    """a line of the user's, as an editor saves it: the file as it lies plus the line"""
    global k; k+=1; l='hand %d'%k; b=r('p/PAGE.md')
    if b is None: return
    w('p/PAGE.md',l+'\n'+b); hand.append(l)
def commit(): git('add','-A'); git('commit','-qm','c',ok=True)
def copies():
    s=''
    for d,_,fs in os.walk(W+'/.vx'):
        for f in fs:
            if '/committed/overwritten' in d or '/committed/replaced' in d:
                try: s+=open(d+'/'+f,errors='replace').read()+'\n'
                except OSError: pass
    return s
def check(what):
    global bad
    pg=(r('p/PAGE.md') or '').split('\n'); c=copies().split('\n'); e=[]
    lost=[l for l in hand if l not in pg and l not in c]
    if lost: e.append('LOST %s'%lost)
    g=[l for l in pg if l.startswith('gen: ')]
    if g!=['gen: '+src]: e.append('page %s want %s'%(g,src))
    if r('p/dist/o.txt')!=src+'\n': e.append('dist %r want %s'%(r('p/dist/o.txt'),src))
    if DEP and r('q/dist/app.txt')!='%s\ngen: %s\n'%(src,src): e.append('app %r want %s'%(r('q/dist/app.txt'),src))
    d=sorted(os.listdir(W+'/p/dist')) if os.path.isdir(W+'/p/dist') else []
    if DISTGIT:
        held=subprocess.run(['git','ls-files','p/dist'],cwd=W,env=E,capture_output=True,text=True).stdout.split()
        d=[f for f in d if 'p/dist/'+f not in held or f in ('o.txt','s-%s.txt'%src)]
    if CLEAN and d!=['o.txt','s-%s.txt'%src]: e.append('dist holds %s'%d)
    if e:
        bad+=1; print('WRONG',what,'|',' ; '.join(e),'| before:',H[-5:],'|',T); print(open(T+'/out').read()[-700:]); sys.stdout.flush(); sys.exit(1)
    for l in [l for l in hand if l not in pg]: hand.remove(l)   # in a copy: said to the user
def settle(what):
    """no more disturbance: a run or two, then all must be right"""
    rc=run()
    if rc: rc=run()
    if rc: print('FAILS',what,H[-5:],T,open(T+'/out').read()[-600:]); sys.exit(1)
    check(what)
commit(); assert run()==0; check('first'); commit()

P=None
def go():
    global P
    P=subprocess.Popen([V,'watch','build','--all'],cwd=W,env=E,stdin=subprocess.DEVNULL,stdout=open(T+'/out','w'),stderr=subprocess.STDOUT,start_new_session=True)
def stop():
    P.send_signal(signal.SIGTERM)
    try: P.wait(10)
    except subprocess.TimeoutExpired: print('WATCH DOES NOT STOP',T); os.killpg(P.pid,9); sys.exit(1)
def right():
    if r('p/dist/o.txt')!=src+'\n' or [l for l in (r('p/PAGE.md') or '').split('\n') if l.startswith('gen: ')]!=['gen: '+src]: return False
    return not DEP or r('q/dist/app.txt')=='%s\ngen: %s\n'%(src,src)
def quiet(what):
    e=time.time()+15
    while time.time()<e:
        if P.poll() is not None: print('WATCH ENDED',what,T); sys.exit(1)
        if right():
            n=len(glob.glob(T+'/ctl/start*')); time.sleep(.6)
            if right() and len(glob.glob(T+'/ctl/start*'))==n: break
        time.sleep(.05)
    check(what)
undo=[]
def cycle(H1):
    """several things in one round of the watch, at each point of both tries"""
    f=R.random()<.5; pts=['start1','wrote1']+(['start2','wrote2'] if f else []); plan=[]
    for p in pts:
        for _ in range(R.choice([0,1,1,2])):
            plan.append((p,R.choice(['text','text','edit','commit']+(['stash','rmdist','folder','folderread','folderread','backread','backread'] if p.startswith('start') else [])+(['gitdist','gitsrc'] if DISTGIT else []))))
    pre=R.choice(['','text','rmdist','commit','stash','restart','back'])
    H.append(pre+' > '+' '.join(a+'@'+p for p,a in plan)+(' FAIL1' if f else ''))
    if pre: act(pre)
    ctl(*['hold_'+p for p in pts],*(['fail1'] if f else [])); edit()
    for p in pts:
        if not until(P,p,8): break
        for u in undo: u()
        undo.clear()
        for a in [a for q,a in plan if q==p]: act(a)
        rel('hold_'+p)
    for u in undo: u()
    undo.clear()
    for g in glob.glob(T+'/ctl/hold*'): os.remove(g)
    quiet(H[-1])
def act(a):
    global src
    if undo: return
    if a=='text': write()
    elif a=='edit': edit()
    elif a=='commit': commit()
    elif a=='rmdist': shutil.rmtree(W+'/p/dist',ignore_errors=True)
    elif a=='stash': git('stash','-q') and git('stash','pop','-q',ok=True)
    elif a=='gitdist': git('checkout','--','p/dist',ok=True)
    elif a=='gitsrc': git('restore','--source=HEAD','--','p/dist',ok=True)
    elif a=='restart': stop(); go(); quiet('restart')
    elif a=='back':
        o=src; edit(); quiet('back 1'); w('p/src/d/a.txt',o); src=o; quiet('back 2')
    elif a=='backread':
        if undo: return
        f=W+'/p/src/d/a.txt'; st=os.stat(f); o=src; w('p/src/d/a.txt','zz')
        def u():
            if r('p/src/d/a.txt')=='zz': w('p/src/d/a.txt',o); os.utime(f,ns=(st.st_atime_ns,st.st_mtime_ns))
        undo.append(u)
    elif a=='folderread':
        if undo: return
        n=W+'/p/src/d'; os.makedirs(T+'/alt',exist_ok=True); open(T+'/alt/a.txt','w').write('alt'); os.rename(n,T+'/keep'); os.rename(T+'/alt',n)
        undo.append(lambda:(os.rename(n,T+'/alt'),os.rename(T+'/keep',n)))
    elif a=='folder':
        n=W+'/p/src/d'; os.makedirs(T+'/alt',exist_ok=True); open(T+'/alt/a.txt','w').write('alt'); os.rename(n,T+'/keep'); os.rename(T+'/alt',n); time.sleep(R.choice([0,.05,.3])); os.rename(n,T+'/alt'); os.rename(T+'/keep',n)
ctl(); go(); quiet('first watch'); t0=time.time()
while time.time()-t0<SECS: cycle(0); rounds+=1
stop(); print('ok seed',SEED,'rounds',rounds); shutil.rmtree(T)
