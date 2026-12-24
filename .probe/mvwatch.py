# mvwatch.py <vx> <seed>: vx watch while files and folders under src are swapped, moved in and out with their old dates and equal sizes; dist must end equal to src
import os,sys,random,subprocess,time,shutil,tempfile
vx=os.path.abspath(sys.argv[1]); R=random.Random(int(sys.argv[2])); T=tempfile.mkdtemp(prefix='mvw.'); w=T+'/w'; os.makedirs(w+'/.vx'); s=w+'/p/src'; os.makedirs(s+'/d0'); os.makedirs(s+'/d1'); os.makedirs(T+'/out')
env=dict(os.environ,HOME=T,NO_COLOR='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1')
def put(p,t):
    os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(t); os.utime(p,(1.7e9,1.7e9))
n=0
def new():
    global n; n+=1; return f'{n:06d}\n'
for f in ('d0/a','d0/b','d1/a','d1/b','c'): put(f'{s}/{f}',new())
open(w+'/.gitignore','w').write('dist\n.vx/cache\n'); open(w+'/.vx/workspace.ts','w').write('export default { plugins: [] }')
open(w+'/p/vx.config.ts','w').write("""export default { tasks: { build: { exec: { command: 'mkdir -p dist; (cd src; find . -type f | sort | while read f; do echo "$f $(cat $f)"; done) > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }""")
sh=lambda c: subprocess.run(c,shell=True,cwd=w,env=env,check=True,capture_output=True)
sh(f'git init -q; git config user.email a@a; git config user.name a; {vx} lock; git add -A; git commit -qm 0')
def want():
    o=[]
    for d,_,fs in os.walk(s):
        for f in fs: p=os.path.join(d,f); o.append('./'+os.path.relpath(p,s)+' '+open(p).read().strip())
    return sorted(o)
def got():
    try: return sorted(open(w+'/p/dist/o').read().split('\n')[:-1])
    except OSError: return None
log=open(T+'/log','w'); P=subprocess.Popen([vx,'watch','build','--all'],cwd=w,env=env,stdout=log,stderr=log,stdin=subprocess.DEVNULL,start_new_session=True); out=T+'/out'; bad=0
def settle(what):
    global bad; t=time.time()
    while time.time()-t<25:
        if got()==want(): return
        time.sleep(.05)
    bad+=1; print('STALE after',what,'| want',want(),'| got',got(),T,flush=True)
settle('start'); steps=[]
def files(): return [os.path.join(d,f) for d,_,fs in os.walk(s) for f in fs]
def dirs(): return [os.path.join(s,d) for d in os.listdir(s) if os.path.isdir(os.path.join(s,d))]
t0=time.time()
while time.time()-t0<50 and bad<2:
    ops=[]
    for _ in range(R.choice([1,1,2,3])):
        o=R.choice(['swapf','swapd','replace','outd','ind','replaced']); fs=files(); ds=dirs()
        if o=='swapf' and len(fs)>1: a,b=R.sample(fs,2); os.rename(a,out+'/t'); os.rename(b,a); os.rename(out+'/t',b)
        elif o=='swapd' and len(ds)>1: a,b=R.sample(ds,2); os.rename(a,out+'/td'); os.rename(b,a); os.rename(out+'/td',b)
        elif o=='replace' and fs: put(out+'/r',new()); os.rename(out+'/r',R.choice(fs))
        elif o=='outd' and len(ds)>1: os.rename(R.choice(ds),out+f'/o{n}-{len(steps)}-{len(ops)}')
        elif o=='ind':
            k=[d for d in os.listdir(out) if d.startswith('o')]
            if not k: continue
            os.rename(out+'/'+R.choice(k),s+f'/n{len(steps)}{len(ops)}')
        elif o=='replaced' and ds:
            d=R.choice(ds); x=out+f'/x{len(steps)}{len(ops)}'; put(x+'/a',new()); put(x+'/b',new()); os.rename(d,x+'.old'); os.rename(x,d)
        else: continue
        ops.append(o); time.sleep(R.choice([0,0,.03,.2]))
    steps.append(ops); settle(ops)
os.killpg(P.pid,2); P.wait(20); print(os.path.basename(vx),'seed',sys.argv[2],'steps',len(steps),'stale',bad)
if not bad: shutil.rmtree(T)
