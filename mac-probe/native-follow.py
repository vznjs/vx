#!/usr/bin/env python3
"""native-follow.py <vx checkout> [names]: compilers and system tools in the sandbox, from `read [.] write [dist/]`, adding exactly what vx prints until the task passes, then 5 more runs. macOS or Linux."""
import os,json,subprocess,tempfile,re,sys,shutil
from concurrent.futures import ThreadPoolExecutor
SRC=sys.argv[1]
E={k:v for k,v in os.environ.items() if 'proxy' not in k.lower() and k!='GITHUB_ACTIONS'}; E.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1',NEXT_TELEMETRY_DISABLED='1')
FILES={'src/m.c':'#include <stdio.h>\nint main(){puts("c");return 0;}\n','src/m.swift':'import Foundation\nprint("s", FileManager.default.currentDirectoryPath.count > 0)\n','Makefile':'dist/m: src/m.c\n\t@mkdir -p dist\n\tcc -o dist/m src/m.c\n','go.mod':'module x\n\ngo 1.21\n','m.go':'package main\nimport ("fmt";"net/http";"os/user")\nfunc main(){u,_:=user.Current();fmt.Println(u!=nil,http.StatusOK)}\n','m_test.go':'package main\nimport ("testing";"net/http/httptest";"net/http")\nfunc TestA(t *testing.T){s:=httptest.NewServer(http.NotFoundHandler());defer s.Close();r,e:=http.Get(s.URL);if e!=nil||r.StatusCode!=404{t.Fatal(e)}}\n','Cargo.toml':'[package]\nname="x"\nversion="0.1.0"\nedition="2021"\n','src/main.rs':'fn main(){println!("{}",std::env::current_dir().unwrap().exists());}\n#[test] fn t(){let f=std::env::temp_dir().join("q");std::fs::write(&f,"1").unwrap();}\n','Package.swift':'// swift-tools-version:5.5\nimport PackageDescription\nlet package = Package(name:"x",targets:[.executableTarget(name:"x",path:"sw")])\n','sw/main.swift':'print("sw")\n','t.py':'import unittest,tempfile,subprocess,sys\nclass A(unittest.TestCase):\n  def test_a(self):\n    with tempfile.TemporaryDirectory() as d: self.assertEqual(subprocess.run([sys.executable,"-c","print(1)"],capture_output=True).stdout,b"1\\n")\nunittest.main()\n','CMakeLists.txt':'cmake_minimum_required(VERSION 3.10)\nproject(x C)\nadd_executable(x src/m.c)\n','Info.plist':'<?xml version="1.0"?><plist version="1.0"><dict><key>A</key><string>b</string></dict></plist>'}
C={k:(v,{}) for k,v in {'cc':'mkdir -p dist && cc -o dist/m src/m.c && dist/m','make':'make && dist/m','cc -g dsym':'mkdir -p dist && cc -g -o dist/m src/m.c && (command -v dsymutil >/dev/null && dsymutil dist/m || true)','codesign':'mkdir -p dist && cc -o dist/m src/m.c && codesign -f -s - dist/m && codesign -v dist/m','swiftc':'mkdir -p dist && swiftc -o dist/s src/m.swift && dist/s','swift build':'swift build --scratch-path dist/sb && dist/sb/debug/x','go build':'go build -o dist/g . && dist/g','go test':'go test ./...','cargo build':'cargo build --offline --target-dir dist/t && dist/t/debug/x','cargo test':'cargo test --offline --target-dir dist/t','cmake':'cmake -S . -B dist/cm >/dev/null && cmake --build dist/cm && dist/cm/x','venv':'python3 -m venv --without-pip dist/v && dist/v/bin/python -c "print(1)"','unittest':'python3 t.py','plutil':'plutil -lint Info.plist && plutil -convert json -o dist/i.json Info.plist','ruby':'ruby -e "require \'json\';require \'tempfile\';Tempfile.create{};puts 1"','perl':'perl -MFile::Temp=tempfile -e "tempfile();print 1"','git archive':'git --version && git diff --no-index src/m.c src/m.c','zip':'mkdir -p dist && zip -qr dist/z.zip src && unzip -l dist/z.zip >/dev/null','java':'mkdir -p dist && printf "class A{public static void main(String[] a){System.out.println(1);}}" > dist/A.java && java dist/A.java'}.items()}
def go(name):
  cmd,x=C[name]; w=tempfile.mkdtemp(prefix='wf',dir='/var/tmp'); env={**E,'HOME':w+'-h'}; os.makedirs(w+'-h')
  sh=lambda c: subprocess.run(c,shell=True,cwd=w,env=env,capture_output=True,text=True,timeout=200)
  sh(f'git init -q .; mkdir -p .vx p node_modules/@vzn; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/')
  open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n"); open(w+'/p/package.json','w').write('{"name":"p"}')
  open(w+'/package-lock.json','w').write('{"name":"r","lockfileVersion":3,"packages":{}}'); open(w+'/package.json','w').write('{"name":"r","private":true,"workspaces":["p"]}')
  for f,s in FILES.items(): os.makedirs(os.path.dirname(w+'/p/'+f),exist_ok=True); open(w+'/p/'+f,'w').write(s)
  g={'read':['.'],'write':['dist/']}
  for k,v in x.items(): g[k]=g.get(k,[])+v
  def lock(sb):
    open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':{'t':{'exec':{'command':cmd,**({'sandbox':{'allow':g}} if sb else {})}}}})); return sh('vx lock')
  lock(False); r=sh('vx run p#t 2>&1 </dev/null')
  if r.returncode: shutil.rmtree(w,ignore_errors=True); return name,'PLAIN FAILS '+r.stdout[:1500]
  sh('rm -rf p/dist p/.next'); res=''; hist=[]
  for n in range(14):
    l=lock(True)
    if l.returncode: res='ADVICE REFUSED BY LOCK '+re.sub(r'\s+',' ',l.stdout+l.stderr)[:400]; break
    r=sh('vx run p#t 2>&1 </dev/null'); o=r.stdout
    if r.returncode==0:
      L=[sh('vx run p#t 2>&1 </dev/null') for _ in range(5)]; bad=[q.stdout for q in L if q.returncode]
      if not bad: res=f'passes after {n} rounds, 6 of 6 | '+json.dumps(hist); break
      o=bad[0]; hist.append(f'passed, then {len(bad)} of 5 failed')
    new=[]
    for b in re.findall(r'(?:fix: exec\.sandbox\.)?allow: \{([^}]*)\}',o):
      for k,v in re.findall(r'(\w+): (\[[^\]]*\]|true)',b):
        if v=='true':
          if g.get(k) is not True: g[k]=True; new.append(k)
          continue
        for e in re.findall(r"'([^']*)'",v):
          if e not in g.setdefault(k,[]): g[k].append(e); new.append(k+' '+e)
    hist.append(new)
    if not new: res=f'STUCK in round {n} | '+json.dumps(hist)+'\n'+o.split('  Summary')[0][-1100:]; break
  else: res='NOT DONE after 14 | '+json.dumps(hist)[-900:]
  sh('chmod -R u+w .'); shutil.rmtree(w,ignore_errors=True); shutil.rmtree(w+'-h',ignore_errors=True); return name,res
with ThreadPoolExecutor(2) as ex:
  for c,r in ex.map(go,sys.argv[2:] or list(C)): print('##',c,'=>',r,flush=True)
