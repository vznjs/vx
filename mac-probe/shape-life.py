# Random tasks with many shapes of output, every step against a cold copy (--no-cache in a fresh folder). python3 shape-life.py <first> <last>
import os,random,subprocess,sys,json,re,shutil
VX='/home/user/vx/packages';ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',CI=('1' if os.environ.get('REMOTE') else ''),HOME='/tmp/sl-home'+str(os.getpid()))
# shape: command (V = version), outputs, the file a dependant reads
S={'hl_src':('mkdir -p d; ln -f src/v d/v; echo $V >d/f',['d/**'],'d/v'),'hl_in':('mkdir -p d; echo $V >d/a; ln -f d/a d/b',['d/**'],'d/b'),'hl_two':('mkdir -p d e; echo $V >d/a; ln -f d/a e/a',['d/**','e/**'],'e/a'),
'rodir':('mkdir -p d/ro; echo $V >d/ro/f; chmod 444 d/ro/f; chmod 555 d/ro',['d/**'],'d/ro/f'),'modes':('mkdir -p d; echo $V >d/f; chmod $(echo 700 644 755 | cut -d" " -f$V) d/f; echo $V >d/g; chmod 600 d/g',['d/**'],'d/f'),
'names':('mkdir -p "d/a b" "d/[id]" d/é; echo $V >"d/a b/x y"; echo $V >"d/[id]/p"; echo $V >d/é/ü; echo $V >"d/-n"; echo $V >"d/a\'q"; echo $V >"d/#1%20?"',['d/**'],'d/-n'),
'hashed':('mkdir -p d; echo $V >d/app-$V.js; echo app-$V.js >d/index',['d/**'],'d/index'),'accum':('mkdir -p d; echo $V >>d/log; cp d/log d/f',['d/**'],'d/f'),'kind':('mkdir -p d; if [ $((V%2)) = 0 ]; then mkdir -p d/x; echo $V >d/x/f; else echo $V >d/x; fi; echo $V >d/f',['d/**'],'d/f'),
'empty':('mkdir -p d/e$V/e d/k; : >d/zero; echo $V >d/f',['d/**'],'d/f'),'tracked':('mkdir -p t; echo $V >t/f; echo gen >t/g$V',['t/**'],'t/f'),'neg':('mkdir -p d/tmp; echo $V >d/f; echo x$V >d/tmp/s',['d/**','!d/tmp/**'],'d/f'),
'lit':('mkdir -p d; echo $V >d/f; echo $V >one.out',['d','one.out'],'one.out'),'brace':('mkdir -p d e; echo $V >d/f; echo $V >e/f',['{d,e}/**'],'e/f'),'ext':('mkdir -p d/s; echo $V >d/a.js; echo $V >d/s/b.js; echo $V >d/s/n$V.js',['d/**/*.js'],'d/s/b.js'),
'nm':('mkdir -p d/server/node_modules/q; echo $V >d/server/node_modules/q/i.js; echo $V >d/f',['d/**'],'d/server/node_modules/q/i.js'),'dotted':('mkdir -p .d/.c; echo $V >.d/.c/.f; echo $V >.d/f',['.d/**'],'.d/f'),'big':('mkdir -p d; head -c $((V*400000)) /dev/zero >d/big; echo $V >d/f',['d/**'],'d/f'),
'mv':('rm -rf tmpb; mkdir tmpb; echo $V >tmpb/f; mkdir tmpb/s; echo $V >tmpb/s/g; rm -rf d; mv tmpb d',['d/**'],'d/s/g'),'fifo2':('mkdir -p d; echo $V >d/f; cp -p src/v d/v',['d/**'],'d/v'),'none':('true',[],'src/v')}
def sh(R,c):subprocess.run(['bash','-c',c],cwd=R,env=ENV,stderr=subprocess.DEVNULL)
def vx(R,*a):x=subprocess.run(['vx',*a],cwd=R,env=ENV,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=60);return x.returncode,x.stdout.decode()
def build(R,T,FAIL=False):
  os.makedirs(R+'/.vx');os.makedirs(R+'/node_modules/@vzn');os.symlink(VX+'/vx',R+'/node_modules/@vzn/vx');open(R+'/.vx/workspace.ts','w').write('export default {}' if not(os.environ.get('REMOTE') and R.endswith('/w')) else f"import {{ fremote }} from '/mnt/project-files/org/hardening-findings/distributed/file-remote.ts'\nexport default {{ plugins: [fremote('{R}r')] }}");open(R+'/.gitignore','w').write('/node_modules\n.vx/cache\nd\ne\n.d\ntmpb\n.t*\n*.out\nw\n')
  for i,(k,clean,dep) in enumerate(T):
    q=f'{R}/p{i}';os.makedirs(q+'/src');open(q+'/src/v','w').write('1\n');open(q+'/package.json','w').write('{"name":"p%d"}'%i);c,o,_=S[k]
    if dep is not None:c+=f'; cat ../p{dep}/{S[T[dep][0]][2]} >x.out'
    o=o+(['x.out'] if dep is not None else [])
    if k=='tracked':os.makedirs(q+'/t');open(q+'/t/keep','w').write('k')
    t={'cache':True,'exec':{'command':('if [ ! -e .t$PPID ] && [ $(($(date +%N|tail -c4|sed s/^0*//||echo 0)%2)) = 0 ]; then '+('mkdir -p TOP; echo half >TOP/half.js; '.replace('TOP','d' if o[0][0]=='{' else o[0].split('/')[0]) if S[k][1] else '')+'touch .t$PPID; exit 1; fi; ' if FAIL else '')+'set -e; V=$(cat src/v); '+c,'retries':3 if os.environ.get('FLAGS') else 0},'inputs':{'files':['src/**']},'outputs':{'files':o,'clean':clean}}
    if dep is not None:t['dependsOn']=[f'p{dep}#b']
    open(q+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'b':t}}))
  sh(R,'git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm i');return vx(R,'lock')
