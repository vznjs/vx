# The same task spelled two ways the docs call equal must do the same: outputs/inputs spellings, over build 1, 2, back to 1, wipe. python3 two-spell.py
import os,subprocess,json,re,shutil
VX='/home/user/vx/packages';ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME='/tmp/ts-home')
CMD={'plain':'mkdir -p dist/a; echo $V >dist/f; echo $V >dist/a/g$V; echo $V >dist/.h; mkdir -p dist/e','link':'mkdir -p dist/v$V; echo $V >dist/v$V/f; ln -sfn v$V dist/cur; cp dist/cur/f dist/f','linkup':'mkdir -p dist; echo $V >dist/f; ln -sfn ../src dist/src; ln -sf ../v dist/v'}
OUT=[['dist/**'],['dist'],['dist/'],['./dist/**'],['dist//**'],['{dist,nope}/**'],['d*/**'],['dist/**/*','dist/**/.*'],['dist/**','dist'],['dist/**','dist/f'],['dist/f','dist/**'],['dist/**','!dist/zz'],['dis[t]/**'],['**/dist/**'],['dist/cur','dist/**'],['dist/**','dist/cur/**'],['dist','dist/cur/f']]
R='/tmp/two-spell';shutil.rmtree(R,True);os.makedirs(R+'/.vx');os.makedirs(R+'/node_modules/@vzn');os.symlink(VX+'/vx',R+'/node_modules/@vzn/vx');open(R+'/.vx/workspace.ts','w').write('export default {}');open(R+'/.gitignore','w').write('node_modules\n.vx/cache\ndist\n')
P=[]
for k,c in CMD.items():
  for i,o in enumerate(OUT):
    if k!='link' and any('cur' in x for x in o):continue
    n=f'{k}{i}';q=f'{R}/{n}';os.makedirs(q+'/src');open(q+'/src/x','w').write('x');open(q+'/v','w').write('1');open(q+'/package.json','w').write('{"name":"%s"}'%n)
    open(q+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'b':{'cache':True,'exec':{'command':'V=$(cat v); '+c},'inputs':{'files':['v']},'outputs':{'files':o}}}}));P.append((k,i,n))
def snap(q):
  s={}
  for d,ds,fs in os.walk(q+'/dist'):
    for f in fs+ds:
      p=d+'/'+f;s[os.path.relpath(p,q)]='->'+os.readlink(p) if os.path.islink(p) else '/' if os.path.isdir(p) else open(p).read().strip()
  return s
def vx(*a):x=subprocess.run(['vx',*a],cwd=R,env=ENV,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);return x.returncode,x.stdout.decode()
subprocess.run('git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm i',shell=True,cwd=R,env=ENV);e,o=vx('lock')
if e:print(o[:1500]);raise SystemExit
want={}
for st,v in enumerate([1,2,1,'w',1,'w',2,1,3]):
  if v=='w':
    for _,_,n in P:shutil.rmtree(f'{R}/{n}/dist',True)
    continue
  for _,_,n in P:open(f'{R}/{n}/v','w').write(str(v))
  e,o=vx('run','b','--all');
  if e:print('step',st,'exit',e,o[-1200:])
  for k,i,n in P:
    s=snap(f'{R}/{n}');w=want.setdefault((k,v),s)
    if s!=w:print('step',st,'v',v,k,OUT[i],{x:(s.get(x),w.get(x)) for x in set(s)|set(w) if s.get(x)!=w.get(x)})
  print('step',st,re.findall('cache +local.*',o))
