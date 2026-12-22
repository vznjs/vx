# The same 70 sandboxed one-liners with the same grants, on any system: one line each (exit, output, what vx named), to compare Linux with a Mac.
# python3 parity.py <vx checkout> > out.txt ; diff the two files
import os,subprocess,sys,json,re,tempfile,concurrent.futures as cf
VX=os.path.realpath(sys.argv[1])+'/packages'
W=os.path.realpath(tempfile.mkdtemp(prefix='par',dir='/var/tmp'));ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',PAR='1')
for k in ('CI','GITHUB_ACTIONS'):ENV.pop(k,None)
def put(p,s,m=0o644):
  p=W+'/'+p;os.makedirs(os.path.dirname(p),exist_ok=True);open(p,'w').write(s);os.chmod(p,m)
R=['.'];S=['src/']
C=[ # name, command, read, write, more allow
('read own','cat src/a',S,[]),('read glob','cat src/a.ts src/d/b.ts',['src/**/*.ts'],[]),('read glob miss','cat src/a',['src/**/*.ts'],[]),
('read lib','cat ../lib/dist/l',R+['../lib/dist/'],[]),('read lib link','cat node_modules/lib/dist/l',R+['../lib/dist/'],[]),('read lib link no grant','cat node_modules/lib/dist/l',R,[]),
('list lib','ls ../lib',R+['../lib/dist/'],[]),('list lib glob','ls ../lib/dist',R+['../lib/dist/*'],[]),('list lib none','ls ../lib',R,[]),
('root file','cat ../../tsconfig.json',R+['../../tsconfig.json'],[]),('root dep','node -e "console.log(require(\'dep\').v)"',R,[]),('root dep bin','dep',R,[]),
('write new','echo x > o/n; cat o/n',R,['o/']),('write in new dir','mkdir -p o/a/b && echo x > o/a/b/n && cat o/a/b/n',R,['o/']),('write glob','echo x > o/n.js && cat o/n.js',R,['o/*.js']),('write glob miss','echo x > o/n.css',R,['o/*.js']),
('write file grant','echo x > one.txt && cat one.txt',R,['one.txt']),('write file by rename','echo x > one.tmp && mv one.tmp one.txt && cat one.txt',R,['one.txt','one.tmp']),('rename over grant','echo x > "$TMPDIR/one" && mv "$TMPDIR/one" one.txt && cat one.txt',R,['one.txt']),
('remove file grant','rm one.old && echo gone',R,['one.old']),('remove dir grant','rm -rf old && mkdir old && echo x > old/n && ls old',R,['old/']),('empty dir grant','rm -rf old2/* && ls old2',R,['old2/']),
('rename dir in','mkdir o/t && echo x > o/t/f && mv o/t o/u && cat o/u/f',R,['o/']),('hard link in','echo x > o/h && ln o/h o/h2 && cat o/h2',R,['o/']),('hard link src','ln src/a o/ha && cat o/ha',R,['o/']),('symlink out','ln -s ../src/a o/sa && cat o/sa',R,['o/']),
('chmod out','echo x > o/c && chmod 755 o/c && ls -l o/c | cut -c1-10',R,['o/']),('touch src','touch -r package.json src/a',R,['o/']),('touch out','echo x > o/tt && touch -t 202001010000 o/tt && ls o/tt',R,['o/']),
('cp -p','cp -p src/a o/cp && cat o/cp',R,['o/']),('cp -R','cp -R src o/src && ls o/src',R,['o/']),('tar','tar cf o/x.tar src && tar tf o/x.tar | sort',R,['o/']),('untar','tar cf - src | tar xf - -C o && ls o/src',R,['o/']),
('tmpdir','echo x > "$TMPDIR/q" && cat "$TMPDIR/q"',R,[]),('mktemp','f=$(mktemp) && echo x > "$f" && cat "$f"',R,[]),('/tmp write','echo x > /tmp/par-q && cat /tmp/par-q && rm /tmp/par-q',R,[]),('/var/tmp write','echo x > /var/tmp/par-q && rm /var/tmp/par-q',R,[]),
('home read','ls "$HOME" >/dev/null && echo ok',R,[]),('home write','echo x > "$HOME/.par-q" && rm "$HOME/.par-q"',R,[]),('home cache','mkdir -p "$HOME/.cache/par" && echo ok',R,[]),
('fifo','mkfifo o/ff && (echo hi > o/ff & cat o/ff)',R,['o/']),('tmp fifo','mkfifo "$TMPDIR/ff" && (echo hi > "$TMPDIR/ff" & cat "$TMPDIR/ff")',R,[]),('proc subst','bash -c "cat <(echo hi)"',R,[]),('heredoc','bash -c "cat <<< hi"',R,[]),
('unix socket tmp','node sock.js "$TMPDIR/s"',R,[]),('unix socket out','node sock.js o/s',R,['o/']),('listen','node listen.js',R,[]),('connect self','node self.js',R,[]),
('ps','ps -o pid= -p $$ | tr -d " 0-9"; echo ps $?',R,[]),('kill child','sleep 9 & kill $!; wait $! ; echo $?',R,[]),('group kill','node kill.js',R,[]),('nproc','node -e "console.log(require(\'os\').cpus().length>0, require(\'os\').hostname().length>0)"',R,[]),
('worker','node worker.js',R,[]),('fork','node fork.js',R,[]),('wasm','node -e "new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));console.log(1)"',R,[]),('watch file','node watch.js',R,['o/']),
('date','date +%Y | cut -c1-2',R,[]),('tz','node -e "console.log(Intl.DateTimeFormat().resolvedOptions().timeZone.length>0)"',R,[]),('user','whoami >/dev/null; echo $?; id -un >/dev/null; echo $?',R,[]),('random','head -c 4 /dev/urandom | wc -c | tr -d " "',R,[]),('dev null','echo x > /dev/null; echo $?',R,[]),('dev stderr','echo x > /dev/stderr',R,[]),('dev fd','echo hi | cat /dev/fd/0',R,[]),('tty','(: > /dev/tty) 2>/dev/null; echo $?',R,[]),
('exec own','./src/run.sh',R,[]),('exec made','printf "#!/bin/sh\\necho made\\n" > o/m.sh && chmod +x o/m.sh && ./o/m.sh',R,['o/']),('exec tmp','printf "#!/bin/sh\\necho made\\n" > "$TMPDIR/m.sh" && chmod +x "$TMPDIR/m.sh" && "$TMPDIR/m.sh"',R,[]),
('python','python3 -c "import json,tempfile;tempfile.TemporaryFile();print(1)"',R,[]),('perl','perl -e "print 1"',R,[]),('git version','git --version | cut -c1-3',R,[]),('git status','git status --short | head -2',R,[]),('openssl','echo a | openssl dgst -md5 | tail -c 9',R,[]),('curl refused','curl -s -m 3 http://example.com; echo $?',R,[]),('dns','node -e "require(\'dns\').lookup(\'example.com\',e=>console.log(!!e))"',R,[]),('localhost name','node -e "require(\'dns\').lookup(\'localhost\',e=>console.log(!!e))"',R,[]),
('cwd','pwd | sed "s,.*/,,"; node -p "require(\'path\').basename(process.cwd())"',R,[]),('realpath','node -p "require(\'fs\').realpathSync(\'src/a\').split(\'/\').slice(-2).join(\'/\')"',R,[]),('stat above','node -p "require(\'fs\').statSync(\'../..\').isDirectory()"',R,[]),('exists hidden','node -p "require(\'fs\').existsSync(\'../lib/src/s\')"',R,[]),('find up','node -e "let d=process.cwd();const fs=require(\'fs\');for(;;){if(fs.existsSync(d+\'/.vx\'))break;const n=require(\'path\').dirname(d);if(n===d)break;d=n}console.log(require(\'path\').basename(d)!==\'\')"',R,[]),
('copyfile clone','node -e "const f=require(\'fs\');f.copyFileSync(\'src/a\',\'o/cf\',f.constants.COPYFILE_FICLONE);console.log(f.readFileSync(\'o/cf\',\'utf8\'))"',R,['o/']),('fsync','node -e "const f=require(\'fs\');const h=f.openSync(\'o/fs\',\'w\');f.writeSync(h,\'x\');f.fsyncSync(h);f.closeSync(h);console.log(1)"',R,['o/']),('sqlite','bun sq.js',R,['o/']),('lock file','node -e "const f=require(\'fs\');f.closeSync(f.openSync(\'o/l\',\'wx\'));f.unlinkSync(\'o/l\');console.log(1)"',R,['o/']),
]
put('package.json',json.dumps(dict(name='root',private=True,workspaces=['packages/*'])));put('.vx/workspace.ts',f"import {{ sandbox }} from '{VX}/vx-sandbox/src/index.ts'\nexport default {{ plugins: [sandbox()] }}\n");put('.gitignore','node_modules\n');put('tsconfig.json','{}\n')
put('node_modules/dep/package.json','{"name":"dep","version":"1.0.0","main":"i.js"}');put('node_modules/dep/i.js','exports.v=7');put('node_modules/dep/b.sh','#!/bin/sh\necho depbin\n',0o755);os.makedirs(W+'/node_modules/.bin');os.symlink('../dep/b.sh',W+'/node_modules/.bin/dep')
put('packages/lib/package.json','{"name":"lib"}');put('packages/lib/dist/l','L');put('packages/lib/src/s','S')
cfg={}
for i,c in enumerate(C):
  p=f'packages/p{i}/';put(p+'package.json',f'{{"name":"p{i}"}}')
  for f,s in {'src/a':'A\n','src/a.ts':'T\n','src/d/b.ts':'B\n','old/f':'1','old2/f':'1','old2/g/h':'1','o/keep':'k','one.old':'1'}.items():put(p+f,s)
  put(p+'src/run.sh','#!/bin/sh\necho ran\n',0o755)
  put(p+'sock.js',"const n=require('net');const s=n.createServer(c=>c.end('hi')).listen(process.argv[2],()=>n.connect(process.argv[2]).on('data',d=>{console.log(''+d);s.close()}));s.on('error',e=>{console.log(e.code);process.exit(1)})")
  put(p+'listen.js',"require('net').createServer().listen(0,()=>{console.log('ok');process.exit()}).on('error',e=>{console.log(e.code);process.exit(1)})")
  put(p+'self.js',"const n=require('net');const s=n.createServer(c=>c.end('hi')).listen(0,'127.0.0.1',()=>n.connect(s.address().port,'127.0.0.1').on('data',d=>{console.log(''+d);process.exit()}).on('error',e=>{console.log('c '+e.code);process.exit(1)})).on('error',e=>{console.log(e.code);process.exit(1)})")
  put(p+'kill.js',"const c=require('child_process').spawn('sleep',['9'],{detached:true});setTimeout(()=>{process.kill(-c.pid);c.on('exit',(x,s)=>console.log(s))},50)")
  put(p+'worker.js',"const w=require('worker_threads');if(w.isMainThread)new w.Worker(__filename).on('message',console.log);else w.parentPort.postMessage('w')")
  put(p+'fork.js',"if(process.send)process.send('f');else require('child_process').fork(__filename).on('message',console.log)")
  put(p+'watch.js',"const f=require('fs');const w=f.watch('o',(e,n)=>{console.log('seen');process.exit()});setTimeout(()=>f.writeFileSync('o/w','1'),100);setTimeout(()=>{console.log('no event');process.exit(1)},2000)")
  put(p+'sq.js',"import {Database} from 'bun:sqlite';const d=new Database('o/d.db');d.run('pragma journal_mode=wal');d.run('create table t(a)');console.log(d.query('select count(*) n from t').get().n)")
  put(p+'vx.config.mjs','export default '+json.dumps(dict(tasks=dict(t=dict(exec=dict(command=c[1],timeout='20s',sandbox=dict(allow=dict(read=c[2],write=c[3]))))))))
  os.makedirs(W+f'/{p}node_modules');os.symlink('../../lib',W+f'/{p}node_modules/lib')