def snap(R):
  s={}
  for d,ds,fs in os.walk(R):
    ds[:]=[x for x in ds if x not in('.vx','.git','node_modules')]
    for f in fs+ds:
      if f.startswith('.t') or f in('vx.config.mjs','vx.lock.json'):continue
      p=d+'/'+f;s[os.path.relpath(p,R)]='->'+os.readlink(p) if os.path.islink(p) else '/' if os.path.isdir(p) else open(p).read()[-50:]+str(os.path.getsize(p))+oct(os.stat(p).st_mode&0o777)
  return s
runs=bad=hits=0
for seed in range(int(sys.argv[1]),int(sys.argv[2])+1):
  r=random.Random(seed);T=[]
  for i in range(3):T.append((r.choice(list(S)),r.random()<.85,r.randrange(i) if i and r.random()<.6 else None))
  B=f'/tmp/sl/{seed}';shutil.rmtree(B,True);e,o=build(B+'/w',T,bool(os.environ.get('FLAGS')))
  if e:print(seed,T,'LOCK',o[:400]);continue
  ok=True;V=[1,1,1]
  for step in range(8):
    op=r.choice(['v','v','v','v','v','wipe','rml','hand','one','back','none','inplace']);i=r.randrange(3)
    if op=='v':V[i]=r.randint(1,3);os.unlink(f'{B}/w/p{i}/src/v');open(f'{B}/w/p{i}/src/v','w').write(f'{V[i]}\n')
    if op=='wipe':sh(B+'/w',f'chmod -R u+w p{i}/d 2>/dev/null; rm -rf p{i}/d p{i}/e p{i}/.d p{i}/*.out')
    if op=='rml':sh(B+'/w',f'F=$(find p{i}/d p{i}/e p{i}/.d p{i}/t -type f ! -name keep | shuf -n1 --random-source=<(yes)); rm -f "$F"')
    if op=='hand':sh(B+'/w',f'F=$(find p{i}/d p{i}/e p{i}/.d -type f | sort | tail -1); [ -n "$F" ] && {{ rm -f "$F"; echo hand >"$F"; }}')
    if op=='one':vx(B+'/w','run',f'p{i}#b')
    if op=='back':V=[1,1,1];sh(B+'/w','git checkout -q .')
    if op=='inplace':V[i]=r.randint(1,3);sh(B+'/w',f'echo {V[i]} | dd of=p{i}/src/v conv=notrunc 2>/dev/null')
    if os.environ.get('REMOTE'):sh(B+'/w','rm -rf .vx/cache');shutil.rmtree('/tmp/sl-home'+str(os.getpid()),True)
    fl=r.choice([[],['--no-cache'],['--force'],['--cache-policy=local:r'],['--cache-policy=local:w']]) if os.environ.get('FLAGS') else []
    e,o=vx(B+'/w','run','b','--all',*fl);op+=' '.join(fl);runs+=1;hits+=len(re.findall('restored-remote|⇣|remote [0-9]+↓',o))
    C=f'{B}/c{step}';build(C,T)
    for j in range(3):open(f'{C}/p{j}/src/v','w').write(f'{V[j]}\n')
    e2,_=vx(C,'run','b','--all');a,b=snap(B+'/w'),snap(C);D={k:(a.get(k),b.get(k)) for k in set(a)|set(b) if a.get(k)!=b.get(k)}
    # by design: clean:false keeps older files, a `!` path is left alone, a scratch folder is nobody's
    D={k:v for k,v in D.items() if not(k[0]=='p' and k[1].isdigit() and (not T[int(k[1])][1] or '/tmpb' in k or (T[int(k[1])][0]=='neg' and '/tmp' in k)))}
    if e or e2 or D:bad+=1;ok=False;print(f'seed {seed} step {step} {op} p{i} V={V} {T} exit {e},{e2} {str(D)[:500]}'+(o[-500:] if e else ''),flush=True);break
    sh(B,'chmod -R u+w .');shutil.rmtree(C)
  if ok:sh(B,'chmod -R u+w .');shutil.rmtree(B)
print('remote hits',hits,'runs',runs,'bad',bad)
