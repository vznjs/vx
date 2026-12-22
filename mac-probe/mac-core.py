# Caching on a Mac's own ground (no sandbox): signed programs, case, accents, clones, attributes, bundles. Each step: cached run against what a fresh build gives.
# python3 mac-core.py <vx checkout>      (also runs on Linux, where case and signatures do not matter)
import os,subprocess,sys,json,tempfile,shutil,unicodedata
SRC=os.path.realpath(sys.argv[1]);VX=SRC+'/packages';MAC=sys.platform=='darwin'
W=os.path.realpath(tempfile.mkdtemp(prefix='mc',dir='/var/tmp'));os.environ.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',GIT_AUTHOR_NAME='x',GIT_AUTHOR_EMAIL='x@x',GIT_COMMITTER_NAME='x',GIT_COMMITTER_EMAIL='x@x')
for k in ('CI','GITHUB_ACTIONS'):os.environ.pop(k,None)
os.environ['HOME']=W+'/home';os.makedirs(W+'/home');R=W+'/r'
def put(p,s,m=0o644):
  p=R+'/'+p;os.makedirs(os.path.dirname(p),exist_ok=True);open(p,'w').write(s);os.chmod(p,m)
def sh(c,cwd=None,t=60):
  r=subprocess.run(c,shell=True,cwd=cwd or R+'/a',capture_output=True,text=True,timeout=t);return r.returncode,(r.stdout+r.stderr).strip()
def vx(a):return sh(f'bun {VX}/vx/src/bin.ts {a}',R)
def task(cmd,out='["dist/**"]',extra=''):
  put('a/vx.config.mjs','export default {tasks:{t:{exec:{command:%s},inputs:{files:["src/**"]},outputs:{files:%s%s},cache:true}}}'%(json.dumps(cmd),out,extra));r=vx('lock');assert r[0]==0,r
def go():
  c,o=vx('run a#t');return ('hit' if __import__('re').search('local 1[^∅↑]',o) else 'ran' if c==0 else 'FAIL'),o
def fresh():
  shutil.rmtree(R,ignore_errors=True);os.makedirs(R);put('package.json','{"name":"root","private":true,"workspaces":["a"]}');put('.vx/workspace.ts',"export default { plugins: [] }\n");put('.gitignore','dist\nnode_modules\n');put('a/package.json','{"name":"a"}');sh('git init -q -b main',R)
def say(n,ok,d=''):print(('ok   ' if ok else 'WRONG'),n,'|',str(d).replace('\n',' / ')[:420],flush=True)
def commit():sh('git add -A && git commit -qm x',R)
def listing(d=None):
  o=[]
  for r,ds,fs in os.walk(d or R+'/a/dist'):
    for f in ds+fs:
      p=os.path.join(r,f);o.append((os.path.relpath(p,d or R+'/a/dist'),os.readlink(p) if os.path.islink(p) else 'dir' if os.path.isdir(p) else open(p,'rb').read()))
  return sorted(o)
def scene(f):
  fresh()
  try:f()
  except Exception as e:say(f.__name__,False,repr(e))
def signed_swap():
  put('a/src/m.c','int puts(const char*);int main(){puts("1");return 0;}');task('mkdir -p dist && cc -o dist/m src/m.c');commit();log=[]
  for i,v in enumerate('1212312'):
    put('a/src/m.c','int puts(const char*);int main(){puts("%s");return 0;}'%v);s,o=go();c,out=sh('./dist/m');c2,o2=sh('./dist/m');log.append((s,v,c,out,c2,o2))
  say('a native program swapped by hits, run each time',all(l[1]==l[3]==l[5] and l[2]==0 for l in log),log)
  if MAC:say('its signature',sh('codesign -v dist/m')[0]==0,sh('codesign -dv dist/m')[1])
def signed_running():
  put('a/src/m.c','X');src='#include <stdio.h>\n#include <unistd.h>\nint main(){puts("%s");fflush(stdout);sleep(%d);puts("end");return 0;}'
  put('a/src/m.c',src%('1',0));task('mkdir -p dist && cc -o dist/m src/m.c');commit();go();put('a/src/m.c',src%('2',4));go()
  p=subprocess.Popen('./dist/m',cwd=R+'/a',stdout=subprocess.PIPE,text=True);p.stdout.readline();put('a/src/m.c',src%('1',0));s,o=go();x=sh('./dist/m');put('a/src/m.c',src%('2',4));go();rest=p.communicate()[0]
  say('a program replaced by a hit while it runs',p.returncode==0 and rest=='end\n' and x==(0,'1\nend'),(s,p.returncode,rest,x))
