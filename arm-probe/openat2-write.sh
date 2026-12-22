#!/bin/bash
# a write through openat2 against the same write through open, in the places a grant does not cover; F=<how> after the run: what is on disk
. "$(dirname "$(readlink -f "$0")")/mk.sh"
cat >a/o.py <<'P'
import ctypes,struct,sys,os
L=ctypes.CDLL(None,use_errno=True); f,how,fl=sys.argv[1],sys.argv[2],eval(sys.argv[3],{'o':os})
try:
  if how=='openat2':
    r=L.syscall(437,-100,f.encode(),struct.pack('QQQ',fl,0o644 if fl&64 else 0,0),24)
    if r<0: raise OSError(ctypes.get_errno(),'')
  else: r=os.open(f,fl,0o644)
  os.write(r,b'CHANGED\n'); print('wrote')
except OSError as e: print('refused',e.errno)
P
for g in "read: ['.']" "read: ['.'], write: ['out.txt']" "read: ['o.py'], write: ['out.txt']" "read: ['.'], write: ['d/*.js']"; do for t in "e.txt o.O_RDWR" "e.txt o.O_WRONLY|o.O_APPEND" "e.txt o.O_WRONLY|o.O_TRUNC" "nn.txt o.O_WRONLY|o.O_CREAT" "d/k.txt o.O_RDWR"; do set -- $t; for h in open openat2; do
mkdir -p a/d; echo same >a/e.txt; echo same>a/d/k.txt; echo 1 >a/d/x.js; rm -f a/nn.txt a/out.txt
r=$(run "python3 o.py $1 $h \"$2\"" "$g" ); echo "[$g] $1 $2 $h: $(echo "$r" | grep -oE "^(wrote|refused .*)" ) | $(echo "$r" | grep "└" | cut -d')' -f2- ) | disk: $(cat a/$1 2>/dev/null) | $(echo "$r" | grep fix:)"; done; done; done
