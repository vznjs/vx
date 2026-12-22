#!/usr/bin/env python3
"""Sentences of schema.md's sandbox chapter, each made to happen. Each row: name, sandbox, command, status wanted (ok/fail/lock), text wanted, text forbidden."""
import os,sys,json,subprocess,tempfile,shutil,re
ENV=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
r={'read':['.']}
def A(**k): d=dict(r); d.update(k); return {'allow':d}
T=[
('new file beside a file grant',A(write=['o.txt']),'echo 1 >o.txt; echo 1 >other.txt','fail','other.txt',''),
('new folder beside a file grant',A(write=['o.txt']),'echo 1 >o.txt; mkdir nd; echo 1 >nd/x','fail','nd',''),
('temp beside file grant removed',A(write=['o.txt']),'echo 1 >t.tmp; mv t.tmp o.txt','ok','',r'fix:|violation'),
('readlink beside',{'allow':{'write':['o.txt']}},'readlink lnk; echo 1 >o.txt','fail','lnk',''),
('list beside',{'allow':{'write':['o.txt']}},'ls >/dev/null; echo 1 >o.txt','fail','',''),
('stat sibling unseen',{'allow':{'write':['o.txt']}},'stat package.json >/dev/null; echo 1 >o.txt','ok','',''),
('landed no retry',{**A(write=['o.txt'])},'echo x; echo 1 >o.txt; echo 2 >src/a','fail','src/a',''),
('net https',A(network=['https://example.com']),'true','lock','https://example.com',''),
('net dotless',A(network=['foo']),'true','lock','foo',''),
('net star',A(network=['*']),'true','lock','',''),
('net *.com',A(network=['*.com']),'true','lock','',''),
('net bad port',A(network=['example.com:99999']),'true','lock','',''),
('refused host survives',A(),'curl -s -m 3 http://example.test/ || true','fail',r'deny network-outbound example.test:80',''),
('refused https',A(),'curl -s -m 3 https://example.test/ || true','fail',r'deny network-outbound example.test:443',''),
('raw socket',A(network=['example.test']),"python3 -c \"import socket; socket.create_connection(('10.1.2.3',80),2)\"",'fail','unreachable',''),
('deny.network no allow fix',{'allow':{**r,'network':['a.test']},'deny':{'network':['evil.test']}},'curl -s -m 3 http://evil.test/ || true','fail','evil.test',r'fix:.*evil'),
('ignore network',{**A(),'ignore':{'network':['Example.Test.:80']}},'curl -s -m 3 http://example.test/ || true','ok','',''),
('ignore network 2',{**A(),'ignore':{'network':['EXAMPLE.Test']}},'curl -s -m 3 http://example.test/ || true','ok','',''),
('localhost low port',A(network=['localhost:80']),'true','lock|fail','80',''),
('proxy loopback',A(network=['example.test']),'curl -s -m 3 --noproxy "" -x $HTTP_PROXY http://127.0.0.1:9999/ || true','fail',r'loopback host is reached only on a port|localhost:9999',''),
('ignore env',{**A(),'ignore':{'env':[]}},'true','lock','env',''),
('swallowed write',A(),'echo x > notes.txt 2>/dev/null; exit 0','fail','notes.txt',''),
('swallowed write sh',A(),'(echo x > notes.txt) 2>/dev/null; exit 0','fail','notes.txt',''),
('mkdir home',A(),'mkdir ~/.cache','fail',r"write: \['~/\.cache/'\]",''),
('mkdir home swallowed',A(),'mkdir ~/.cache 2>/dev/null; true','ok','',''),
('rm own output',{'allow':{**r,'write':['dist/']},'_out':['dist/**']},'rm -rf dist && mkdir dist && echo 1 >dist/a','ok','',''),
('rm dist not output',A(write=['dist/']),'rm -rf dist && mkdir dist','fail','dist/\\*',''),
('coverage literal',A(write=['coverage']),'mkdir coverage','fail','coverage/',''),
('coverage literal p',A(write=['coverage']),'mkdir -p coverage/lcov','fail','coverage/',''),
('touch refused fails',A(),'touch src/a','fail','src/a',''),
('touch refused swallowed',A(),'touch src/a 2>/dev/null; true','ok','',''),
('missing dir write',A(),'echo 1 > missing-dir/file; true','ok','',''),
('hidden dir glob folder only',A(write=['gen/*']),'echo 1 >gen/sub/x','fail','gen/sub',''),
('write glob only folders warns',A(write=['gen/*']),'true','ok',r'gen/\*',''),
('negated grant',{'allow':{'read':['src/**','!src/x']}},'true','lock','!src/x',''),
('bracket write',A(write=['a[1]/']),'true','ok',r'a\[1\]|a\\?\[1',''),
('bracket write escaped',A(write=['a\\[1\\]/']),'mkdir -p "a[1]"; echo 1 >"a[1]/x"','fail','a',''),
('star name read',{'allow':{'read':['src/','a\\*b.txt']}},'cat "a*b.txt"','fail',r'a\\?\*b',''),
('grant .git/hooks',A(write=['../../.git/hooks/']),'true','lock|fail','.git',''),
('grant .vx/cache',A(write=['../../.vx/cache/']),'true','lock|fail','.vx',''),
('gitconfig in grant',A(write=['./']),'echo 1 >.gitconfig','fail','.gitconfig',''),
('vscode in grant',A(write=['./']),'mkdir .vscode; echo 1 >.vscode/s.json','fail','.vscode',''),
('vscode swallowed',A(write=['./']),'(mkdir .vscode && echo 1 >.vscode/s.json) 2>/dev/null; true','fail','.vscode',''),
('hermetic etc',{'hermetic':True,'allow':{'read':['.','/usr','/lib','/lib64']}},'cat /etc/hostname','fail',r"read: \['/etc/hostname'\]",''),
('hermetic python',{'hermetic':True,'allow':{'read':['.']}},'python3 -c 1','fail',r'python3',''),
('hermetic shebang',{'hermetic':True,'allow':{'read':['.','/usr/bin/env']}},'./run.py','fail',r'python3',''),
('hermetic env node',{'hermetic':True,'allow':{'read':['.','/usr/lib','/lib','/lib64']}},'./run.js','fail',r'node',''),
('cat hidden cwd listing',{'allow':{'read':['src/']}},'ls; false','fail',r"read: \['.'\]",''),
('hidden pass note no inputs',{'allow':{'read':['src/']}},'cat ../../root.json 2>/dev/null; true','ok','',''),
('git not granted',A(),'git status','fail','',''),
('tsbuildinfo readable',{'allow':{'read':['src/'],'write':['t.info']}},'cat t.info','ok','',''),
('glob none ordinary',{'allow':{'read':['src/','opt/*.json']}},'true','ok','','opt'),
('unknown key',{'allow':{'reads':['x']}},'true','lock','reads',''),
('unknown sandbox key',{'alow':{}},'true','lock','alow',''),
('grant workspace root',A(read=['../../']),'cat ../../root.json','ok','',''),
('grant slash',{'allow':{'read':['/']}},'cat ../../root.json','ok|fail','',''),
('chmod other',A(),'chmod 600 src/a','fail','src/a',''),
]
b=tempfile.mkdtemp(prefix='pr',dir='/var/tmp'); ENV['HOME']=b+'/h'; ENV['TMPDIR']=b+'/t'; w=b+'/w'
for d in('/h','/t','/w/.vx'): os.makedirs(b+d)
sh=lambda c:subprocess.run(c,shell=True,cwd=w,env=ENV,capture_output=True,text=True)
sh('git init -q .; git config user.email a@b; git config user.name a; mkdir -p node_modules/@vzn; for p in vx vx-sandbox; do ln -s /Users/runner/vxsrc/packages/$p node_modules/@vzn/$p; done; echo node_modules >.gitignore; echo {} >root.json')
open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p/*"]}')
open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }")
ok=0
for n,sb,cmd,want,txt,no in T:
  if len(sys.argv)>1 and not re.search(sys.argv[1],n): continue
  sh('rm -rf p ~/.cache/tool ~/.cache/x'); d=w+'/p/a'; os.makedirs(d+'/src'); os.makedirs(d+'/gen/sub')
  open(d+'/src/a','w').write('1'); open(d+'/a*b.txt','w').write('1'); os.symlink('src/a',d+'/lnk'); json.dump({'name':'a'},open(d+'/package.json','w'))
  open(d+'/run.py','w').write('#!/usr/bin/python3\nprint(1)\n'); open(d+'/run.js','w').write('#!/usr/bin/env node\nconsole.log(1)\n'); os.chmod(d+'/run.py',0o755); os.chmod(d+'/run.js',0o755)
  sb=json.loads(json.dumps(sb)); out=sb.pop('_out',None); t={'exec':{'command':cmd,'sandbox':sb}}
  if out: t.update(cache=True,inputs={'files':['src/**']},outputs={'files':out})
  open(d+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':t}}))
  l=sh('git add -A; vx lock'); o=l.stdout+l.stderr
  if l.returncode: st='lock'
  else:
    q=sh('vx run p/a#t --output-logs full 2>&1'); o='\n'.join(x for x in q.stdout.split('\n') if not x.startswith('a $')); o=o.split('  Summary')[0]; st='ok' if q.returncode==0 else 'fail'
  if st in want.split('|') and (not txt or re.search(txt,o)) and not(no and re.search(no,o)): ok+=1; 
  else: print('##',n,'got',st,'want',want,txt); print('   '+'\n   '.join(x[:330] for x in o.split('\n') if x.strip())[:1500])
print('ok',ok,'of',len(T)); shutil.rmtree(b)
