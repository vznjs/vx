#!/bin/bash
# what a program sees of folders and files: plain against sandboxed
. "$(dirname "$(readlink -f "$0")")/mk.sh"; mkdir -p a/dist a/lib/deep; echo 2 >a/lib/deep/y; ln -s lib a/ln; chmod 750 a/lib; chmod 2775 a/src; touch -d 2024-01-02 a/src a/lib a a/src/x; echo '{"name":"a","type":"commonjs"}'>a/package.json
cat >a/f.js <<'J'
const fs=require('fs'),p=require('path');const o={};
for(const f of ['.','..','../..','src','lib','lib/deep','ln','src/x','dist','package.json','../node_modules','/tmp','/',process.env.HOME,'/etc','/usr/bin']){try{const s=fs.lstatSync(f);o[f.startsWith('/')&&f.length>12?'HOME':f]=[(s.mode).toString(8),s.uid,s.gid,s.nlink,f=='dist'?'':s.mtime.toISOString().slice(0,16)].join(' ')}catch(e){o[f]=e.code}}
for(const d of ['.','..','../..','/',]){try{o['ls '+d]=fs.readdirSync(d).filter(x=>!/^(vx\.|dist|\.vx|t\.|f\.js)/.test(x)).sort().join(',').slice(0,150)}catch(e){o['ls '+d]=e.code}}
const t=(k,f)=>{try{o[k]=String(f())}catch(e){o[k]=e.code}};
t('access W .',()=>fs.accessSync('.',fs.constants.W_OK));t('access W src',()=>fs.accessSync('src',2));t('access W pkg',()=>fs.accessSync('package.json',2));t('access X /',()=>fs.accessSync('/',1));
t('mkdir src exists',()=>fs.mkdirSync('src'));t('mkdir -p src/deep',()=>fs.mkdirSync('src',{recursive:true}));t('mkdir -p .',()=>fs.mkdirSync('.',{recursive:true}));t('mkdir -p dist/a/b',()=>fs.mkdirSync('dist/a/b',{recursive:true}));t('mkdir -p abs',()=>fs.mkdirSync(p.resolve('dist/c'),{recursive:true}));t('cp',()=>fs.cpSync('lib','dist/lib',{recursive:true,preserveTimestamps:true}));t('cp mode',()=>(fs.statSync('dist/lib').mode).toString(8));
t('statfs',()=>fs.statfsSync('.').bfree>1000);t('statfs dist',()=>fs.statfsSync('dist').bfree>1000);t('statfs tmp',()=>fs.statfsSync(require('os').tmpdir()).bfree>1000);
t('hostname',()=>require('os').hostname());t('uid',()=>process.getuid());t('user',()=>require('os').userInfo().username);t('home',()=>require('os').homedir()==process.env.HOME);t('cpus',()=>require('os').cpus().length+' '+require('os').availableParallelism());t('mem',()=>require('os').totalmem()+' '+process.constrainedMemory());t('ppid',()=>process.ppid>0);
t('cwd real',()=>fs.realpathSync('.')==process.cwd()&&process.env.PWD==process.cwd());t('mounts',()=>fs.readFileSync('/proc/mounts','utf8').length>0);t('cgroup',()=>fs.readFileSync('/proc/self/cgroup','utf8'));t('maxfd',()=>require('child_process').execSync('ulimit -a').toString().replace(/ +/g,' '));t('machine-id',()=>fs.existsSync('/etc/machine-id'));t('localtime',()=>fs.realpathSync('/etc/localtime'));t('resolv',()=>fs.readFileSync('/etc/resolv.conf','utf8').length);t('getent',()=>require('child_process').execSync('getent passwd root').toString());t('tty',()=>[0,1,2].map(i=>require('tty').isatty(i)));t('stdin',()=>fs.fstatSync(0).mode.toString(8));t('stdout',()=>fs.fstatSync(1).mode.toString(8));t('fds',()=>fs.readdirSync('/proc/self/fd').length);t('nice',()=>require('os').getPriority());t('sid',()=>require('child_process').execSync('ps -o pid=,sid=,pgid= -p $$ | wc -w').toString());
t('rm dist',()=>{fs.rmSync('dist',{recursive:true,force:true});return fs.existsSync('dist')});console.log(JSON.stringify(o));
J
cat >a/vx.config.mjs <<'P'
export default { tasks: { p: { exec: { command: 'node f.js; true' } }, b: { exec: { command: 'node f.js; true', sandbox: { allow: { read: ['.'], write: ['dist/'] } } } } } }
P
vx lock | grep ✗; for t in p b; do mkdir -p a/dist; touch -d 2024-01-02 a; vx run a#$t --output-logs full | grep -E "^\{|rror" >$t; done; python3 - <<'P'
import json
p=json.loads(open('p').readline());t=open('b').read();print(t[:300]) if not t.startswith('{') else 0;b=json.loads(t.split('\n')[0])
for k in p:
  if p[k]!=b.get(k): print(f'{k!r}\n   plain {p[k][:300]!r}\n   box   {str(b.get(k))[:300]!r}')
P
