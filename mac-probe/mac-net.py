#!/usr/bin/env python3
"""mac-net.py <vx checkout> [extra allow as JSON; `_box` holds keys beside `allow`]: programs that download from a granted public host, plain and sandboxed; sandboxed, every `fix:` line is applied for up to 5 rounds. Prints the first and the last round. Any system."""
import os,json,subprocess,tempfile,shutil,sys,re
SRC=os.path.realpath(sys.argv[1]);X=json.loads(sys.argv[2]) if len(sys.argv)>2 else {};BOX=X.pop('_box',{})
os.environ['PATH']+=''.join(':'+v+'/bin' for k,v in sorted(os.environ.items()) if k.startswith('GOROOT_1_'))[:300]
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1'); [E.pop(k,None) for k in('CI','GITHUB_ACTIONS')]
w=os.path.realpath(tempfile.mkdtemp(prefix='nt',dir='/var/tmp'));sh=lambda c,t=100,d=w:subprocess.run(c,shell=True,cwd=d,env=E,capture_output=True,text=True,errors='replace',timeout=t)
os.makedirs(w+'/.vx');os.makedirs(w+'/node_modules/@vzn');os.makedirs(w+'/p/src')
for p in('vx','vx-sandbox'):os.symlink(f'{SRC}/packages/{p}',f'{w}/node_modules/@vzn/{p}')
def put(f,s):open(w+'/'+f,'w').write(s)
put('.vx/workspace.ts',"import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n");put('.gitignore','node_modules\ndist\n')
put('p/src/get.go','package main\nimport ("fmt";"net/http")\nfunc main(){r,e:=http.Get("https://proxy.golang.org/rsc.io/quote/@v/list");if e!=nil{panic(e)};fmt.Println(r.StatusCode)}\n')
put('p/src/get.swift','import Foundation\nlet s=DispatchSemaphore(value:0)\nvar c:Int32=1\nURLSession.shared.dataTask(with:URL(string:"https://registry.npmjs.org/left-pad")!){_,r,e in print((r as? HTTPURLResponse)?.statusCode as Any, e.map{"\\($0)"}?.prefix(200) as Any);if r != nil{c=0};s.signal()}.resume()\ns.wait()\nexit(c)\n')
put('p/src/Get.java','import java.net.*;import java.net.http.*;public class Get{public static void main(String[] a)throws Exception{System.out.println(HttpClient.newBuilder().proxy(ProxySelector.getDefault()).build().send(HttpRequest.newBuilder(URI.create("https://registry.npmjs.org/left-pad")).build(),HttpResponse.BodyHandlers.discarding()).statusCode());}}')
os.makedirs(w+'/p/mod');put('p/mod/go.mod','module x\ngo 1.21\nrequire rsc.io/quote v1.5.2\n')
os.makedirs(w+'/p/cr/src');put('p/cr/Cargo.toml','[package]\nname="x"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nitoa="1"\n');put('p/cr/src/main.rs','fn main(){}')
sh('mkdir -p dist; go build -o dist/goget src/get.go; swiftc -o dist/swget src/get.swift; mkdir -p tool; mv dist/goget dist/swget tool/',400,w+'/p')
N='registry.npmjs.org';C=[('curl',f'curl -sS -o /dev/null -w "%{{http_code}}" https://{N}/left-pad',[N]),('system curl',f'/usr/bin/curl -sS -o /dev/null -w "%{{http_code}}" https://{N}/left-pad',[N]),
('git ls-remote','git ls-remote https://github.com/octocat/Hello-World HEAD | wc -c',['github.com']),('system git','/usr/bin/git ls-remote https://github.com/octocat/Hello-World HEAD | wc -c',['github.com']),
('npm view','npm view left-pad version --cache "$TMPDIR/n"',[N]),('npm install','mkdir -p dist && cd dist && echo "{}" > package.json && npm install left-pad --cache "$TMPDIR/n" --no-audit --no-fund',[N]),
('bun fetch',f'bun -e "console.log((await fetch(\'https://{N}/left-pad\')).status)"',[N]),('node fetch',f'NODE_USE_ENV_PROXY=1 node -e "fetch(\'https://{N}/left-pad\').then(r=>console.log(r.status))"',[N]),
('python urllib','python3 -c "import urllib.request as u;print(u.urlopen(\'https://pypi.org/simple/six/\').status)"',['pypi.org']),('pip download','python3 -m pip download six -d dist --no-cache-dir -q --disable-pip-version-check && ls dist | wc -l',['pypi.org','files.pythonhosted.org']),
('go program','./tool/goget',['proxy.golang.org']),('go mod download','cd mod && GOFLAGS=-mod=mod GOPATH="$TMPDIR/go" GOCACHE="$TMPDIR/gc" GOTOOLCHAIN=local go mod download && echo got',['proxy.golang.org','sum.golang.org']),
('swift program','./tool/swget',[N]),('gh','GH_CONFIG_DIR="$TMPDIR/gh" GH_TOKEN=x gh api rate_limit 2>&1 | grep -o "Bad credentials\\|limit" | head -1 | grep .',['api.github.com']),
('cargo fetch','cd cr && CARGO_HOME="$TMPDIR/c" CARGO_TARGET_DIR="$TMPDIR/t" cargo fetch 2>&1 | tail -2; ls Cargo.lock',['index.crates.io','static.crates.io']),
('ruby',f'ruby -ropen-uri -e "puts URI.open(\'https://{N}/left-pad\').status[0]"',[N]),('java','java src/Get.java',[N]),('ssh keyscan','ssh-keyscan -T 5 github.com 2>&1 | grep -c ssh-',['github.com:22']),
('openssl',f'openssl s_client -connect {N}:443 -brief </dev/null 2>&1 | grep -i verif',[N]),('dns',f'node -e "require(\'dns\').lookup(\'{N}\',(e,a)=>{{console.log(e?e.code:\'ok\');process.exit(e?1:0)}})"',[N])]
sh('git init -q; git add -A; git -c user.name=a -c user.email=a@b commit -qm i')
only=os.environ.get('ONLY')
for name,cmd,net in C:
  if only and not re.search(only,name):continue
  try:pl=sh(cmd,60,w+'/p')
  except subprocess.TimeoutExpired:print(f'{name}: PLAIN TIMEOUT');continue
  sh('rm -rf dist cr/Cargo.lock mod/go.sum; git checkout -q .',30,w+'/p')
  if pl.returncode:print(f'{name}: plain fails, skipped: {(pl.stdout+pl.stderr)[-200:]!r}',flush=True);continue
  a=dict(read=['.'],write=['dist/'],network=list(net));[a.__setitem__(k,v) if v is True else a.setdefault(k,[]).extend(v) for k,v in X.items()];first=None
  for rnd in range(5):
    put('p/vx.config.mjs','export default '+json.dumps(dict(tasks=dict(t=dict(exec=dict(command=cmd,timeout='40s',sandbox=dict(allow=a,**BOX)))))))
    l=sh(f'bun "{SRC}/packages/vx/src/bin.ts" lock');
    if l.returncode:out='LOCK '+l.stdout+l.stderr;ok=False;break
    r=sh(f'bun "{SRC}/packages/vx/src/bin.ts" run p#t --no-cache --output-logs full',90);out=r.stdout+r.stderr;ok=r.returncode==0
    if first is None:first=(ok,out)
    if ok:break
    f=re.search(r'fix: exec\.sandbox\.allow: \{(.*)\}',out);new=False
    if f:
      for k,v in re.findall(r"(\w+): \[(.*?)\](?=,|\s*$)",f[1].strip()):
        for g in re.findall(r"'((?:[^'\\]|\\.)*)'",v):
          if a.get(k) is not True and g not in a.setdefault(k,[]):a[k].append(g);new=True
    if not new:break
  sh('rm -rf dist cr/Cargo.lock mod/go.sum; git checkout -q .',30,w+'/p')
  k=lambda o:'\n     '.join(x[:220] for x in o.split('\n') if x.strip() and not re.match(r'^(::|\s+(Summary|projects|tasks|cache|info|time)|┌|p \$)',x))
  print(f'{name}: {"ok at once" if first[0] else "ok after %d rounds: %s"%(rnd,json.dumps(a)) if ok else "NEVER, %d rounds, last grants %s"%(rnd+1,json.dumps(a))}')
  if not first[0]:print('   first round:\n     '+k(first[1])[:1500])
  if not ok and rnd:print('   last round:\n     '+k(out)[:1500])
  sys.stdout.flush()
os.chdir('/');shutil.rmtree(w,ignore_errors=True)
