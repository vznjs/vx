# macmid.py <vx> <rounds> [read=before|after]: vx watch; while a build of 1.2 s runs (started by an ordinary save), a source folder is replaced by one with the same names and sizes; is the new one built within 8 s? Then: does the watch come to rest (cycles in the next 3 s)?
import os,sys,subprocess as S,time,tempfile
vx=os.path.realpath(sys.argv[1]); rd=sys.argv[3] if len(sys.argv)>3 else 'before'; T=os.path.realpath(tempfile.mkdtemp(prefix='mm.')); w=T+'/w'; s=w+'/p/src'; n=0
E={k:v for k,v in os.environ.items() if k!='CI'}|{'HOME':T,'NO_COLOR':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1'}
def folder(p):
    global n
    os.makedirs(p); n+=1; open(p+'/a','w').write(f'{n:06d}\n'); os.utime(p+'/a',(1.7e9,1.7e9))
folder(s+'/g'); open(s+'/x','w').write('0'); os.makedirs(w+'/.vx'); open(w+'/.gitignore','w').write('dist\n.vx/cache\n.vx/tmp\n'); open(w+'/.vx/workspace.ts','w').write('export default { plugins: [] }')
c=f'touch {T}/on; '+('sleep 1.2; cat src/g/a > dist/o' if rd=='before' else 'cat src/g/a > dist/o; sleep 1.2')
open(w+'/p/vx.config.ts','w').write("export default { tasks: { build: { exec: { command: 'mkdir -p dist; %s' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }"%c)
S.run(f'git init -q; git config user.email a@a; git config user.name a; {vx} lock; git add -A; git commit -qm 0',shell=True,cwd=w,env=E,capture_output=True)
log=open(T+'/log','w'); P=S.Popen([vx,'watch','build','--all'],cwd=w,env=E,stdout=log,stderr=log,stdin=S.DEVNULL,start_new_session=True)
L=lambda: open(T+'/log').read(); cyc=lambda: L().count('\nchanged ')
def wait(f,t):
    e=time.time()+t
    while time.time()<e:
        try:
            if f(): return True
        except OSError: pass
        time.sleep(.02)
wait(lambda:'watching' in L(),30); time.sleep(1); miss=0; extra=0; R=int(sys.argv[2])
for r in range(R):
    folder(T+f'/n{r}'); time.sleep(2.2); os.path.exists(T+'/on') and os.remove(T+'/on'); open(s+'/x','w').write(str(r+1))
    wait(lambda: os.path.exists(T+'/on'),10); time.sleep(.4); os.rename(s+'/g',T+f'/o{r}'); os.rename(T+f'/n{r}',s+'/g'); time.sleep(1.2)
    if not wait(lambda: open(w+'/p/dist/o').read()==open(s+'/g/a').read(),6): miss+=1
    time.sleep(1.5); k=cyc(); time.sleep(3); extra+=cyc()-k
os.killpg(P.pid,15)
try: P.wait(20)
except S.TimeoutExpired: P.kill()
print(os.path.basename(vx),'read',rd,'rounds',R,'replaced folder never built',miss,'cycles after rest',extra,T,flush=True)
