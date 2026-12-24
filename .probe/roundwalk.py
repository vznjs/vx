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
    raise SystemExit('stuck waiting for '+n+' '+T)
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
def b_none(): edit()
def b_text(): edit(); write()
def b_killed():
    edit(); P=start('hold_wrote1'); until(P,'wrote1') and kill(P); end(P)
def b_killedtext():
    edit(); write(); P=start('hold_start1'); until(P,'start1') and kill(P); end(P)
def b_failed(): edit(); run('fail1','fail2')
def b_hit():
    global src
    o=src; edit(); run(); w('p/src/d/a.txt',o); src=o; shutil.rmtree(W+'/p/dist',ignore_errors=True); run(); edit()
def b_rmdist(): edit(); shutil.rmtree(W+'/p/dist',ignore_errors=True)
def b_commit(): commit(); edit()
def b_stash():
    edit(); write(); git('stash','-q') and git('stash','pop','-q')
def b_restore():
    """a hit of the old key laid while its page is committed"""
    commit(); edit()
    run(); commit(); edit()
def b_kills():
    """two to five runs in a row that never end well, text saved between and during them, the source sometimes put back"""
    global src
    first=src; how=[]
    for _ in range(R.randint(2,5)):
        x=R.choice(['kill','kill','killretry','fail','none']); how.append(x)
        if R.random()<.5: edit()
        elif R.random()<.3: w('p/src/d/a.txt',first); src=first
        if R.random()<.4: write(); how[-1]+='+t'
        pt=R.choice(['start1','wrote1'])
        if x=='kill':
            P=start('hold_'+pt)
            if until(P,pt):
                if R.random()<.5: write(); how[-1]+='@'+pt
                kill(P)
            end(P)
        elif x=='killretry':
            pt=pt.replace('1','2'); P=start('hold_'+pt,'fail1')
            if until(P,pt):
                if R.random()<.5: write(); how[-1]+='@'+pt
                kill(P)
            end(P)
        elif x=='fail': run('fail1','fail2')
        if R.random()<.15: commit(); how[-1]+=' commit'
        if R.random()<.15: shutil.rmtree(W+'/p/dist',ignore_errors=True); how[-1]+=' rmdist'
    H[-1]+=' ('+', '.join(how)+')'
B=[b_none,b_text,b_killed,b_killedtext,b_failed,b_hit,b_rmdist,b_commit,b_stash,b_restore]
def d_none(): run()
def d_text1():   # text saved while a passing build waits, before it writes
    P=start('hold_start1'); until(P,'start1') and write(); rel('hold_start1'); end(P)
def d_text2():   # after it wrote
    P=start('hold_wrote1'); until(P,'wrote1') and write(); rel('hold_wrote1'); end(P)
def d_failtext():
    P=start('hold_wrote1','fail1'); until(P,'wrote1') and write(); rel('hold_wrote1'); end(P)
def d_retrytext():
    P=start('hold_start2','fail1'); until(P,'start2') and write(); rel('hold_start2'); end(P)
def d_bothfail():
    P=start('hold_wrote1','fail1','fail2'); until(P,'wrote1') and write(); rel('hold_wrote1'); end(P)
def d_killretry():
    P=start('hold_wrote1','hold_wrote2','fail1')
    if until(P,'wrote1'):
        write(); rel('hold_wrote1')
        if until(P,'wrote2'): kill(P)
    end(P)
def d_killtext():
    P=start('hold_wrote1')
    if until(P,'wrote1'): write(); kill(P)
    end(P)
def d_edit():
    P=start('hold_wrote1'); until(P,'wrote1') and edit(); rel('hold_wrote1'); end(P)
def d_back():    # edited, then put back with its date before the command reads it no more
    global src
    P=start('hold_start1')
    if until(P,'start1'):
        st=os.stat(W+'/p/src/d/a.txt'); o=src; w('p/src/d/a.txt','zz'); open(T+'/ctl/hold_wrote1','w').close(); rel('hold_start1')
        if until(P,'wrote1'): w('p/src/d/a.txt',o); os.utime(W+'/p/src/d/a.txt',ns=(st.st_atime_ns,st.st_mtime_ns))
    rel('hold_wrote1'); end(P)
