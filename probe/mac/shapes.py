# Files only a Mac makes, as cached outputs: built, wiped, restored, and restored over another build.
import os,subprocess as S,tempfile,sys,json,time,unicodedata,shutil
V=os.environ['VXREPO']; B=os.path.realpath(tempfile.mkdtemp(prefix='ms')); env={**os.environ,'HOME':B+'/h','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1','NO_COLOR':'1','CI':''}; os.makedirs(B+'/h')
def sh(c,d): return S.run(c,shell=True,cwd=d,env=env,capture_output=True,text=True,errors='replace')
VX=f'bun {V}/packages/vx/src/bin.ts '
SNAP="cd dist 2>/dev/null && find . | LC_ALL=C sort | while IFS= read -r f; do stat -f '%N %HT %Lp %z %f %Y' \"$f\"; xattr -l \"$f\" 2>/dev/null; [ -f \"$f\" ] && [ ! -L \"$f\" ] && shasum \"$f\"; done"
C={
 'signed-binary':("mkdir -p dist; printf 'int main(){puts(\"%s\");}' \"$(cat src/a)\" > /tmp/m$$.c; clang -w -include stdio.h -o dist/app /tmp/m$$.c",'./dist/app'),
 'xattr':("mkdir -p dist; cp src/a dist/a; xattr -w com.example.k v dist/a; xattr -w com.apple.quarantine '0081;0;x;' dist/a",None),
 'resource-fork':("mkdir -p dist; cp src/a dist/a; cat src/a > dist/a/..namedfork/rsrc",None),
 'bundle':("mkdir -p dist/X.app/Contents/MacOS dist/X.framework/Versions/A; cp src/a dist/X.app/Contents/MacOS/X; chmod 755 dist/X.app/Contents/MacOS/X; cp src/a dist/X.framework/Versions/A/X; ln -sfn A dist/X.framework/Versions/Current; ln -sfn Versions/Current/X dist/X.framework/X; codesign -s - -f dist/X.app 2>/dev/null; true",None),
 'nfd':("mkdir -p dist; cp src/a \"dist/$(printf 'cafe\\314\\201')\"; cp src/a \"dist/$(printf 'na\\303\\257f')\"",None),
 'case':("mkdir -p dist; if grep -q 1 src/a; then cp src/a dist/File; else cp src/a dist/file; fi",None),
 'hidden-flag':("mkdir -p dist; cp src/a dist/a; chflags hidden dist/a",None),
 'locked-flag':("mkdir -p dist; cp src/a dist/a; chflags uchg dist/a",None),
 'acl':("mkdir -p dist; cp src/a dist/a; chmod +a 'everyone deny delete' dist/a",None),
 'readonly':("mkdir -p dist/d; cp src/a dist/d/a; chmod 444 dist/d/a; chmod 555 dist/d",None),
 'clone':("mkdir -p dist; mkfile 3m /tmp/big$$; cat src/a >> /tmp/big$$; cp -c /tmp/big$$ dist/b; rm /tmp/big$$",None),
 'sparse':("mkdir -p dist; dd if=/dev/null of=dist/s bs=1 seek=50000000 2>/dev/null; cat src/a >> dist/s",None),
 'dsstore':("mkdir -p dist; cp src/a dist/.DS_Store; cp src/a dist/._a; cp src/a dist/a; printf x > \"dist/Icon$(printf '\\r')\"",None),
 'ditto':("mkdir -p dist; cp src/a /tmp/z$$; xattr -w user.k v /tmp/z$$; ditto /tmp/z$$ dist/z; ditto -c -k /tmp/z$$ dist/z.zip",None),
 'socket-names':("mkdir -p dist; cp src/a 'dist/a:b'; cp src/a 'dist/ lead'; cp src/a 'dist/trail '",None),
}
only=sys.argv[1:]
for n,(cmd,run) in C.items():
    if only and n not in only: continue
    W=f'{B}/{n}'; P=W+'/p'; os.makedirs(P+'/src'); os.makedirs(W+'/.vx')
    open(W+'/package.json','w').write('{"name":"r","private":true}'); open(W+'/.vx/workspace.ts','w').write('export default {}'); open(W+'/.gitignore','w').write('dist\n.vx/cache\n')
    open(P+'/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'build':{'exec':{'command':cmd},'inputs':{'files':['src/**']},'outputs':{'files':['dist/**']},'cache':True}}}))
    open(P+'/src/a','w').write('v1\n'); sh('git init -q; git add -A; git -c user.name=t -c user.email=t@t commit -qm x',W)
    l=sh(VX+'lock',W); say=lambda *a: print(n,*a,flush=True)
    if l.returncode: say('LOCK',l.stderr[-300:]); continue
    def go(t):
        q=sh(VX+'run build --all',W); r=(sh(run,P) if run else None); s=sh(SNAP,P).stdout+((r.stdout+f'rc{r.returncode}') if r else '')
        line=[x.strip() for x in q.stdout.splitlines() if x.strip().startswith('cache')]
        if os.environ.get('SHOW') and 'not saved' in q.stdout: say(t,(q.stdout+q.stderr)[-1200:])
        if q.returncode: say(t,'EXIT',q.returncode,(q.stdout+q.stderr)[-500:])
        return s,line
    a,l1=go('build v1'); time.sleep(1.1); open(P+'/src/a','w').write('v2\n'); b,l2=go('build v2'); open(P+'/src/a','w').write('v1\n'); c,l3=go('restore v1 over v2'); d,l4=go('again')
    sh('chflags -R nouchg dist; chmod -R u+w dist; chmod -R -N dist; rm -rf dist',P); e,l5=go('restore v1 on nothing')
    import re
    mt=lambda s:s
    say('lines',l1,l2,l3,l4,l5)
    for t,x in(('over v2',c),('again',d),('on nothing',e)):
        if x!=a: 
            A,X=a.splitlines(),x.splitlines(); say('DIFFERS',t,[y for y in A if y not in X][:6],'->',[y for y in X if y not in A][:6])
