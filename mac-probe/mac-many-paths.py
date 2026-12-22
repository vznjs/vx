#!/usr/bin/env python3
"""mac-many-paths.py <vx checkout>: sandboxed tasks whose grants or walls name many paths, and checkouts under everyday folder names (spaces, brackets, accents). Time of one start each. Any system."""
import os,json,subprocess,tempfile,shutil,sys,time,re
SRC=os.path.realpath(sys.argv[1]); E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); [E.pop(k,None) for k in('CI','GITHUB_ACTIONS')]
ONLY=(sys.argv+['']*2)[2]
T=os.path.realpath(tempfile.mkdtemp(prefix='mp',dir='/var/tmp'))
def ws(w,files,cfgs):
  os.makedirs(w+'/.vx');os.makedirs(w+'/node_modules/@vzn')
  for p in('vx','vx-sandbox'):os.symlink(f'{SRC}/packages/{p}',f'{w}/node_modules/@vzn/{p}')
  open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n");open(w+'/.gitignore','w').write('node_modules\ndist\n')
  for f,s in files.items():
    os.makedirs(os.path.dirname(w+'/'+f),exist_ok=True);open(w+'/'+f,'w').write(s)
  for d,t in cfgs.items():
    os.makedirs(w+'/'+d,exist_ok=True);open(f'{w}/{d}/vx.config.mjs','w').write('export default '+json.dumps(dict(tasks=t)))
def go(name,w,sel,show=6):
  def sh(c):
    t=time.time()
    try:r=subprocess.run(c,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=120);return r.returncode,r.stdout+r.stderr,time.time()-t
    except subprocess.TimeoutExpired:return 'TIMEOUT','',120
  sh('git init -q; git add -A; git -c user.name=a -c user.email=a@b commit -qm i');v=f'bun "{SRC}/packages/vx/src/bin.ts"'
  l=sh(v+' lock');r=sh(f"{v} run {sel} --no-cache --output-logs full");ok=r[0]==0
  print(f'{name:52} lock {l[0]} run {r[0]} {r[2]:.1f}s','' if ok else 'WRONG',flush=True)
  if not ok:print('   '+'\n   '.join(x[:230] for x in ((l[1] if l[0] else '')+r[1]).split('\n') if x.strip() and '::' not in x)[:show*230])
B=lambda c,r=['.'],w=['dist/'],**k:dict(exec=dict(command=c,sandbox=dict(allow=dict(read=r,write=w))),**k)
for n in(() if ONLY else (300,1000,2500)):
  w=f'{T}/pk{n}';ws(w,{**{f'packages/pkg-number-{i}/src/a':'x' for i in range(n)},'src/a':'1'},{**{f'packages/pkg-number-{i}':{'t':B('cat src/a')} for i in range(n)},'.':{'r':B('cat src/a; ls packages | wc -l')}});go(f'root task, {n} packages',w,'//#r');shutil.rmtree(w)
for n in(() if ONLY else (500,2000,5000)):
  w=f'{T}/rf{n}';ws(w,{f'p/src/components/file-{i}.test.ts':'x' for i in range(n)},{'p':{'t':B('cat src/components/*.test.ts | wc -c',['src/**/*.test.ts'])}});go(f'read pattern matching {n} files',w,'p#t');shutil.rmtree(w)
  w=f'{T}/do{n}';ws(w,{'p/src/a':'1','q/src/a':'1'},{'q':{'b':dict(B(f'i=0; while [ $i -lt {n} ]; do echo x > dist/chunk-name-$i.js; i=$((i+1)); done'),outputs=dict(files=['dist/**']))},'p':{'t':dict(B('ls ../q/dist | wc -l',['.']),dependsOn=['../q#b'] if 0 else ['q#b'])}});go(f'dependency with {n} output files',w,'p#t');shutil.rmtree(w)
  w=f'{T}/lit{n}';ws(w,{f'p/src/components/file-{i}.ts':'x' for i in range(n)},{'p':{'t':B('cat src/components/*.ts | wc -c',[f'src/components/file-{i}.ts' for i in range(n)])}});go(f'{n} files named one by one in read',w,'p#t');shutil.rmtree(w)
CFG={'packages/a':{'t':B('cat src/x.ts src/d/y.ts ../b/dist/o; echo hi > dist/f.js; mkdir -p dist/s; mv dist/f.js dist/s/g.js; cat dist/s/g.js',['src/**/*.ts','../b/dist/*'],['dist/**/*.js'])},'packages/sl':{'t':B('cat "src/app/[slug]/(group)/@modal/x.ts"; echo hi > dist/f; cat dist/f',['src/app/[[]slug]/**','src/app/(group)/a.ts'])}}
F={'packages/a/src/x.ts':'1\n','packages/a/src/d/y.ts':'2\n','packages/a/dist/k':'','packages/b/dist/o':'o','packages/sl/src/app/[slug]/(group)/@modal/x.ts':'s','packages/sl/src/app/(group)/a.ts':'t'}
for d in('plain','My Projects','a (copy)','repo [old]','c++','R&D','José','日本','it\'s','100%','a.b$c','#1','a{b}','x^y','~tmp','back\\slash','quo"te'):
  w=f'{T}/{d}/repo';ws(w,F,CFG);go(f'checkout under "{d}"',w,'t --all')
os.chdir('/');shutil.rmtree(T,ignore_errors=True)
