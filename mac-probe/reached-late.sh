#!/bin/bash
# reached-late.sh <vx checkout> : a sandboxed task that watches two localhost ports while servers on the machine start, stop, start again, on 127.0.0.1, ::1 and every address. Prints each change with its second; plain and box should agree.
export VXSRC=$1; cd "$(dirname "$0")"; . ./mk.sh >/dev/null
cat > a/src/w.py <<'P'
import socket,time
t=time.time(); was={}
def up(h,p):
  try: socket.create_connection((h,p),.5).close(); return True
  except OSError: return False
while time.time()-t<7.5:
  for p in (45201,45202):
    u=up('localhost',p)
    if was.get(p)!=u: print('%.0f %d %s'%(time.time()-t,p,'open' if u else 'closed'),flush=True); was[p]=u
  time.sleep(.1)
P
cat > srv.py <<'P'
import socket,sys,time,threading
s=socket.socket(socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind((sys.argv[1],int(sys.argv[2]))); s.listen(50); s.settimeout(float(sys.argv[3])); e=time.time()+float(sys.argv[3])
while time.time()<e:
  try: s.accept()[0].close()
  except OSError: pass
P
cat > a/vx.config.mjs <<'P'
const c='python3 src/w.py'; export default { tasks: { plain:{exec:{command:c}}, box:{exec:{command:c,sandbox:{allow:{read:['src/'],network:['localhost:45201','localhost:45202']}}}} } }
P
vx lock >/dev/null; A=:: L=::1; python3 -c 'import socket;socket.create_server(("::1",0),family=socket.AF_INET6)' 2>/dev/null || { A=0.0.0.0 L=127.0.0.1; echo '(no IPv6 here)'; }
for t in plain box; do vx run a#$t --output-logs full > o.$t 2>&1 & sleep 1.6; python3 srv.py 127.0.0.1 45201 1.5 & sleep 1; python3 srv.py $A 45202 1.5 & sleep 2; python3 srv.py $L 45201 1.5 & sleep .1; wait; echo "$t: $(grep -E '^[0-9] 4520' o.$t | tr '\n' ';')"; done
cat > a/vx.config.mjs <<'P'
const box=n=>({read:['src/'],network:Array.from({length:n},(_,i)=>'localhost:'+(45201+i))}); export default { tasks: Object.fromEntries([0,1,8].map(n=>['n'+n,{exec:{command:'true',sandbox:{allow:box(n)}}}])) }
P
vx lock >/dev/null; for n in 0 1 8; do b=9999; for i in 1 2 3 4 5; do s=$(vx run a#n$n --output-logs full 2>&1 | grep -oE '── \([0-9.]+m?s' | grep -oE '[0-9.]+m?s' | sed 's/ms//;s/\([0-9.]*\)s$/\1e3/'); b=$(python3 -c "print(min($b,float('$s')))"); done; echo "$n ports granted, no server: ${b} ms"; done; pgrep -fa "socat.*4520" | head -3
