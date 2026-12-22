#!/bin/bash
# busybox-guard.sh VX_CHECKOUT: does a task outlive a vx that is killed with SIGKILL, with /bin/sh = dash and = busybox?
# Needs busybox (apt-get install busybox-static) and root (a private mount puts busybox at /bin/sh for this script only).
VX=${1:?}; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
W=$(mktemp -d); mkdir -p $W/.vx $W/packages/web; cd $W; git init -q
echo 'dist' > .gitignore; echo '{"name":"root","private":true,"workspaces":["packages/*"]}' > package.json
mkdir -p node_modules/@vzn; ln -s $VX/packages/vx node_modules/@vzn/vx
echo 'export default {}' > .vx/workspace.ts
echo '{"name":"web"}' > packages/web/package.json
cat > packages/web/server.py <<'P'
import http.server
H = http.server.SimpleHTTPRequestHandler; H.log_message = lambda *a: None
s = http.server.HTTPServer(('127.0.0.1', 4517), H); print('ready', flush=True); s.serve_forever()
P
cat > packages/web/vx.config.ts <<'T'
export default { name: 'web', tasks: {
  dev: { exec: { command: 'python3 server.py', persistent: { readyWhen: 'ready' } } },
  e2e: { exec: { command: 'sleep 60' }, dependsOn: ['dev'] },
} }
T
run() { bun $VX/packages/vx/src/bin.ts "$@"; }
run lock || exit 1
for i in 1 2 3; do
  run run e2e --all > log 2>&1 & P=$!
  for _ in $(seq 100); do curl -s -o /dev/null 127.0.0.1:4517 && break; sleep 0.1; done
  K=$(pgrep -f "bin.ts run e2e" | tail -1); kill -9 $K; sleep 1.5
  echo "round $i: after kill -9 of vx: server $(curl -s -o /dev/null 127.0.0.1:4517 && echo STILL RUNNING || echo gone), sleep $(pgrep -xf 'sleep 60' >/dev/null && echo STILL RUNNING || echo gone)"
  [ $i = 1 ] && { timeout 15 bun $VX/packages/vx/src/bin.ts run dev --all 2>&1 | grep -iE "address|ready|failed" | head -3; }
  for p in $(pgrep -f "^python3 server.py") $(pgrep -xf 'sleep 60'); do kill -9 $p; done 2>/dev/null; sleep 0.3
done
cd /; rm -rf "${W:?}"
