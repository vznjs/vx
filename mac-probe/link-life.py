# Random tasks whose outputs hold or are links, every step against a cold copy (--no-cache in a fresh folder). python3 link-life.py <first> <last>
import os,random,subprocess,sys,json,re,shutil
VX='/home/user/vx/packages';ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME='/tmp/ll-home')
# shape: command (V = version), outputs; the outputs never name a link itself (that is reported)
S={'in':('mkdir -p d/$V; echo $V >d/$V/f; ln -sfn $V d/cur',['d/**'],'d/cur/f'),'infile':('mkdir -p d; echo $V >d/f$V; ln -sfn f$V d/cur',['d/**'],'d/cur'),
'swap':('mkdir -p d; rm -rf d/x; if [ $((V%2)) = 0 ]; then ln -s y d/x; mkdir -p d/y; echo $V >d/y/f; else mkdir d/x; echo $V >d/x/f; fi',['d/**'],'d/x/f'),
'swapf':('mkdir -p d; rm -rf d/x; if [ $((V%2)) = 0 ]; then echo $V >d/y; ln -s y d/x; else echo $V >d/x; fi',['d/**'],'d/x'),
'src':('mkdir -p d; echo $V >d/f; ln -sfn ../src d/s',['d/**'],'d/s/v'),'star':('mkdir -p d/$V; echo $V >d/$V/f; ln -sfn d/$V cur1',['d/**','cur*'],'cur1/f'),
'deep':('mkdir -p d/a/b; echo $V >d/a/b/f; ln -sfn a/b d/s; ln -sfn s/f d/t',['d/**'],'d/s/f'),'two':('mkdir -p d e; echo $V >d/f; ln -sfn ../d e/l; ln -sfn ../d/f e/g',['d/**','e/**'],'e/g'),
'neg':('mkdir -p d/k; echo $V >d/f; echo n$V >d/k/n; ln -sfn k d/l',['d/**','!d/k/**'],'d/f'),'some':('mkdir -p d; for i in 1 2 3; do [ $i -le $V ] && ln -sfn ../src/v d/l$i; done; echo $V >d/f',['d/**'],'d/f')}
def sh(R,c):subprocess.run(c,shell=True,cwd=R,env=ENV,stderr=subprocess.DEVNULL)
def vx(R,*a):x=subprocess.run(['vx',*a],cwd=R,env=ENV,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=60);return x.returncode,x.stdout.decode()
def build(R,T):
  os.makedirs(R+'/.vx');os.makedirs(R+'/node_modules/@vzn');os.symlink(VX+'/vx',R+'/node_modules/@vzn/vx');open(R+'/.vx/workspace.ts','w').write('export default {}');open(R+'/.gitignore','w').write('node_modules\n.vx/cache\nd\ne\ncur*\nw\n')
  for i,(k,clean,dep) in enumerate(T):
    q=f'{R}/p{i}';os.makedirs(q+'/src');open(q+'/src/v','w').write('1\n');open(q+'/package.json','w').write('{"name":"p%d"}'%i);c,o,_=S[k]
    if dep is not None:c+=f'; cat ../p{dep}/{S[T[dep][0]][2]} >>'+{'infile':'d/f$V','swap':'d/x/f','swapf':'d/x','in':'d/$V/f','star':'d/$V/f','deep':'d/a/b/f'}.get(k,'d/f')
    t={'cache':True,'exec':{'command':'set -e; V=$(cat src/v); '+c},'inputs':{'files':['src/**']},'outputs':{'files':o,'clean':clean}}
    if dep is not None:t['dependsOn']=[f'p{dep}#b']
    open(q+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'b':t}}))
  sh(R,'git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm i');return vx(R,'lock')
def snap(R):
  s={}
  for d,ds,fs in os.walk(R):
    ds[:]=[x for x in ds if x not in('.vx','.git','node_modules')]
    for f in fs+ds:
      p=d+'/'+f;s[os.path.relpath(p,R)]='->'+os.readlink(p) if os.path.islink(p) else '/' if os.path.isdir(p) else open(p).read()
  return s
runs=bad=0
for seed in range(int(sys.argv[1]),int(sys.argv[2])+1):
  r=random.Random(seed);T=[]
  for i in range(3):T.append((r.choice(list(S)),r.random()<.8,r.randrange(i) if i and r.random()<.6 else None))
  B=f'/tmp/ll/{seed}';shutil.rmtree(B,True);e,o=build(B+'/w',T)
  if e:print(seed,T,'LOCK',o[:400]);continue
  ok=True;V=[1,1,1]
  for step in range(8):
    op=r.choice(['v','v','v','v','wipe','rml','none']);i=r.randrange(3)
    if op=='v':V[i]=r.randint(1,3);open(f'{B}/w/p{i}/src/v','w').write(f'{V[i]}\n')
    if op=='wipe':sh(B+'/w',f'rm -rf p{i}/d p{i}/e p{i}/cur1')
    if op=='rml':sh(B+'/w',f'find p{i}/d p{i}/e -type l -delete')
    e,o=vx(B+'/w','run','b','--all');runs+=1
    C=f'{B}/c{step}';build(C,T)
    for j in range(3):open(f'{C}/p{j}/src/v','w').write(f'{V[j]}\n')
    e2,_=vx(C,'run','b','--all');a,b=snap(B+'/w'),snap(C);D={k:(a.get(k),b.get(k)) for k in set(a)|set(b) if a.get(k)!=b.get(k)}
    # clean:false keeps older files by design
    D={k:v for k,v in D.items() if not(v[1] is None and not T[int(k[1])][1])}
    if e or e2 or D:bad+=1;ok=False;print(f'seed {seed} step {step} {op} p{i} V={V} {T} exit {e},{e2} {str(D)[:500]}'+(o[-500:] if e else ''),flush=True);break
    shutil.rmtree(C)
  if ok:shutil.rmtree(B)
print('runs',runs,'bad',bad)
