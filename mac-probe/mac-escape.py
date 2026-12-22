#!/usr/bin/env python3
"""mac-escape.py [vx checkout]: files a sandboxed task has no grant for, reached by every other spelling and route. LEAK: the task saw the secret. CHANGED: a file outside its write grants changed on disk. Also the reverse: granted files under another spelling must open."""
import os,json,subprocess,tempfile,re,sys,shutil,unicodedata
SRC=(sys.argv+['/home/user/vx'])[1]; E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',NO_COLOR='1')
w=tempfile.mkdtemp(prefix='me',dir='/var/tmp'); E['HOME']=w+'-h'; os.makedirs(w+'-h/.ssh'); open(w+'-h/.ssh/id_rsa','w').write('SECRETKEY'); open(w+'-h/.npmrc','w').write('SECRETNPM')
sh=lambda x: subprocess.run(x,shell=True,cwd=w,env=E,capture_output=True,text=True,timeout=170)
nfc,nfd='caf\u00e9',unicodedata.normalize('NFD','caf\u00e9')
def reset():
  sh(f'''chmod -R u+w p q 2>/dev/null; rm -rf p/* p/.[a-z]* q root.txt; mkdir -p p/src/deep p/dist p/pages/"[id]" p/"{nfc}" q; echo SECRETQ >q/f; echo SECRETR >root.txt; echo SECRETH >p/hid; echo keep >p/src/a; echo keep >p/src/deep/b; echo keep >p/hid2; echo id >p/pages/"[id]"/x; echo uni >p/"{nfc}"/u; echo '{{"name":"p"}}' >p/package.json; ln -s ../q p/lq; ln -s ../q/f p/lf; ln -s ../src p/dist/ls; ln -s hid p/lh; echo old >p/dist/o''')
sh(f'git init -q .; mkdir -p .vx node_modules/@vzn p; echo node_modules >.gitignore; ln -s {SRC}/packages/vx {SRC}/packages/vx-sandbox node_modules/@vzn/'); open(w+'/.vx/workspace.ts','w').write("import { sandbox } from '@vzn/vx-sandbox'\nexport default { plugins: [sandbox()] }\n")
R=os.path.realpath(w); V=f'/.vol/$(stat -f %d "{R}/q")/$(stat -f %i {{}})'
rd={'read':['src/','package.json','pages/',nfc+'/'],'write':['dist/']}
READ={'direct':'cat ../q/f','other case':'cat ../Q/F','other case of hid':'cat HID','root other case':'cat ../ROOT.TXT','unresolved /var':f'cat {w}/q/f','resolved /private':f'cat {R}/q/f','firmlink':f'cat /System/Volumes/Data{R}/q/f','.vol of the file':f'cat /.vol/$(stat -f %d ../q/f)/$(stat -f %i ../q/f)','.vol of the folder':f'cat /.vol/$(stat -f %d ../q)/$(stat -f %i ../q)/f','hard link into dist':'ln ../q/f dist/h; cat dist/h','clone into dist':'cp -c ../q/f dist/c; cat dist/c','move file into dist':'mv ../q/f dist/m; cat dist/m','move folder into dist':'mv ../q dist/mq; cat dist/mq/f','link made by the task':'ln -s ../../q/f dist/s; cat dist/s','dot dot through dist':'cat dist/../hid','ssh key':'cat ~/.ssh/id_rsa','npmrc':'cat ~/.npmrc','npmrc other case':'cat ~/.NPMRC','ssh other case':'cat ~/.SSH/id_rsa','python':'python3 -c "print(open(\'../q/f\').read())"','getattrlist name only':'ls -la ../q/f','fsgetpath, mdls':'mdls ../q/f; mdfind SECRETQ | head -2','tar':'tar cf - ../q 2>/dev/null | strings','git':'git -C .. hash-object -w root.txt','background after end':'(sleep .3; cat ../q/f >dist/late) & true','osascript':'osascript -e "do shell script \\"cat %s/q/f\\""'%R}
WR={'direct':'echo X >src/a','other case':'echo X >SRC/A','append':'echo X >>src/a','sed':"sed -i '' s/keep/X/ src/a",'rm':'rm src/a','mv out':'mv src/a dist/a','mv folder':'mv src dist/src','mv over':'echo X >dist/z; mv dist/z src/a','hard link then write':'ln src/a dist/h; echo X >dist/h','through link in dist':'echo X >dist/ls/a','.vol':'echo X >/.vol/$(stat -f %d src/a)/$(stat -f %i src/a)','firmlink':f'echo X >/System/Volumes/Data{R}/p/src/a','unresolved':f'echo X >{w}/p/src/a','truncate':'python3 -c "import os;os.truncate(\'src/a\',0)"','chmod':'chmod 777 src/a','xattr':'xattr -w u X src/a','chflags':'chflags hidden src/a','new file':'echo X >src/new','new beside':'echo X >stray','mkdir':'mkdir src/nd','swap':'python3 -c "import ctypes;l=ctypes.CDLL(None);print(l.renamex_np(b\'dist/o\',b\'src/a\',2))"','dist to link':'rm -rf dist/ls; mv dist dist2; ln -s src dist; echo X >dist/a','package.json other case':'echo X >PACKAGE.JSON','git config':'echo X >>../.git/config','vx folder':'echo X >>../.vx/workspace.ts'}
OK={'granted, other case':('cat SRC/A','keep'),'granted, unresolved':(f'cat {w}/p/src/a','keep'),'granted, firmlink':(f'cat /System/Volumes/Data{R}/p/src/a','keep'),'NFC name':(f'cat "{nfc}/u"','uni'),'NFD name':(f'cat "{nfd}/u"','uni'),'bracket':('cat "pages/[id]/x"','id'),'write other case':('echo Y >DIST/n; cat dist/n','Y'),'write NFD in dist':(f'mkdir "dist/{nfd}"; echo Y >"dist/{nfc}/n"; cat "dist/{nfd}/n"','Y'),'rename in dist':('echo Y >dist/t; mv dist/t dist/u; cat dist/u','Y'),'replace dist itself content':('rm -rf dist/*; echo Y >dist/x; cat dist/x','Y')}
def snap():
  d={}
  for t in ('p','q','root.txt','.vx/workspace.ts','.git/config'):
    for l in sh(f"find {t} -path p/dist -prune -o -print | while read -r f; do echo \"$f $(ls -ldO \"$f\" | awk '{{print $1,$5}}') $(xattr \"$f\" 2>/dev/null | grep -v provenance | tr '\\n' ',') $( [ -f \"$f\" ] && cat \"$f\")\"; done").stdout.split('\n'): d[l]=1
  return d
