#!/usr/bin/env python3
"""Every way to read x form of read grant x place. A sandboxed task that passed must print what it prints unsandboxed;
a failed one is given its own advice (fix: line, else notes) up to 5 rounds and must end there too."""
import os,sys,json,subprocess,tempfile,shutil,re
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
X_=json.loads(os.environ.get('SBX','{}'))
BASE=tempfile.mkdtemp(prefix='rk',dir='/var/tmp'); HOME=BASE+'/home'; ENV['HOME']=HOME
WS=BASE+'/ws'; os.makedirs(WS+'/.vx'); os.makedirs(HOME)
def sh(c): return subprocess.run(c,shell=True,cwd=WS,env=ENV,capture_output=True,text=True)
sh('git init -q .; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore')
open(WS+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
open(WS+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
PL={'own':('D','{w}/p/{i}/D'),'root':('../../D{i}','{w}/D{i}'),'sib':('../s{i}/D','{w}/p/s{i}/D'),'home':('~/t{i}/D','{h}/t{i}/D'),'abs':('{b}/o{i}/D','{b}/o{i}/D'),'link':('L','{w}/x{i}/D'),'filelink':('F','{w}/x{i}/D')}
FORM={'none':None,'dir':'{d}/','lit':'{d}','file':'{d}/f.js','star':'{d}/*','ext':'{d}/*.js','deep':'{d}/**','deepext':'{d}/**/*.js','brace':'{d}/{{f,g}}.js','sub':'{d}/s/'}
OP={'cat':'cat "$X/f.js"','two':'cat "$X/f.js" "$X/s/h.js" "$X/n.txt"','soft':'cat "$X/f.js" 2>/dev/null || echo fallback','softdeep':'cat "$X/s/h.js" 2>/dev/null || echo fallback','ls':'ls "$X"','lssoft':'ls "$X" 2>/dev/null || echo none','find':'cd "$X" && find . -type f | sort','glob':'for f in "$X"/*.js; do echo "$(basename "$f")"; done','test':'test -f "$X/n.txt" && echo yes || echo no','cp':'cp -r "$X" "$TMPDIR/c" && ls "$TMPDIR/c"','py':"python3 -c \"import os,sys; print(sorted(os.listdir(sys.argv[1])), open(sys.argv[1]+'/f.js').read())\" \"$X\"",'bunimp':'bun -e "console.log((await import(require(\'path\').resolve(process.argv[1],\'f.js\'))).default)" "$X"','absent':'cat "$X/nope" 2>/dev/null || echo fallback'}
cases=[(p,f,o) for p in PL for f in FORM for o in OP if not(len(sys.argv)>1 and not re.search(sys.argv[1],f'{p}/{f}/{o}'))]
tot={}; B=64
def frame(txt,i):
  m=re.search(rf'^└─ p/?{i}#t ── \S+ (.*)$',txt,re.M)
  if not m: return None
  fr=txt[:m.start()].rsplit('┌─',1)[1]; o=re.search(r'├─ OUTPUT ─+\n(.*?)(?=\n├─ |\Z)',fr,re.S)
  return m[1],fr,'\n'.join(x for x in (o[1] if o else '').split('\n') if x.strip())
for b in range(0,len(cases),B):
  sh(f'rm -rf p x* D* {HOME}/t* {BASE}/o*'); st={}; n=len(cases[b:b+B])
  def conf(i,box):
    p,f,o=cases[b+i]; g,real=(x.format(w=WS,i=i,h=HOME,b=BASE) for x in PL[p]); d=f'{WS}/p/{i}'
    X=real if p in('home','abs') else g
    if not os.path.exists(real):
      os.makedirs(real+'/s')
      for k in('f.js','g.js','s/h.js'): open(real+'/'+k,'w').write('export default "%s"\n'%k)
      open(real+'/n.txt','w').write('n\n')
    if not os.path.exists(d+'/src'):
      os.makedirs(d+'/src'); open(d+'/src/a','w').write('1'); open(d+'/package.json','w').write('{"name":"p%d","type":"module"}'%i)
      if p=='link': os.symlink(f'../../x{i}/D',d+'/L')
      if p=='filelink':
        os.makedirs(d+'/F')
        for k in('f.js','g.js','n.txt'): os.symlink(f'../../../x{i}/D/'+k,d+'/F/'+k)
        os.symlink(f'../../../x{i}/D/s',d+'/F/s')
    if i not in st: st[i]={'read':['src/']+([FORM[f].format(d=g)] if FORM[f] else []),'write':[],'done':None,'log':[]}
    a={'read':st[i]['read'],**({'write':st[i]['write']} if st[i]['write'] else {})}
    open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':f'X="{X}"; '+OP[o],**({'sandbox':{**X_,'allow':a}} if box else {})}}}}))
  for i in range(n): conf(i,0)
  sh('git add -A; vx lock'); q=sh('vx run --all t --output-logs full 2>&1').stdout
  want={i:frame(q,i) for i in range(n)}
  for rnd in range(6):
    live=[i for i in range(n) if i not in st or st[i]['done'] is None]
    if not live: break
    for i in live: conf(i,1)
    l=sh('git add -A; vx lock')
    while l.returncode:
      k=set(re.findall(r'p/(\d+)/vx\.config',l.stdout+l.stderr))
      if not k: print('LOCK',(l.stdout+l.stderr)[:500]); break
      for x in k:
        x=int(x); st[x]['done']='lockrefused' if rnd else 'skip'; st[x]['log'].append((l.stdout+l.stderr)[:400]); shutil.rmtree(f'{WS}/p/{x}')
      l=sh('vx lock')
    q=sh('vx run --all t --output-logs full 2>&1').stdout
    for i in live:
      if st[i]['done']: continue
      r=frame(q,i)
      if not r: st[i]['done']='noframe'; continue
      if r[0].startswith('success'):
        same=r[2]==(want[i] or ('','',''))[2]; note='vx:' in r[1]
        st[i]['done']=f'ok{rnd}' if same else 'DIFFERS'+('+note' if note else ''); 
        if not same: st[i]['log'].append((want[i][2][:120],r[2][:120]))
        continue
      fx=re.findall(r'fix: exec\.sandbox\.allow: \{(.*?)\}\s*(?:$|,)',r[1],re.M) or re.findall(r'allow: \{ (read: \[.*?\]) \}',r[1])
      st[i]['log'].append((r[0],fx)); got=False
      for a in fx:
        for k,v in re.findall(r'(read|write): \[(.*?)\]',a):
          for x in re.findall(r"'([^']*)'",v):
            if x not in st[i][k]: st[i][k].append(x); got=True
      if not got: st[i]['done']='sameasplain' if want[i] and want[i][0]==r[0] else 'noadvice'; st[i]['log'].append(r[1][-600:])
    for i in range(n):
      if st[i]['done'] and os.path.exists(f'{WS}/p/{i}'): shutil.rmtree(f'{WS}/p/{i}')
  for i in range(n):
    r=st[i]['done'] or 'loops'; tot[r]=tot.get(r,0)+1
    if not r.startswith('ok') and r!='skip': print(r,'/'.join(cases[b+i]),st[i]['read'],st[i]['write'],st[i]['log'][-2:])
print(len(cases),tot)
shutil.rmtree(BASE)