def dylib():
  ext='dylib' if MAC else 'so';put('a/src/l.c','int f(){return 1;}');put('a/src/m.c','int f();int printf(const char*,...);int main(){printf("%d",f());return 0;}')
  task(f'mkdir -p dist && cc -shared -fPIC -o dist/libl.{ext} src/l.c '+(f'-install_name @rpath/libl.{ext} ' if MAC else '')+f'&& cc -o dist/m src/m.c -Ldist -ll -Wl,-rpath,'+('@executable_path' if MAC else "'$ORIGIN'"));commit();log=[]
  for v in '121213':put('a/src/l.c','int f(){return %s;}'%v);s,o=go();log.append((s,v,sh('./dist/m')))
  say('a program and its library swapped by hits',all(l[2]==(0,l[1]) for l in log),log)
def case_out():
  put('a/src/n','Foo.js');put('a/src/v','1');task('mkdir -p dist && cp src/v "dist/$(cat src/n)" && mkdir -p "dist/d_$(cat src/n)" && cp src/v "dist/d_$(cat src/n)/x"');commit();log=[];ok=True
  for n,v in [('Foo.js','1'),('foo.js','1'),('Foo.js','1'),('foo.js','2'),('FOO.js','1'),('foo.js','1'),('Foo.js','1')]:
    put('a/src/n',n);put('a/src/v',v);s,o=go();l=[x[0] for x in listing()];want=sorted([n,'d_'+n,'d_'+n+'/x']);ok&=l==want and open(R+'/a/dist/'+n).read()==v;log.append((s,n,l))
  say('an output renamed by case only',ok,log)
def case_out_keep():
  put('a/src/n','Foo.js');task('mkdir -p dist && echo 1 > "dist/$(cat src/n)"','["dist/**"]',',clean:false');commit();log=[]
  for n in ['Foo.js','foo.js','Foo.js']:put('a/src/n',n);s,o=go();log.append((s,n,[x[0] for x in listing()]))
  say('the same with clean: false (for the eye)',True,log)
def case_src():
  put('a/src/Foo.ts','1');task('mkdir -p dist && ls src > dist/l');commit();log=[];ok=True
  for a,b in [('Foo.ts','foo.ts'),('foo.ts','Foo.ts'),('Foo.ts','fOO.ts')]:
    for how in ['mv','git mv -f']:
      sh(f'{how} src/{a} src/{b}');s,o=go();g=open(R+'/a/dist/l').read().strip();ok&=g==b;log.append((how,s,b,g))
      if how=='mv':sh(f'mv src/{b} src/{a}');go()
      else:commit()
  say('a source renamed by case only',ok,log)
def case_folder():
  put('a/src/Btn/x.ts','1');task('mkdir -p dist && ls src > dist/l && cat src/*/x.ts >> dist/l');commit();sh('mv src/Btn src/btn');a=go()[0],open(R+'/a/dist/l').read();put('a/src/btn/x.ts','2');b=go()[0],open(R+'/a/dist/l').read();put('a/src/btn/x.ts','3');c=go()[0],open(R+'/a/dist/l').read()
  say('a source folder renamed by case only, then edited (git still has the old name)',a[1]=='btn\n1' and b[1]=='btn\n2' and c[1]=='btn\n3',(a,b,c))
def accents():
  nfc='caf\u00e9.ts';nfd=unicodedata.normalize('NFD',nfc);put('a/src/'+nfc,'1');task('mkdir -p dist && cat src/* > dist/l && cp src/caf* dist/');commit();log=[];ok=True
  for i,n in enumerate([nfc,nfd,nfc,nfd,nfc]):put('a/src/'+n,str(i));s,o=go();g=open(R+'/a/dist/l').read();ok&=str(i) in g;log.append((s,i,g,[ascii(x[0]) for x in listing()]))
  s,o=go();ok&=s=='hit';shutil.rmtree(R+'/a/dist');s2,o=go();ok&=s2=='hit' and '4' in open(R+'/a/dist/l').read();say('a source with an accent, edited through either spelling',ok,(log,s,s2))
