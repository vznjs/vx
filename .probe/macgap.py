# macgap.py <vx> <shape> <secs>: vx watch; a folder moved in (in), or replaced (rep), then replaced again after a gap (0 to 300 ms); is the last one built within 8 s? Prints misses per gap.
import os,sys,subprocess as S,time,tempfile,random,collections
vx=os.path.realpath(sys.argv[1]); shape=sys.argv[2]; T=os.path.realpath(tempfile.mkdtemp(prefix='mg.')); w=T+'/w'; s=w+'/p/src'; R=random.Random(sys.argv[2]+sys.argv[1]); n=0
E={k:v for k,v in os.environ.items() if k!='CI'}|{'HOME':T,'NO_COLOR':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1'}
def folder(p):
    global n
    os.makedirs(p)
    for f in 'ab': n+=1; open(p+'/'+f,'w').write(f'{n:06d}\n'); os.utime(p+'/'+f,(1.7e9,1.7e9))
folder(s+'/base'); os.makedirs(w+'/.vx'); open(w+'/.gitignore','w').write('dist\n.vx/cache\n.vx/tmp\n'); open(w+'/.vx/workspace.ts','w').write('export default { plugins: [] }')
open(w+'/p/vx.config.ts','w').write("""export default { tasks: { build: { exec: { command: 'mkdir -p dist; cat $(find src -type f | sort) > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }""")
S.run(f'git init -q; git config user.email a@a; git config user.name a; {vx} lock; git add -A; git commit -qm 0',shell=True,cwd=w,env=E,capture_output=True)
log=open(T+'/log','w'); P=S.Popen([vx,'watch','build','--all'],cwd=w,env=E,stdout=log,stderr=log,stdin=S.DEVNULL,start_new_session=True)
def want(): return ''.join(open(p).read() for p in sorted(os.path.join(d,f) for d,_,fs in os.walk(s) for f in fs))
def ok(t=8):
    e=time.time()+t
    while time.time()<e:
        try:
            if open(w+'/p/dist/o').read()==want(): return True
        except OSError: pass
        time.sleep(.01)
while 'watching' not in open(T+'/log').read(): time.sleep(.05)
time.sleep(1); C=collections.Counter(); M=collections.Counter(); t0=time.time(); r=0; g=s+'/g'; shown=0
while time.time()-t0<float(sys.argv[3]):
    r+=1; gap=R.choice([0,0,2,10,30,60,100,200,300]); a,b=T+f'/a{r}',T+f'/b{r}'; folder(a); folder(b); C[gap]+=1
    if shape=='in':
        if os.path.exists(g): os.rename(g,T+f'/x{r}'); ok(); time.sleep(.3)
        os.rename(a,g)
    else:
        if os.path.exists(g): os.rename(g,T+f'/x{r}')
        os.rename(a,g)
    time.sleep(gap/1000); os.rename(g,T+f'/y{r}'); os.rename(b,g)
    if not ok():
        M[gap]+=1
        if shown<2: shown+=1; print(f'  MISS gap {gap} ms round {r}: want',want().split(),'got',open(w+'/p/dist/o').read().split(),'log:',[l for l in open(T+'/log').read().split('\n') if l.startswith('changed')][-2:],flush=True)
        folder(s+f'/n{r}'); ok()
    time.sleep(R.random()*.2)
os.killpg(P.pid,15)
try: P.wait(20)
except S.TimeoutExpired: print('did not stop on TERM'); P.kill()
print(os.path.basename(vx),shape,'rounds',r,'missed by gap',{k:f'{M[k]}/{C[k]}' for k in sorted(C)},flush=True)
