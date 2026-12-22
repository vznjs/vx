# Two copies of one random workspace, one sandboxed: same edits, same runs; files and verdicts must match.
# python3 twin.py <first seed> <last seed>
import os,random,subprocess,sys,json,re,shutil
VX='/Users/runner/vxsrc/packages'
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
SCRIPT='''import crypto from 'node:crypto';import fs from 'node:fs';import path from 'node:path'
const [,,spec]=process.argv;const s=JSON.parse(Buffer.from(spec,'base64'));let acc=''
const walk=d=>{if(!fs.existsSync(d))return;for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){const p=d+'/'+e.name;e.isDirectory()?walk(p):acc+=p.replace(/^\\W+/,'')+'='+fs.readFileSync(p,'utf8')+';'}}
for(const r of s.reads)walk(r)
const h=crypto.createHash('md5').update(acc).digest('hex').slice(0,8);const v=fs.readFileSync('src/a','utf8').trim()
if(s.rm)fs.rmSync(s.rm,{recursive:true,force:true})
for(const f of s.files){fs.mkdirSync(path.dirname(f),{recursive:true});
 if(s.mode=='tmp'){fs.writeFileSync(f+'.tmp',s.n+h);fs.renameSync(f+'.tmp',f)}else if(s.mode=='app'&&fs.existsSync(f))fs.appendFileSync(f,'+'+v);else fs.writeFileSync(f,s.n+h)}
if(s.link){fs.rmSync(s.link,{force:true});fs.symlinkSync(path.basename(s.files[0]),s.link)}
if(s.extra&&+v%2)fs.writeFileSync(s.extra,h)
console.log(s.n,h);if(s.fail&&v.endsWith('3'))process.exit(3)
'''
def gen(rng):
  P=rng.randint(2,4);ts=[]
  for p in range(P):
    for t in range(rng.randint(1,3)):
      n=f't{t}';o=f'o{t}';kind=rng.choice(['dir','dir','glob','neg','file','deep','dot','root'])
      d=dict(p=p,t=n,kind=kind,clean=rng.random()<.7,cache=rng.random()<.85,mode=rng.choice(['plain','plain','tmp','app']),fail=rng.random()<.2,link=False,rm=False,retries=rng.choice([0,0,1]),extra=False)
      if kind=='dir':d.update(files=[f'{o}/a.txt',f'{o}/sub/b.txt'],out=[f'{o}/**'],w=[f'{o}/'],link=rng.random()<.3 and f'{o}/ln',rm=rng.random()<.5 and o,extra=rng.random()<.4 and f'{o}/x.txt')
      if kind=='glob':d.update(files=[f'{o}/a.js',f'{o}/s/b.js'],out=[f'{o}/**/*.js'],w=[f'{o}/'])
      if kind=='neg':d.update(files=[f'{o}/a.js',f'{o}/c/z'],out=[f'{o}/**',f'!{o}/c/**'],w=[f'{o}/'])
      if kind=='file':d.update(files=[f'{o}.txt'],out=[f'{o}.txt'],w=[f'{o}.txt'],);d['mode']='plain'
      if kind=='deep':d.update(files=[f'gen/{o}/x/a',f'gen/{o}/x/b'],out=[f'gen/{o}/x/**'],w=[f'gen/{o}/x/'])
      if kind=='dot':d.update(files=[f'.{o}/a',f'.{o}/.h/b'],out=[f'.{o}/**'],w=[f'.{o}/'],rm=rng.random()<.5 and f'.{o}')
      if kind=='root':d.update(files=[f'{o}/a.txt',f'{o}2/b'],out=[f'{o}/**',f'{o}2/**'],w=['.'],rm=rng.random()<.5 and o)
      if d['mode']=='app' and d['clean']:d['mode']='plain'
      if d['mode']=='app' :d['rm']=False
      d['deps']=[i for i in range(len(ts)) if rng.random()<.35 and ts[i]['kind']!='neg']
      ts.append(d)
  return P,ts
