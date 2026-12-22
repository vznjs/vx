#!/bin/bash
# rules.sh : schema.md's grant rules, one small task each: [name, allow, command, expected exit, must print, must not print].
. "$(dirname "$0")/mk.sh"
python3 - <<'P'
import json,os,subprocess
os.chdir('a');os.makedirs('src/sub/deep');os.makedirs('src/other');os.makedirs('cfgd');os.makedirs('pages');os.makedirs('real');os.makedirs('opt')
for f in ['src/a.txt','src/a.ts','src/sub/b.ts','src/sub/deep/c.ts','src/other/o.txt','cfg','pages/[id].tsx','pages/i.tsx','ca','cb','cc','real/r','top.js','README.md','c{a,b}','src/_h.ts','src/z.ts']:open(f,'w').write('X'+f+'\n')
os.symlink('real','gen');os.symlink('src','lsrc');os.chdir('..')
N='\x00'
R=[('tsglob',{'read':['src/**/*.ts']},'cat src/a.ts src/sub/b.ts src/sub/deep/c.ts',0,'Xsrc/sub/deep/c.ts'),
('tsglob2',{'read':['src/**/*.ts']},'cat src/a.txt',1,''),
('star',{'read':['src/*']},'cat src/a.ts; ls -d src/sub; ls src/sub | wc -l',0,'0'),
('starin',{'read':['src/*']},'cat src/sub/b.ts',1,''),
('dd',{'read':['src/*/**']},'cat src/sub/b.ts src/other/o.txt',0,'Xsrc/other/o.txt'),
('ddno',{'read':['src/*/**']},'cat src/a.ts',1,''),
('slash',{'read':['src/*/']},'cat src/sub/deep/c.ts',0,'Xsrc/sub'),
('cfg',{'read':['cfg/**']},'cat cfg',1,''),
('esc',{'read':['pages/\\[id\\].tsx']},'cat "pages/[id].tsx"',0,'Xpages/[id]'),
('escno',{'read':['pages/\\[id\\].tsx']},'cat pages/i.tsx',1,''),
('neg',{'read':['src/[!_]*']},'cat src/z.ts; cat src/_h.ts',1,'Xsrc/z.ts'),
('brace',{'read':['c{a,b}']},'cat ca cb',0,'Xcb'),('braceno',{'read':['c{a,b}']},'cat cc',1,''),
('bracename',{'read':['c\\{a,b\\}']},"cat 'c{a,b}'",0,'Xc{a,b}'),
('optional',{'read':['.','none/*.json']},'echo fine',0,'fine'),
('link',{'read':['.'],'write':['gen/']},'echo n >gen/new && cat real/new',0,'n'),
('linkreal',{'read':['.'],'write':['real/']},'echo n >real/n2 && cat gen/n2',0,'n'),
('linkro',{'read':['.'],'write':['cfgd/']},'echo n >gen/n3',1,''),
('lsrc',{'read':['src/']},'ls lsrc/a.ts',1,''),
('dirnew',{'read':['.'],'write':['cov1/']},'echo 1 >cov1/x && ls cov1',0,'x'),
('dirdot',{'read':['.'],'write':['cov2/.']},'echo 1 >cov2/x && ls cov2',0,'x'),
('dirstar',{'read':['.'],'write':['cov3/**']},'mkdir -p cov3/l/m && echo 1 >cov3/l/m/x && ls cov3/l/m',0,'x'),
('litfile',{'read':['.'],'write':['out1/vx']},'echo 1 >out1/vx && cat out1/vx',0,'1'),
('litunused',{'read':['.'],'write':['out2/vx']},'true',0,''),
('two',{'read':['.'],'write':['g/{a,b}.txt']},'echo 1 >g/a.txt; echo 2 >g/b.txt; ls g',0,'b.txt'),
('twono',{'read':['.'],'write':['g2/{a,b}.txt']},'echo 1 >g2/c.txt',1,''),
('wglob',{'read':['.'],'write':['w1/*.js']},'echo 1 >w1/a.js && ls w1',0,'a.js'),
('wglobno',{'read':['.'],'write':['w2/*.js']},'echo 1 >w2/a.css; true',1,''),
('wdeep',{'read':['.'],'write':['w3/**/*.js']},'mkdir -p w3/x/y; echo 1 >w3/x/y/a.js; ls w3/x/y',0,'a.js'),
('rootjs',{'read':['.'],'write':['*.js']},'echo 1 >bundle.js && ls bundle.js',0,'bundle.js'),
('rootjsno',{'read':['.'],'write':['*.js']},'echo 1 >README.md; true',1,''),
('rename',{'read':['.'],'write':['res.txt']},'echo 1 >t.tmp && mv t.tmp res.txt && cat res.txt',0,'1'),
('sib',{'read':[],'write':['res2.txt']},'echo 1 >res2.txt; cat README.md',1,''),
('leave',{'read':['.'],'write':['res3.txt']},'echo 1 >res3.txt; echo 2 >extra.txt',1,''),
('mkwd',{'read':['.']},'mkdir -p . && echo ok',0,'ok'),
('missdir',{'read':['.']},'cat nodir/file || true; echo ok',0,'ok'),
('rootread',{'read':['/']},'cat README.md; pwd',0,'XREADME'),
('homewrite',{'read':['.'],'write':['~/']},'echo 1 >x9; true',1,''),
('ignore',{'read':['.']},'echo 1 >ig.txt; echo ok',0,'ok'),
('wread',{'write':['real/']},'cat real/r',0,'Xreal/r')]
T={}
for n,a,c,*_ in R:
  T[n]={'exec':{'command':c,'sandbox':{'allow':a}}}
T['ignore']['exec']['sandbox']['ignore']={'write':['ig.txt']}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}));r=subprocess.run(['vx','lock'],capture_output=True,text=True)
if r.returncode:print(r.stdout[-1500:],r.stderr[-800:])
from concurrent.futures import ThreadPoolExecutor
def go(x):
  n,a,c,e,m=x;r=subprocess.run(['vx','run',f'a#{n}','--output-logs','full','--force'],capture_output=True,text=True,stdin=subprocess.DEVNULL);o=r.stdout+r.stderr;b=o[o.find('OUTPUT'):] 
  return None if r.returncode==e and m in b else f'{n} exit {r.returncode} want {e} {m!r}\n   '+'\n   '.join(l[:220] for l in b.split('\n')[1:12] if l.strip())
bad=[y for y in map(go,R) if y];print(len(R),'rules,',len(bad),'differ');print('\n'.join(bad))
P
ls a a/out2 a/w2 a/g2 2>&1 | tr '\n' ' '
