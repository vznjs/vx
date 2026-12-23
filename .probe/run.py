# run.py SHARD OF : runs its share of Node's tests one by one, writes "file exit" lines and each failure's last output
import sys,os,re,subprocess,glob,shutil
i,n=int(sys.argv[1]),int(sys.argv[2]);fs=sorted(glob.glob('test/parallel/test-*.*js')+glob.glob('test/es-module/test-*.*js'))
fs=[f for f in fs if re.search(r'test-(fs|child|process|net|http|https|cluster|worker|os|dgram|pipe|dns|stdin|stdio|signal|tls|file|module|require|tty|readline|listen|async|fetch|kill|spawn)',f)][::2][i::n]
os.makedirs('log',exist_ok=True);out=open(f'log/{i}','w');env={**os.environ,'TEST_THREAD_ID':str(i),'NODE_SKIP_FLAG_CHECK':'1'}
for f in fs:
  s=open(f,errors='replace').read();m=re.search(r'^// Flags: (.*)$',s,re.M);fl=m[1].split() if m else []
  p=subprocess.Popen(['node',*fl,f],env=env,stdin=subprocess.DEVNULL,stdout=open(f'log/o{i}','wb'),stderr=subprocess.STDOUT,start_new_session=True)
  try:c=p.wait(12)
  except subprocess.TimeoutExpired:c='timeout'
  try:os.killpg(p.pid,9)
  except OSError:pass
  t=open(f'log/o{i}',errors='replace').read()
  if '1..0 # Skipped' in t:c='skip '+t.split('Skipped:')[-1].strip()[:60]
  out.write(f'{f} {c}\n');out.flush()
  if c!=0:open(f'log/f-{os.path.basename(f)}','w').write(t[-3000:])