def accents_literal():
  nfd=unicodedata.normalize('NFD','é');put('a/src/x','1')
  for cfg,real in [('é',nfd),(nfd,'é')]:
    task(f'mkdir -p dist/{real} && cp src/x dist/{real}/o',json.dumps([f'dist/{cfg}/**']));a=go()[0];shutil.rmtree(R+'/a/dist',ignore_errors=True);b,o=go();say(f'outputs named {ascii(cfg)}, written {ascii(real)}',(b=='hit' and os.path.exists(R+f'/a/dist/{real}/o')) if MAC else True,(a,b,o[-300:] if b=='FAIL' else ''))
def attributes():
  if not MAC:return
  put('a/src/x','1');task('mkdir -p dist && cp src/x dist/s && chmod +x dist/s && xattr -w user.k v dist/s && printf "#!/bin/sh\\necho 1\\n" > dist/t.sh && chmod +x dist/t.sh && codesign -s - dist/t.sh && codesign -v dist/t.sh');commit();a=go();x1=sh('xattr dist/s dist/t.sh; codesign -v dist/t.sh; echo $?');shutil.rmtree(R+'/a/dist');b=go();x2=sh('xattr dist/s dist/t.sh; codesign -v dist/t.sh; echo $?')
  say('extended attributes and a signed script after a hit',x1==x2,(a[0],b[0],x1,x2))
def bundle():
  if not MAC:return
  put('a/src/m.c','int main(){return 7;}');put('a/src/Info.plist','<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>A</string><key>CFBundleIdentifier</key><string>x.y</string></dict></plist>');put('a/src/res','1')
  task('mkdir -p dist/A.app/Contents/MacOS dist/A.app/Contents/Resources && cc -o dist/A.app/Contents/MacOS/A src/m.c && cp src/Info.plist dist/A.app/Contents/ && cp src/res dist/A.app/Contents/Resources/ && codesign -f -s - dist/A.app');commit();log=[];ok=True
  for v in '12121':put('a/src/res',v);s,o=go();c=sh('codesign -v --strict dist/A.app; echo $?; dist/A.app/Contents/MacOS/A; echo $?');ok&=c[1]=='0\n7';log.append((s,c[1]))
  say('a signed app bundle swapped by hits',ok,log)
def locked():
  if not MAC:return
  put('a/src/x','1');task('mkdir -p dist && cp src/x dist/s');commit();go();sh('chflags uchg dist/s');put('a/src/x','2');s,o=go();sh('chflags nouchg dist/s');say('an output locked in Finder (uchg)',s=='FAIL' and 'dist/s' in o,(s,o[-300:]))
def dsstore():
  put('a/src/x','1');task('mkdir -p dist && cp src/x dist/s');commit();go();open(R+'/a/src/.DS_Store','w').write('1');open(R+'/a/dist/.DS_Store','w').write('1');a=go()[0];open(R+'/a/src/.DS_Store','w').write('2');b=go()[0];say('.DS_Store appears and changes (for the eye: unignored files are inputs)',True,(a,b))
def clone_src():
  put('a/src/x','1');put('a/src/y','22');task('mkdir -p dist && cat src/x > dist/s');commit();go();sh('cp -c src/y src/x2 && touch -r src/x src/x2 && mv src/x2 src/x' if MAC else 'cp src/y src/x2 && mv src/x2 src/x');s=go()[0];say('a source replaced by a clone of another file with the old date',open(R+'/a/dist/s').read()=='22',s)
def same_size_same_date():
  put('a/src/x','1');task('mkdir -p dist && cat src/x > dist/s');commit();go();go();sh("cp -p src/x /tmp/mc-ref; printf 2 > src/x; touch -r /tmp/mc-ref src/x");s=go()[0];say('a same-size edit with the date put back',open(R+'/a/dist/s').read()=='2',s)
def many():
  import time
  put('a/src/x','1');task('mkdir -p dist && for i in $(seq 3000); do echo $i > dist/$i; done');commit();t=time.time();go();a=time.time();shutil.rmtree(R+'/a/dist');b=time.time();s=go()[0];c=time.time();n=len(listing());say('3,000 outputs restored',n==3000 and s=='hit',f'build {a-t:.2f}s restore {c-b:.2f}s')
for f in [signed_swap,signed_running,dylib,case_out,case_out_keep,case_src,case_folder,accents,accents_literal,attributes,bundle,locked,dsstore,clone_src,same_size_same_date,many]:scene(f)
shutil.rmtree(W,ignore_errors=True)
