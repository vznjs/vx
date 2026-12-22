#!/usr/bin/env python3
"""mac-ops.py <vx checkout> [names]: everyday programs, plain and in the sandbox (read . , write dist/), 3 runs each; prints exit codes and every refused operation. Mac (Linux as control)."""
import os,sys,json,subprocess,tempfile,re,shutil,concurrent.futures as cf
SRC=os.path.realpath(sys.argv[1]);W=os.path.realpath(tempfile.mkdtemp(prefix='ops',dir='/var/tmp'));E={k:v for k,v in os.environ.items() if k not in('CI','GITHUB_ACTIONS')};E.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
def sh(c,cwd=W,t=60):
  try:r=subprocess.run(c,shell=True,cwd=cwd,env=E,capture_output=True,text=True,timeout=t,errors='replace');return r.returncode,r.stdout+r.stderr
  except subprocess.TimeoutExpired:return 124,'TIMEOUT'
P='''import multiprocessing as m
def f(x): return x*x
if __name__=='__main__':
  with m.Pool(2) as p: print(p.map(f,[1,2,3]))
'''
S='''from multiprocessing import shared_memory as s
a=s.SharedMemory(create=True,size=10);a.buf[0]=7;b=s.SharedMemory(a.name);print(b.buf[0]);b.close();a.close();a.unlink()
'''
F={'src/pool.py':P,'src/shm.py':S,'src/lock.py':'import multiprocessing as m;l=m.Lock();l.acquire();l.release();q=m.Queue();q.put(1);print(q.get())\n','src/a.json':'{"a":1}','src/w.js':"const {Worker,isMainThread,parentPort}=require('worker_threads');if(isMainThread){new Worker(__filename).on('message',m=>console.log(m))}else parentPort.postMessage(require('os').cpus().length>0)\n",'src/pg.sh':'''set -e
export PGHOST="" ; B=$(ls -d /opt/homebrew/opt/postgresql@*/bin /usr/local/opt/postgresql@*/bin /usr/lib/postgresql/*/bin 2>/dev/null | head -1); [ -n "$B" ] || { echo "no postgres"; exit 77; }
"$B/initdb" -D dist/pg -U u -A trust >/dev/null; "$B/postgres" -D dist/pg -k "$TMPDIR" -h "" -p 5999 & P=$!; sleep 2; "$B/psql" -h "$TMPDIR" -p 5999 -U u postgres -Atc "select 41+1"; kill $P; wait $P || true
''','src/chrome.sh':'''B=$(ls -d "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" /opt/pw-browsers/chromium /usr/bin/google-chrome 2>/dev/null | head -1); [ -n "$B" ] || exit 77
"$B" --headless --no-sandbox --disable-gpu --user-data-dir=dist/prof --dump-dom 'data:text/html,<b>hi</b>' 2>dist/err | grep -c '<b>hi</b>'
'''}
C={'python pool':'python3 src/pool.py','python shared memory':'python3 src/shm.py','python lock and queue':'python3 src/lock.py','node worker':'node src/w.js','postgres':'mkdir -p dist && bash src/pg.sh','chrome headless':'mkdir -p dist && bash src/chrome.sh','java':'java -version','ruby':'ruby -e "puts Process.clock_gettime(1)>0"','osascript':'osascript -e "1+1"','osascript js':'osascript -l JavaScript -e "1+1"','defaults read':'defaults read -g AppleLocale; true','plutil print':'plutil -p src/a.json','sw_vers':'sw_vers','sysctl':'sysctl -n hw.ncpu','system_profiler':'system_profiler SPSoftwareDataType >/dev/null','sips':'printf "P3 1 1 255 1 2 3" > "$TMPDIR/a.ppm"; mkdir -p dist; sips -g pixelWidth "$TMPDIR/a.ppm"','textutil':'mkdir -p dist; echo hi > dist/a.txt; textutil -convert html dist/a.txt','iconutil/xcrun':'xcrun --find cc','xcode-select':'xcode-select -p','security':'security find-identity -v -p codesigning >/dev/null','scutil':'scutil --get LocalHostName; true','dscl':'dscl . -read /Users/$(id -un) UniqueID','mdls':'mdls -name kMDItemFSName src/a.json','file':'file src/a.json','otool':'otool -L /bin/ls >/dev/null','nm':'nm /usr/bin/true >/dev/null; true','ssh-keygen':'mkdir -p dist && rm -f dist/k && ssh-keygen -q -t ed25519 -N "" -f dist/k','openssl':'openssl req -x509 -newkey rsa:2048 -nodes -keyout "$TMPDIR/k" -out "$TMPDIR/c" -subj /CN=x -days 1 2>/dev/null','script tty':'script -q /dev/null echo hi','caffeinate':'caffeinate -i true','launchctl':'launchctl managername','pbcopy':'echo x | pbcopy','curl file':'curl -s file://$PWD/src/a.json','git log':'git log --oneline | head -1','perl fork':'perl -e "fork//die;print 1"','sqlite wal':'mkdir -p dist && rm -f dist/q* && sqlite3 dist/q "pragma journal_mode=wal;create table a(b);insert into a values(1);select * from a"','sort big':'seq 200000 | sort -n -r | head -1','php':'php -r "echo 1;"','lldb':'xcrun lldb --version','actool':'xcrun actool --version >/dev/null','swift repl script':'echo "print(1)" > "$TMPDIR/a.swift"; swift "$TMPDIR/a.swift"'}
if sys.argv[2:]:C={k:C[k] for k in sys.argv[2:]}
def put(p,s):p=W+'/'+p;os.makedirs(os.path.dirname(p),exist_ok=True);open(p,'w').write(s)
put('.vx/workspace.ts',f"import {{ sandbox }} from '{SRC}/packages/vx-sandbox/src/index.ts'\nexport default {{ plugins: [sandbox()] }}\n");put('package.json','{"name":"r"}');put('.gitignore','dist\n')
for i,(n,c) in enumerate(C.items()):
  for f,s in F.items():put(f'p{i}/{f}',s)
  put(f'p{i}/package.json',f'{{"name":"p{i}"}}');put(f'p{i}/vx.config.mjs','export default '+json.dumps({'tasks':{'t':{'exec':{'command':c,'sandbox':{'allow':{'read':['.'],'write':['dist/']}}}}}}))
