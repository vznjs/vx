#!/bin/bash
# A sandboxed task that reaches localhost:PORT: (1) the port looks open with no server there;
# (2) a client that ends its request with a close loses an answer that takes over 0.5 s.
VXREPO=${VXREPO:-/home/user/vx}; W=$(mktemp -d); export HOME=$(mktemp -d) NO_COLOR=1; cd "$W"
git init -q .; mkdir -p .vx node_modules/@vzn a; for p in vx vx-sandbox; do ln -s "$VXREPO/packages/$p" node_modules/@vzn/$p; done
echo "import { sandbox } from '@vzn/vx-sandbox'
export default { plugins: [sandbox()] }" >.vx/workspace.ts
cat >srv.py <<'P'
import socket,time
s=socket.create_server(('127.0.0.1',45174))
while True:
    c,_=s.accept()
    while c.recv(100): pass
    time.sleep(1)
    try: c.sendall(b'answer')
    except OSError: pass
    c.close()
P
cat >a/open.py <<'P'
import socket,time,sys
t=time.time()
while time.time()-t<3:
    try: socket.create_connection(('localhost',45174)).close(); print('port is open after %.1fs'%(time.time()-t)); sys.exit()
    except OSError: time.sleep(.2)
print('port is closed')
P
cat >a/ask.py <<'P'
import socket
c=socket.create_connection(('localhost',45174)); c.sendall(b'question'); c.shutdown(socket.SHUT_WR); print('got',c.recv(100))
P
cat >a/vx.config.mjs <<'C'
const s={ allow: { read: ['.'], network: ['localhost:45174'] } }
const t=(command,sandbox)=>({ exec: sandbox ? { command, sandbox } : { command } })
export default { tasks: { 'open-plain': t('python3 open.py'), 'open-box': t('python3 open.py',s), 'ask-plain': t('python3 ask.py'), 'ask-box': t('python3 ask.py',s) } }
C
vx() { bun "$VXREPO/packages/vx/src/bin.ts" "$@"; }
vx lock >/dev/null
for t in open-plain open-box; do echo "$t, no server: $(vx run a#$t | grep '^port')"; done
python3 srv.py & S=$!; sleep 1
for t in ask-plain ask-box; do echo "$t: $(vx run a#$t | grep '^got')"; done; kill $S
