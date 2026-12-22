# A workspace of N packages under the Mac terminal's own limit of 256 open files: build, hits, restore, edits under watch, plain and sandboxed.
# python3 mac-files256.py <vx checkout> [packages=300]      (Linux too)
import os,subprocess,sys,json,tempfile,shutil,time,signal,resource
SRC=os.path.realpath(sys.argv[1]);N=int(sys.argv[2]) if len(sys.argv)>2 else 300;hard=resource.getrlimit(resource.RLIMIT_NOFILE)[1];resource.setrlimit(resource.RLIMIT_NOFILE,(256,hard))
os.environ.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1');[os.environ.pop(k,None) for k in('CI','GITHUB_ACTIONS')]
BIN=['bun',SRC+'/packages/vx/src/bin.ts']
for box in (False,True):
  W=os.path.realpath(tempfile.mkdtemp(prefix='f256'));os.environ['HOME']=tempfile.mkdtemp(prefix='h256')
  def put(p,s):
    p=W+'/'+p;os.makedirs(os.path.dirname(p),exist_ok=True);open(p,'w').write(s)
  def sh(*c,t=100):
    r=subprocess.run(c,cwd=W,capture_output=True,text=True,timeout=t);return r.returncode,r.stdout+r.stderr
  put('.vx/workspace.ts',f"import {{ sandbox }} from '{SRC}/packages/vx-sandbox/src/index.ts'\nexport default {{ plugins: [sandbox()] }}\n");put('.gitignore','dist\n');put('package.json','{"name":"root"}')
  for i in range(N):
    put(f'p{i}/package.json',f'{{"name":"p{i}"}}')
    for k in range(12):put(f'p{i}/src/d{k}/f',f'{i} {k}\n')
    put(f'p{i}/vx.config.mjs','export default {tasks:{t:{exec:{command:"mkdir -p dist/a/b dist/c && cat src/*/f > dist/a/b/o && cp dist/a/b/o dist/c/o"%s},inputs:{files:["src/**"]},outputs:{files:["dist/**"]},cache:true}}}'%(",sandbox:{allow:{read:['.'],write:['dist/']}}" if box else ''))
  sh('git','init','-q');sh('git','add','-A');sh('git','-c','user.name=a','-c','user.email=a@b','commit','-qm','x')
  def right():
    bad=[i for i in range(N) if (lambda p:not os.path.exists(p) or open(p).read()!=''.join(open(W+f'/p{i}/src/d{k}/f').read() for k in sorted(range(12),key=str)))(W+f'/p{i}/dist/c/o')];return 'right' if not bad else f'WRONG {bad[:5]}'
  def go(n,*a):
    t=time.time();c,o=sh(*BIN,*a);bad=[l for l in o.split('\n') if any(w in l for w in('EMFILE','too many','warn','✗','ENFILE'))][:4];print('boxed' if box else 'plain',n,'exit',c,f'{time.time()-t:.1f}s',right() if a[0]=='run' else '',[l.strip() for l in o.split('\n') if l.strip().startswith('cache ')],bad,flush=True)
  go('lock','lock');go('build','run','t','--all');go('hits','run','t','--all')
  for i in range(N):shutil.rmtree(W+f'/p{i}/dist',ignore_errors=True)
  go('restore','run','t','--all')
  for i in range(N):put(f'p{i}/src/d3/f','new\n')
  go('all edited','run','t','--all');go('forced, 64 at once','run','t','--all','--force','--concurrency','64')
  lg=open(W+'/../w.log','w+');p=subprocess.Popen(BIN+['watch','t','--all'],cwd=W,stdout=lg,stderr=subprocess.STDOUT,start_new_session=True);time.sleep(9)
  for i in range(0,N,2):put(f'p{i}/src/d5/f','watched\n')
  t=time.time()
  while time.time()-t<50 and right()!='right':time.sleep(.3)
  print('boxed' if box else 'plain','watch',f'{time.time()-t:.1f}s',right(),flush=True);os.killpg(p.pid,signal.SIGTERM);p.wait(20);lg.seek(0);o=lg.read();print('  ',[l for l in o.split('\n') if 'EMFILE' in l or 'too many' in l or 'warn' in l][:4]);shutil.rmtree(W,ignore_errors=True)
