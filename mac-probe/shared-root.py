#!/usr/bin/env python3
"""N packages write into shared root folders at the same moment. BOX 0/1 compared with what each must leave. usage: shared-root.py [reps]"""
import os,sys,json,subprocess,tempfile,shutil,random
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null')
N=10; REPS=int(sys.argv[1]) if len(sys.argv)>1 else 3
S={ # shape: (command with N=name, outputs.workspaceFiles, write grants)
'dir':('mkdir -p ../../coverage/N && cat src/x > ../../coverage/N/r','coverage/N/**','../../coverage/N/'),
'dir-lit':('mkdir -p ../../coverage/N && cat src/x > ../../coverage/N/r','coverage/N/r','../../coverage/N/'),
'file':('mkdir -p ../../out && cat src/x > ../../out/N.tgz','out/N.tgz','../../out/N.tgz'),
'file-parent':('mkdir -p ../../out && cat src/x > ../../out/N.tgz','out/N.tgz','../../out/'),
'file-mv':('mkdir -p ../../out && cat src/x > ../../out/N.tmp && mv ../../out/N.tmp ../../out/N.tgz','out/N.tgz','../../out/'),
'deep':('mkdir -p ../../a/b/c/N/d && cat src/x > ../../a/b/c/N/d/r','a/b/c/N/**','../../a/b/c/N/'),
'glob':('mkdir -p ../../out && cat src/x > ../../out/N.1 && cat src/x > ../../out/N.2','out/N.*','../../out/N.*'),
'nogrant':('mkdir -p ../../out && cat src/x > ../../out/N.1','out/N.*',None),
'nogrant-dir':('mkdir -p ../../coverage/N && cat src/x > ../../coverage/N/r','coverage/N/**',None),
'nogrant-file':('mkdir -p ../../out && cat src/x > ../../out/N.tgz','out/N.tgz',None),
}
def sh(c,d,**k): return subprocess.run(c,shell=True,cwd=d,env=ENV,capture_output=True,text=True,**k)
def tree(d):
    o={}
    for r in('coverage','out','a'):
        for p,_,fs in os.walk(d+'/'+r):
            for f in fs: o[os.path.relpath(p+'/'+f,d)]=open(p+'/'+f).read()
    return o
bad=ok=0
for shape,(cmd,out,gr) in S.items():
  for box in (0,1):
    w=tempfile.mkdtemp(prefix='sr'); nm=[f'n{i}' for i in range(N)]
    sh('git init -q .; git config user.email a@b; git config user.name a; mkdir -p .vx node_modules/@vzn; for p in vx vx-sandbox; do ln -s /home/user/vx/packages/$p node_modules/@vzn/$p; done; printf "node_modules\\n/coverage\\n/out\\n/a\\n" >.gitignore',w)
    open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["packages/*"]}')
    open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
    for n in nm:
      p=f'{w}/packages/{n}'; os.makedirs(p+'/src'); open(p+'/src/x','w').write(n); json.dump({'name':n},open(p+'/package.json','w'))
      r=lambda s:s.replace('N',n)
      sb={'sandbox':{'allow':{'read':['src/'],**({'write':[r(gr)]} if gr else {})}}} if box else {}
      open(p+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':r(cmd),**sb},'cache':True,'inputs':{'files':['src/**']},'outputs':{'files':[],'workspaceFiles':[r(out)]}}}}))
    sh('git add -A',w); l=sh('vx lock',w)
    if l.returncode: print(shape,box,'LOCK',[x for x in (l.stdout+l.stderr).split(chr(10)) ][:14]); continue
    ver={n:n for n in nm}
    for rep in range(REPS):
      for step in ('clean','edit3','hit-missing','force'):
        if step=='clean': 
          for n in nm: ver[n]=f'{n}{rep}'; open(f'{w}/packages/{n}/src/x','w').write(ver[n])
          sh('rm -rf coverage out a',w)
        if step=='edit3':
          for n in random.sample(nm,3): ver[n]=f'{n}{rep}e'; open(f'{w}/packages/{n}/src/x','w').write(ver[n])
        if step=='hit-missing': sh('rm -rf coverage out a',w)
        q=sh('vx run --all t'+(' --force' if step=='force' else ''),w)
        t=tree(w); 
        want={}
        for n in nm:
          for f in {'dir':['coverage/N/r'],'dir-lit':['coverage/N/r'],'nogrant-dir':['coverage/N/r'],'deep':['a/b/c/N/d/r'],'glob':['out/N.1','out/N.2'],'nogrant':['out/N.1']}.get(shape,['out/N.tgz']): want[f.replace('N',n)]=ver[n]
        if q.returncode or t!=want:
          bad+=1
          e=[x for x in (q.stdout+q.stderr).split('\n') if any(k in x for k in('cannot','vx]','vx:','EXDEV','fix:','ENOENT','EROFS'))]
          print(shape,'BOX' if box else 'plain',rep,step,'rc',q.returncode,'files',len(t),'of',len(want),'wrong',[k for k in want if t.get(k)!=want[k]][:3],'extra',[k for k in t if k not in want][:3],e[:2]); 
          if rep==0 and bad<60: pass
        else: ok+=1
    shutil.rmtree(w)
print('ok',ok,'bad',bad)