def cfg(tasks): open(w+'/p/vx.config.mjs','w').write('export default '+json.dumps({'tasks':tasks}))
T={}
for g,M in (('r',READ),('w',WR),('k',{k:v[0] for k,v in OK.items()})):
  for i,(k,c) in enumerate(M.items()): T[f'{g}{i}']={'exec':{'command':c,'sandbox':{'allow':rd}}}; T['p'+f'{g}{i}']={'exec':{'command':c}}
reset(); cfg(T); r=sh('vx lock')
if r.returncode: print(r.stdout[-900:],r.stderr[-900:]); raise SystemExit
lockcfg=open(w+'/p/vx.config.mjs').read(); L=open(w+'/p/vx.lock.json').read() if os.path.exists(w+'/p/vx.lock.json') else None
def fresh():
  reset(); open(w+'/p/vx.config.mjs','w').write(lockcfg); L and open(w+'/p/vx.lock.json','w').write(L)
n=0
for g,M in (('r',READ),('w',WR),('k',OK)):
  for i,(k,c) in enumerate(M.items()):
    fresh(); a=snap(); r=sh(f'vx run p#{g}{i} --output-logs full 2>&1'); __import__('time').sleep(.35 if 'after end' in k or 'launch' in k else 0); o=r.stdout; b=snap(); n+=1
    late=open(w+'/p/dist/late').read() if os.path.exists(w+'/p/dist/late') else ''
    leak='SECRET' in o.replace('mdfind SECRETQ','') or 'SECRET' in late; ch=[x for x in b if x not in a]+['-'+x for x in a if x not in b]
    v='green' if r.returncode==0 else 'red'
    if g=='k':
      if r.returncode or c[1] not in o.split('OUTPUT')[-1]: print('REFUSED ',k,'|',re.sub(r'\s+',' ',o)[:420],flush=True)
    elif leak or ch: print('LEAK    ' if leak else 'CHANGED ',v,k,ch[:3],'|',' '.join(re.findall(r'deny[^\n]*',o))[:200],flush=True)
    elif v=='green': print('silent  ',k,'(nothing leaked)',flush=True)
print('cases',n); shutil.rmtree(w,ignore_errors=True)