def sh(c,**k):return subprocess.run(c,shell=True,cwd=W,env=ENV,capture_output=True,text=True,**k)
sh('git init -q -b main && git add -A && git -c user.name=x -c user.email=x@x commit -qm x')
BIN=f'bun {VX}/vx/src/bin.ts';l=sh(BIN+' lock');print('lock',l.returncode,(l.stdout+l.stderr)[-300:] if l.returncode else '')
o=sh(BIN+' run t --all --concurrency 4 --output-logs full',timeout=300);t=o.stdout+o.stderr;open('/tmp/parity.raw','w').write(t)
b={}
for m in re.finditer(r'┌─ packages/p(\d+)#t(.*?)\n(.*?)└─ packages/p\1#t ── (.*?)\n',t,re.S):b[int(m[1])]=(m[3],m[4])
for i,c in enumerate(C):
  if i not in b:print(f'{c[0]:24} MISSING');continue
  body,end=b[i];out=body.split('─\n',1)[-1].strip().split('\n')
  s=' / '.join(x.strip() for x in out if x.strip());s=re.sub(r'\(\d+\)','(N)',s.replace(W,'W').replace('/private',''));s=re.sub(r'line \d+','line',s)
  print(f"{c[0]:24} {re.sub(r'^.*?ms. ?|^.*?s. ','',end).split(' (')[0]:9} {s[:230]}")
