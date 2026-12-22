# Plain and sandboxed copies of a workspace whose tasks read and write outside their project. python3 outside.py <first> <last>
import os,random,subprocess,sys,json,re,shutil
VX='/home/user/vx/packages';ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME='/tmp/outside-home')
def gen(r):
  T=[]
  for p in range(r.randint(2,4)):
    kind=r.choice(['dir','file','glob','two'])
    b={'dir':f'gen/p{p}/','file':f'gen/f{p}.json','glob':f'gen/g{p}/','two':f'gen/p{p}/'}[kind]
    outs={'dir':[f'gen/p{p}/**'],'file':[f'gen/f{p}.json'],'glob':[f'gen/g{p}/**/*.js'],'two':[f'gen/p{p}/**',f'api/p{p}/**']}[kind]
    files={'dir':[f'gen/p{p}/a',f'gen/p{p}/s/b'],'file':[f'gen/f{p}.json'],'glob':[f'gen/g{p}/a.js',f'gen/g{p}/s/b.js'],'two':[f'gen/p{p}/a',f'api/p{p}/z']}[kind]
    w=[b]+([f'api/p{p}/'] if kind=='two' else [])
    T.append(dict(p=p,outs=outs,files=files,w=w,inp=r.sample(['shared/*.cfg','shared/deep/**','root.txt'],r.randint(1,3)),deps=[i for i in range(p) if r.random()<.5],clean=r.random()<.7,own=r.random()<.5))
  return T
G={'shared/*.cfg':('shared/','cat ../shared/*.cfg'),'shared/deep/**':('shared/deep/','find ../shared/deep -type f | sort | xargs cat'),'root.txt':('root.txt','cat ../root.txt')}
def build(R,T,box):
  for d in('.vx','node_modules/@vzn','shared/deep/x'):os.makedirs(f'{R}/{d}')
  for p in('vx','vx-sandbox'):os.symlink(f'{VX}/{p}',f'{R}/node_modules/@vzn/{p}')
  open(R+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
  open(R+'/.gitignore','w').write('node_modules\n.vx/cache\n.vx/*.lock\ngen\napi\nout\n')
  for f in('shared/a.cfg','shared/deep/x/d','root.txt'):open(f'{R}/{f}','w').write('0\n')
  for t in T:
    q=f'{R}/p{t["p"]}';os.makedirs(q);open(q+'/src','w').write('0\n');open(q+'/package.json','w').write('{"name":"p%d"}'%t['p'])
    rd=['.']+[('../'+G[i][0]) for i in t['inp']];c='A=$( { cat src; '+'; '.join(G[i][1] for i in t['inp'])
    for i in t['deps']:
      rd+=['../'+x for x in T[i]['w']];c+='; cat '+' '.join('../'+f for f in T[i]['files'])
    c+='; } | md5sum | cut -c1-8) || exit 9; '+' && '.join(f'mkdir -p $(dirname ../{f}) && echo $A >../{f}' for f in t['files'])
    if t['own']:c+=' && mkdir -p out && echo $A >out/o'
    e={'command':c}
    if box:e['sandbox']={'allow':{'read':rd,'write':['../'+w for w in t['w']]+(['out/'] if t['own'] else [])}}
    k={'exec':e,'cache':True,'dependsOn':[f'p{i}#b' for i in t['deps']],'inputs':{'files':['src'],'workspaceFiles':t['inp']},'outputs':{'files':['out/**'] if t['own'] else [],'workspaceFiles':t['outs'],'clean':t['clean']}}
    open(q+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'b':k}}))
  sh(R,'git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm i')
  o=vx(R,'lock');return o
def sh(R,c):subprocess.run(c,shell=True,cwd=R,env=ENV)
def vx(R,*a):
  x=subprocess.run(['vx',*a],cwd=R,env=ENV,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=60);return x.returncode,x.stdout.decode()
def snap(R):
  s={}
  for top in ['gen','api','shared','root.txt']+[f'p{i}' for i in range(4)]:
    if os.path.isfile(f'{R}/{top}'):s[top]=open(f'{R}/{top}').read()
    for d,ds,fs in os.walk(f'{R}/{top}'):
      s[os.path.relpath(d,R)+'/']=''
      for f in fs:
        if f not in('vx.config.mjs','vx.lock.json'):s[os.path.relpath(d+'/'+f,R)]=open(d+'/'+f).read()
  return s
def verdict(o):
  m=re.search(r'tasks +(.*)\n',o);c=re.search(r'cache +((?:local|none|remote).*)\n',o);return (m and m[1],c and c[1])
runs=bad=0
for seed in range(int(sys.argv[1]),int(sys.argv[2])+1):
  r=random.Random(seed);T=gen(r);B=f'/tmp/outside/{seed}';shutil.rmtree(B,True);L=[build(f'{B}/{x}',T,x=='b') for x in 'pb']
  if L[0][0] or L[1][0]:print(seed,'LOCK',L[0][0],L[1][0],[l[1][:300] for l in L]);continue
  ok=True
  for step in range(9):
    op=r.choice(['none','src','cfg','deep','add','rmgen','rmall','junk','edit','back','one']);v=str(r.randint(0,2));t=r.choice(T)
    c={'none':':','src':f'echo {v} >p{t["p"]}/src','cfg':f'echo {v} >shared/a.cfg','deep':f'echo {v} >shared/deep/x/d','add':f'echo {v} >shared/n{v}.cfg','rmgen':'rm -rf '+t['w'][0],'rmall':'rm -rf gen api p*/out','junk':f'mkdir -p gen/p{t["p"]}; echo j >gen/p{t["p"]}/junk','edit':f'test -f {t["files"][0]} && echo e >{t["files"][0]}','back':'git checkout -q .; git clean -qfd','one':':'}[op]
    O=[]
    for x in 'pb':
      sh(f'{B}/{x}',c);e,o=vx(f'{B}/{x}','run',f'p{t["p"]}#b' if op=='one' else 'b',*([] if op=='one' else ['--all']));O.append((e,verdict(o),snap(f'{B}/{x}'),o))
    runs+=1
    if O[0][:3]!=O[1][:3]:
      bad+=1;ok=False;d={k:(O[0][2].get(k),O[1][2].get(k)) for k in set(O[0][2])|set(O[1][2]) if O[0][2].get(k)!=O[1][2].get(k)}
      print(f'seed {seed} step {step} {op}: plain {O[0][:2]} box {O[1][:2]} {str(dict(list(d.items())[:4]))[:500]}\n'+(O[1][3][-1200:] if O[1][0] else ''));break
  if ok:shutil.rmtree(B)
print('runs',runs,'different',bad)
