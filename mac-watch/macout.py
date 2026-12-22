#!/usr/bin/env python3
"""macout.py <vx.ts> <dir> <seed> <steps>: a random output tree is built, cleared, restored;
the restored tree must equal the built one (names, bytes, x bit, links, empty folders).
Outputs change shape between steps: a file becomes a folder, a name changes only by case or by
Unicode form, a folder loses its write bit. Runs on whatever disk <dir> is on."""
import os,sys,random,subprocess,json,hashlib,tempfile,shutil,stat
VX,BASE,SEED,STEPS=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4])
R=random.Random(SEED)
env={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','NO_COLOR':'1','GIT_AUTHOR_NAME':'a','GIT_AUTHOR_EMAIL':'a@a','GIT_COMMITTER_NAME':'a','GIT_COMMITTER_EMAIL':'a@a'}
for k in('BUN_OPTIONS','NODE_ENV','CI','GITHUB_ACTIONS'):env.pop(k,None)
W=tempfile.mkdtemp(prefix='mo',dir=BASE); env['HOME']=tempfile.mkdtemp(prefix='moh')
LINKS=True
try: os.symlink('x',W+'/lnk'); os.unlink(W+'/lnk')
except OSError: LINKS=False
def w(p,s):
    p=os.path.join(W,p); os.makedirs(os.path.dirname(p),exist_ok=True); open(p,'w').write(s)
w('.vx/workspace.ts','export default { plugins: [] }'); w('package.json','{"name":"r","private":true}'); w('.gitignore','dist\n.vx/cache\n')
w('a/package.json','{"name":"a"}')
w('a/vx.config.mjs',"export default {tasks:{build:{exec:{command:'python3 ../gen.py'},inputs:{files:['src/**']},outputs:{files:['dist/**']},cache:true}}}")
w('gen.py',r'''
import json,os
for e in json.load(open('src/plan.json')):
    p='dist/'+e['p']; os.makedirs(os.path.dirname(p),exist_ok=True)
    if e['k']=='d': os.makedirs(p,exist_ok=True)
    elif e['k']=='l': os.symlink(e['t'],p)
    else:
        open(p,'w').write(e['c']*e['n'])
        if e['x']: os.chmod(p,0o755)
''')
NAMES=['a','A','b','B','caf\u00e9','cafe\u0301','\u00c5ngstrom','A\u030angstrom','index.js','Index.js','.DS_Store','._x','with space','\ud55c\uae00','\u1112\u1161\u11ab\u1100\u1173\u11af','x','\U0001f600.txt','straße','STRASSE']
if os.environ.get('ASCII'): NAMES=['a','b','c','index.js','main.css','x','with space','lib','.hidden','assets']
import unicodedata
fold=lambda s:unicodedata.normalize('NFD',s).casefold() 
def plan():
    out=[];used={} # folded path -> kind; parents are folders
    for _ in range(R.randint(1,9)):
        parts=[R.choice(NAMES) for _ in range(R.choice([1,1,2,2,3]))]
        ok=True
        for i in range(1,len(parts)):
            f=fold('/'.join(parts[:i]))
            if used.get(f,('d','/'.join(parts[:i])))!=('d','/'.join(parts[:i])): ok=False
        f=fold('/'.join(parts))
        if not ok or f in used: continue
        for i in range(1,len(parts)): used[fold('/'.join(parts[:i]))]=('d','/'.join(parts[:i]))
        k=R.choice('ffffffd'+('l' if LINKS else ''))
        used[f]=('d','/'.join(parts)) if k=='d' else (k,'')
        out.append({'p':'/'.join(parts),'k':k,'c':R.choice(['x','y\n','\u00e9']),'n':R.choice([0,1,1,50,70000]),'x':R.random()<.3,'t':R.choice(['a','missing','index.js'])})
    return out or [{'p':'a','k':'f','c':'q','n':1,'x':False,'t':''}]
def snap():
    o={}
    for d,ds,fs in os.walk(W+'/a/dist'):
        r=os.path.relpath(d,W+'/a/dist')
        for n in ds+fs:
            p=os.path.join(d,n); s=os.lstat(p); k=os.path.join(r,n)
            if stat.S_ISLNK(s.st_mode): o[k]=('l',os.readlink(p))
            elif stat.S_ISDIR(s.st_mode): o[k]=('d',)
            else: o[k]=('f',hashlib.md5(open(p,'rb').read()).hexdigest(),bool(s.st_mode&0o100))
    return o
def run(*a):
    r=subprocess.run(['bun',VX,*a],cwd=W,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=120); return r.returncode,r.stdout+r.stderr
for a in(['init','-q'],['add','-A'],['commit','-qm','i']): subprocess.run(['git',*a],cwd=W,env=env,check=True)
DBG=os.environ.get('DBG')
print('dir',W,'links',LINKS,run('lock')[0])
seen=[];bad=0
for i in range(STEPS):
    if seen and R.random()<.55: pl,ref=R.choice(seen)
    else: pl,ref=plan(),None
    w('a/src/plan.json',json.dumps(pl))
    rc,o=run('run','build','--all')
    hit='↺' in o or 'hit' in o or 'up to date' in o or 'restored' in o
    s=snap()
    if rc!=0: bad+=1; print('step',i,'RC',rc,o[-900:],json.dumps(pl))
    elif ref is None: seen.append((pl,s))
    elif s!=ref:
        bad+=1; print('step',i,'WRONG hit',hit,{k:(ref.get(k),s.get(k)) for k in set(ref)|set(s) if ref.get(k)!=s.get(k)})
    elif 'miss' in o: print('step',i,'MISSED AGAIN',[l for l in o.splitlines() if 'miss' in l][:2])
    if DBG: print('step',i,'again' if ref is not None else 'new',json.dumps(pl)[:700],'| said',[' '.join(l.split())[:260] for l in o.splitlines() if 'a#build' in l or '[vx]' in l][:4]); print('   disk',json.dumps(sorted(s))[:900])
    if DBG and bad:
        print(subprocess.run(['bun',DBG,W+'/a'],capture_output=True,text=True).stdout[:3500]); break
    if bad>4: break
print('seed',SEED,'steps',i+1,'bad',bad)