def base(f):return f.split('/')[0] if not f.startswith('gen/') else '/'.join(f.split('/')[:3])
def build(R,P,ts,box):
  os.makedirs(R+'/.vx');os.makedirs(R+'/node_modules/@vzn')
  for p in('vx','vx-sandbox'):os.symlink(f'{VX}/{p}',f'{R}/node_modules/@vzn/{p}')
  open(R+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
  open(R+'/.gitignore','w').write('node_modules\n.vx/cache\no?\no??\ngen\n.o?\n*.txt\n')
  import base64
  for p in range(P):
    os.makedirs(f'{R}/p{p}/src');open(f'{R}/p{p}/src/a','w').write('0');open(f'{R}/p{p}/run.mjs','w').write(SCRIPT);open(f'{R}/p{p}/package.json','w').write('{"name":"p%d","type":"module"}'%p)
    T={}
    for t in ts:
      if t['p']!=p:continue
      reads=['src']
      gr=['src/','run.mjs','package.json']
      for i in t['deps']:
        u=ts[i]
        for f in sorted({base(f) for f in u['files']}):
          r=f if u['p']==p else f'../p{u["p"]}/{f}'
          if not r.endswith('.txt'):reads.append(r);gr.append(r+'/')
      if t['w']==['.']:gr=['.']+[g for g in gr if g.startswith('../')]
      if box=='wide':gr=['.']+[g for g in gr if g.startswith('../')]
      spec=base64.b64encode(json.dumps(dict(n=f"{p}{t['t']}",reads=reads,files=t['files'],rm=t['rm'],mode=t['mode'],link=t['link'],extra=t['extra'],fail=t['fail'])).encode()).decode()
      ex=dict(command=f'node run.mjs {spec}',retries=t['retries'])
      if box:ex['sandbox']=dict(allow=dict(read=gr,write=t['w']))
      T[t['t']]=dict(exec=ex,inputs=dict(files=['src/**','run.mjs']),outputs=dict(files=t['out'],clean=t['clean']),cache=t['cache'],dependsOn=[f"p{ts[i]['p']}#{ts[i]['t']}" if ts[i]['p']!=p else ts[i]['t'] for i in t['deps']])
    open(f'{R}/p{p}/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T},indent=1))
  subprocess.run('git init -q;git add -A;git -c user.name=a -c user.email=a@b commit -qm x',shell=True,cwd=R,env=ENV)
  return subprocess.run(['vx','lock'],cwd=R,env=ENV,capture_output=True,text=True)
def tree(R):
  o={}
  for d,ds,fs in os.walk(R):
    ds[:]=[x for x in ds if x not in('.git','.vx','node_modules')]
    for f in fs:
      p=os.path.join(d,f)
      if f=='vx.lock.json' or f=='vx.config.mjs':continue
      o[p[len(R)+1:]]=('->'+os.readlink(p)) if os.path.islink(p) else open(p,errors='replace').read()+oct(os.stat(p).st_mode&0o777)
  return o
def run(R,args):
  r=subprocess.run(['vx','run',*args],cwd=R,env=ENV,capture_output=True,text=True)
  j=json.loads(subprocess.run(['vx','last','--format','json'],cwd=R,env=ENV,capture_output=True,text=True).stdout)
  T=j.get('tasks') or j['run']['tasks']
  return r.returncode,{t.get('project','')+'#'+t['task']:t['status'] for t in T},r.stdout+r.stderr
ok=0
for seed in range(int(sys.argv[1]),int(sys.argv[2])+1):
  rng=random.Random(seed);P,ts=gen(rng);B=f'/tmp/twin/{seed}';shutil.rmtree(B,ignore_errors=True);RR=[B+'/plain',B+'/box'];wide=rng.random()<.3
  L=[build(R,P,ts,b) for R,b in zip(RR,[None,'wide' if wide else 'narrow'])]
  if any(l.returncode for l in L):print(seed,'LOCK',[ (l.stdout+l.stderr)[:300] for l in L]);continue
  names=sorted({t['t'] for t in ts});vals=[{} for _ in range(P)];bad=False
  for step in range(7):
    op=rng.choice(['edit','edit','edit','wipe','none','force']);args=names+['--all']
    p=rng.randrange(P);v=str(rng.randint(0,4));w=rng.choice(ts)
    for R in RR:
      if op=='edit':open(f'{R}/p{p}/src/a','w').write(v)
      if op=='wipe':
        q=f"{R}/p{w['p']}/{base(w['files'][0])}"
        shutil.rmtree(q) if os.path.isdir(q) else os.path.exists(q) and os.remove(q)
    if op=='force':args=args+['--force']
    a,b=run(RR[0],args),run(RR[1],args);ta,tb=tree(RR[0]),tree(RR[1])
    if a[:2]!=b[:2] or ta!=tb:
      print(seed,step,op,'DIFF',a[0],b[0],{k:(a[1].get(k),b[1].get(k)) for k in a[1] if a[1].get(k)!=b[1].get(k)},[ (k,ta.get(k),tb.get(k)) for k in sorted(set(ta)|set(tb)) if ta.get(k)!=tb.get(k)][:4]);open(B+'/box.log','w').write(b[2]);open(B+'/plain.log','w').write(a[2]);print('   BOX',re.sub(r'\n+','\n   | ','\n'.join(l for l in b[2].split('\n') if re.search('deny|fix:|rror|vx:|ot permitted|enied|No such',l)))[:1500]);bad=True;break
    ok+=1
  if not bad:shutil.rmtree(B)
print('ok steps',ok)
