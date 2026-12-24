B="bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --compile-autoload-tsconfig packages/vx/src/bin.ts --outfile"
$B /tmp/vxmain | tail -1
for s in in rep; do python3 .probe/macgap.py /tmp/vxmain $s 200 & done; wait
python3 - <<'P'
# Ctrl-C to vx watch when it is not ignored
import subprocess as S,signal,os,time,tempfile
T=tempfile.mkdtemp(); os.makedirs(T+'/.vx'); os.makedirs(T+'/p/src'); open(T+'/p/src/a','w').write('a'); open(T+'/.vx/workspace.ts','w').write('export default { plugins: [] }'); open(T+'/p/vx.config.ts','w').write("export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, cache: true } } }")
S.run('git init -q; /tmp/vxmain lock',shell=True,cwd=T,capture_output=True); P=S.Popen(['/tmp/vxmain','watch','build','--all'],cwd=T,stdin=S.DEVNULL,stdout=S.DEVNULL,stderr=S.DEVNULL,start_new_session=True,preexec_fn=lambda: signal.signal(signal.SIGINT,signal.SIG_DFL)); time.sleep(4); t=time.time(); os.killpg(P.pid,2)
try: P.wait(20); print('Ctrl-C ended watch after %.2f s, code %s'%(time.time()-t,P.returncode))
except S.TimeoutExpired: print('Ctrl-C did not end watch in 20 s'); P.kill()
P
