# One output `x` that is a file, a folder, an empty folder, a link... depending on the version; each spelling; build A, build B, back to A, B from a wipe: against what the command itself leaves. python3 kinds.py <spelling>
import os,subprocess,sys,json,re,shutil,itertools
VX='/home/user/vx/packages';ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',HOME='/tmp/kinds-home')
K={'file':'echo f$V >x','exec':'echo e >x; chmod 755 x','dir':'mkdir x; echo d$V >x/a','deep':'mkdir -p x/s/t; echo d$V >x/s/t/a','empty':'mkdir x','lfile':'mkdir z; echo $V >z/f; ln -s z/f x','dirlink':'mkdir x; echo 1 >x/a; ln -s a x/l','none':'true','dot':'mkdir x; echo h >x/.h','emptysub':'mkdir -p x/e; echo $V >x/a','ro':'mkdir x; echo r >x/a; chmod 444 x/a'}
sp=json.loads(sys.argv[1]);R=f'/tmp/kinds/{abs(hash(sys.argv[1]))}';shutil.rmtree(R,True)
os.makedirs(R+'/.vx');os.makedirs(R+'/node_modules/@vzn');os.symlink(VX+'/vx',R+'/node_modules/@vzn/vx');open(R+'/.vx/workspace.ts','w').write('export default {}');open(R+'/.gitignore','w').write('node_modules\n.vx/cache\nx\nz\nk\n')
pairs=list(itertools.permutations(K,2))
def run(*a):x=subprocess.run(['vx',*a],cwd=R,env=ENV,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);return x.returncode,x.stdout.decode()
for a,b in pairs:
  q=f'{R}/{a}-{b}';os.makedirs(q);open(q+'/package.json','w').write(json.dumps({'name':f'{a}-{b}'}))
  open(q+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'b':{'cache':True,'exec':{'command':f'V=$(cat v); rm -rf x z; if [ $V = 1 ]; then {K[a]}; else {K[b]}; fi'},'inputs':{'files':['v']},'outputs':{'files':sp+['z/**']}}}}))
  open(q+'/v','w').write('1')
def snap(q):
  s={}
  for top in('x','z'):
    p=f'{q}/{top}'
    if not os.path.lexists(p):continue
    todo=[p]
    while todo:
      p=todo.pop();n=os.path.relpath(p,q)
      if os.path.islink(p):s[n]='->'+os.readlink(p)
      elif os.path.isdir(p):s[n]='/';todo+=[p+'/'+f for f in os.listdir(p)]
      else:s[n]=open(p).read()+oct(os.stat(p).st_mode&0o777)
  return s
subprocess.run('git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm i',shell=True,cwd=R,env=ENV)
e,o=run('lock')
if e:print(sp,'LOCK',o[:500]);sys.exit()
want={};bad=0
for step,v in enumerate([1,2,1,2,0,1,0,2,1]):
  if v==0:
    for a,b in pairs:subprocess.run(['rm','-rf','x','z'],cwd=f'{R}/{a}-{b}')
    continue
  for a,b in pairs:open(f'{R}/{a}-{b}/v','w').write(str(v))
  e,o=run('run','b','--all','--output-logs','full')
  if e:print(sp,'step',step,'exit',e,'\n'.join(l for l in o.split('\n') if re.search('fail|✗|cannot|refus|warn|not cached',l))[:120]);
  for a,b in pairs:
    s=snap(f'{R}/{a}-{b}');w=want.setdefault((a,b,v),s)
    if s!=w and bad<12:bad+=1;print(sp,'step',step,'v',v,a,b,'got',s,'want',w)
print(sp,'done',bad, re.findall('cache +local.*',o))