sh('git init -q . && git add -A && git -c user.name=a -c user.email=a@b commit -qm x');V=f'bun {SRC}/packages/vx/src/bin.ts ';print(sh(V+'lock')[1].strip()[:200])
for i,(n,c) in enumerate(C.items()):
  pc,po=sh(c,W+f'/p{i}');shutil.rmtree(W+f'/p{i}/dist',ignore_errors=True)
  if pc:print(f'{n}: plain exits {pc} | {po.strip()[-120:]!r}',flush=True);continue
  ops={};ok=0;tail=''
  for _ in range(3):
    b,o=sh(V+f'run p{i}#t --output-logs full');ok+=b==0
    for d in re.findall(r'\S+?\(\d+\) deny\(\d+\) (.*)',o):ops[d.strip()[:110]]=ops.get(d.strip()[:110],0)+1
    for d in re.findall(r'^fix: .*',o,re.M):ops[d[:200]]=1
    if b and not tail:tail=' '.join(l for l in o.split('OUTPUT')[-1].split('─ SANDBOX')[0].split('\n') if l.strip() and not l.startswith(('├','└','::')))[:260]
    shutil.rmtree(W+f'/p{i}/dist',ignore_errors=True)
  if os.environ.get('GRANT') and ok<3: # what the refusals name, granted by hand, round after round
    al={'read':['.'],'write':['dist/'],'machLookup':set(),'systemInfo':set()};rounds=0;left=''
    while rounds<8:
      rounds+=1;put(f'p{i}/vx.config.mjs','export default '+json.dumps({'tasks':{'t':{'exec':{'command':c,'sandbox':{'allow':{k:sorted(v) for k,v in al.items() if v}}}}}}));sh(V+'lock');good=0;new=0
      for _ in range(4):
        b,o=sh(V+f'run p{i}#t --output-logs full');good+=b==0;shutil.rmtree(W+f'/p{i}/dist',ignore_errors=True)
        for m in re.findall(r'deny\(\d+\) mach-lookup (\S+)',o):new+=m not in al['machLookup'];al['machLookup'].add(m)
        for m in re.findall(r'deny\(\d+\) sysctl-read (\S+)',o):new+=m not in al['systemInfo'];al['systemInfo'].add(m)
        if b:left=' | '.join(sorted(set(re.findall(r'deny\(\d+\) (?!mach|sysctl)(.*)',o))))[:200]+' :: '+' '.join(o.split('OUTPUT')[-1].split('Summary')[0].split())[:300]
      if good==4 or not new:break
    print(f'   granted by hand: {good} of 4 after {rounds} rounds, {len(al["machLookup"])} services, {len(al["systemInfo"])} facts: {sorted(al["machLookup"])}'+(f' LEFT {left}' if good<4 else ''))
  print(f'{n}: {ok} of 3'+(''.join('\n      '+k for k in ops))+(f'\n      says: {tail}' if ok<3 else ''),flush=True)
