#!/usr/bin/env python3
"""mac-wall-cost.py: on a Mac, how long `sandbox-exec` takes to start `true` with n walls, by the way they are written. Then vx's own start with VX_DEBUG_TIMING when given a checkout."""
import subprocess,time,sys
def t(p):
  b=9e9
  for _ in range(3):
    s=time.time();r=subprocess.run(['/usr/bin/sandbox-exec','-f','/tmp/wc.sb','/usr/bin/true'],capture_output=True,text=True) if not open('/tmp/wc.sb','w').write(p)==0 else None;b=min(b,time.time()-s)
  return f'{b*1000:.0f} ms'+('' if r.returncode==0 else ' FAIL '+r.stderr[:120])
for n in(100,300,1000,2500):
  W=[f'/private/var/tmp/ws/packages/pkg-number-{i}' for i in range(n)];H='(version 1)\n(allow default)\n'
  print(n,'one rule each:',t(H+'\n'.join(f'(deny file-read-data (subpath "{w}"))' for w in W)),
    '| one rule, many paths:',t(H+'(deny file-read-data '+' '.join(f'(subpath "{w}")' for w in W)+')'),
    '| the shared parent:',t(H+'(deny file-read-data (subpath "/private/var/tmp/ws/packages"))'),
    '| literal each:',t(H+'\n'.join(f'(deny file-read-data (literal "{w}"))' for w in W)),
    '| allows + denies, one each:',t(H+'\n'.join(f'(deny file-read-data (subpath "{w}"))\n(deny file-write* (subpath "{w}"))' for w in W)),
    *['| names in one pattern, %d each:'%c+' '+t(H+'\n'.join('(deny file-read-data (regex #"^/private/var/tmp/ws/packages/('+'|'.join(w.rsplit('/',1)[1] for w in W[i:i+c])+')(/|$)"))' for i in range(0,n,c))) for c in(50,200,1000)],flush=True)