def d_folder():  # another source folder in its place, and back
    P=start('hold_start1')
    if until(P,'start1'):
        n=W+'/p/src/d'; os.makedirs(T+'/alt',exist_ok=True); open(T+'/alt/a.txt','w').write('alt')
        os.rename(n,T+'/keep'); os.rename(T+'/alt',n); open(T+'/ctl/hold_wrote1','w').close(); rel('hold_start1')
        if until(P,'wrote1'): os.rename(n,T+'/alt'); os.rename(T+'/keep',n)
    rel('hold_wrote1'); end(P)
def d_gitdist():
    P=start('hold_wrote1')
    if until(P,'wrote1') and DISTGIT: git('checkout','--','p/dist',ok=True)
    rel('hold_wrote1'); end(P)
def d_gitsrc():
    P=start('hold_wrote1')
    if until(P,'wrote1') and DISTGIT: git('restore','--source=HEAD','--','p/dist',ok=True)
    rel('hold_wrote1'); end(P)
def d_commit():
    P=start('hold_wrote1'); until(P,'wrote1') and commit(); rel('hold_wrote1'); end(P)
def d_stash():   # both before the command writes
    P=start('hold_start1')
    if until(P,'start1') and git('stash','-q'): git('stash','pop','-q')
    rel('hold_start1'); end(P)
def d_multi():
    """several things in one build, at each point of both tries"""
    f=R.random()<.6; two=f and R.random()<.3; pts=['start1','wrote1']+(['start2','wrote2'] if f else []); plan=[]
    for p in pts:
        for _ in range(R.choice([0,1,1,2])):
            acts=['text','text','edit','commit']+(['stash','rmdist'] if p.startswith('start') else [])+(['gitdist'] if DISTGIT else [])+(['kill'] if R.random()<.3 else [])
            plan.append((p,R.choice(acts)))
    H[-1]+=' '+' '.join(a+'@'+p for p,a in plan)+(' FAIL2' if two else ' FAIL1' if f else '')
    P=start(*['hold_'+p for p in pts],*(['fail1'] if f else []),*(['fail2'] if two else []))
    for p in pts:
        if not until(P,p): break
        for a in [a for q,a in plan if q==p]:
            if a=='text': write()
            elif a=='edit': edit()
            elif a=='commit': commit()
            elif a=='rmdist': shutil.rmtree(W+'/p/dist',ignore_errors=True)
            elif a=='stash': git('stash','-q') and git('stash','pop','-q',ok=True)
            elif a=='gitdist': git('checkout','--','p/dist',ok=True)
            elif a=='kill': kill(P); return
        rel('hold_'+p)
    end(P)
D=[d_none,d_text1,d_text2,d_failtext,d_retrytext,d_bothfail,d_killretry,d_killtext,d_edit,d_back,d_folder,d_gitdist,d_gitsrc,d_commit,d_stash]
if os.environ.get('KILLS')=='1': B=[b_kills]; D=[d_none,d_text2,d_killretry,d_edit]
if os.environ.get('MULTI')=='1': D=[d_multi]
if os.environ.get('ONLY'): D=[d for d in D if d.__name__ in os.environ['ONLY'].split(',')]
if os.environ.get('SKIP'): D=[d for d in D if d.__name__ not in os.environ['SKIP'].split(',')]
t0=time.time()
while time.time()-t0<SECS:
    b,d=R.choice(B),R.choice(D); H.append(b.__name__+' > '+d.__name__); b(); d(); settle(H[-1]); rounds+=1
    if CACHE:   # and from the cache
        [shutil.rmtree(W+x,ignore_errors=True) for x in ('/p/dist','/q/dist')]; settle(H[-1]+' > dist deleted')
print('ok seed',SEED,'rounds',rounds); shutil.rmtree(T)
