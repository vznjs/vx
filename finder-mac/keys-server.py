#!/usr/bin/env python3
"""keys-server.py : in a real terminal, `vx watch app#dev`, dev = interactive + persistent, reads keys and answers `key x`. A library it stands on is saved (good, broken, good); after each save a key is pressed: is it answered, by the same process? Prints the screen."""
import os,pty,sys,time,select,shutil,subprocess,re
V=os.environ.get('VXREPO','/home/user/vx')+'/packages/vx/src/bin.ts'; D=os.environ.get('KSDIR','/home/user/ks'); shutil.rmtree(D,ignore_errors=True); W=D+'/w'; os.makedirs(D+'/h')
E=dict(os.environ,HOME=D+'/h',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',TERM='xterm-256color')
def w(p,t): os.makedirs(os.path.dirname(W+'/'+p),exist_ok=True); open(W+'/'+p,'w').write(t)
w('.vx/workspace.ts','export default {}\n'); w('.gitignore','dist\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n'); w('package.json','{"name":"r"}'); w('lib/package.json','{"name":"lib"}'); w('app/package.json','{"name":"app"}'); w('lib/src/a','v0\n')
w('dev.ts','process.stdin.setRawMode(true); process.stdin.on("data",(d)=>{ const c=String(d); if (c==="\\u0003") process.exit(0); process.stdout.write(`<${process.pid} key ${c}>\\r\\n`)}); process.stdout.write(`<${process.pid} up>\\r\\n`)\n')
w('lib/vx.config.ts',"export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, exec: { command: '! grep -q bad src/a && mkdir -p dist && cp src/a dist/o && echo built' } } } }\n")
w('app/vx.config.ts',"export default { tasks: { dev: { dependsOn: ['lib#build'], inputs: { files: ['src/**'] }, exec: { command: 'exec bun ../dev.ts', interactive: true, persistent: {} } } } }\n")
sh=lambda c:subprocess.run(c,shell=True,cwd=W,env=E,capture_output=True,text=True)
sh('git init -qb main; git config user.email a@b.c; git config user.name a'); r=sh(f'bun {V} lock'); print(r.stderr[-300:]); sh('git add -A; git commit -qm a')
pid,fd=pty.fork()
if pid==0: os.chdir(W); os.execvpe('bun',['bun',V,sys.argv[1] if len(sys.argv)>1 else 'watch','app#dev'],E)
buf=b''
def rd(t):
    global buf; n=len(buf); e=time.time()+t
    while time.time()<e:
        if select.select([fd],[],[],.1)[0]:
            try: buf+=os.read(fd,65536)
            except OSError: break
    return buf[n:].decode('utf8','replace')
rd(4); os.write(fd,b'a'); s=rd(1); print('start: key answered',re.findall(r'<\d+ key .>',s))
for v in ['v1','bad','bad again','v2']:
    w('lib/src/a',v+'\n'); rd(2.5); os.write(fd,b'k'); s=rd(1); print(f'after {v}: key answered',re.findall(r'<\d+ key .>',s))
for i in (1,2):
    if os.waitpid(pid,os.WNOHANG)[0]==0: os.write(fd,b'\x03'); s=rd(3); print(f'Ctrl-C {i}:',repr(re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]','',s))[-300:])
    else: print('ended'); break
else:
    try: os.kill(pid,15); print('still up')
    except OSError: pass
time.sleep(1)
print('-----'); print(re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]','',buf.decode('utf8','replace')).replace('\r',''))
