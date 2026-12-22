#!/bin/bash
# weaker-strace.sh <vx checkout> : refused reads and writes with and without `weakerWhenNested`, under vx's observer and under its strace fallback. "named" = the task fails with a violation, "SILENT" = green.
export VXSRC=$1; cd "$(dirname "$0")"; . ./mk.sh >/dev/null; mkdir -p a/hid b
for c in 'cat hid/x; true' 'echo x > src/new; true' 'touch src/new2; true' 'mkdir src/d; true' 'rm src/x; true' 'echo x >> src/x; true'; do echo 1 > a/hid/x; echo 1 > a/src/x
 for w in '' 'weakerWhenNested: true, '; do python3 - "$c" "$w" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { %sallow: { read: ['src/'], write: ['dist/'] } } }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: [] } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
 vx lock > /tmp/ws.lk 2>&1 || cat /tmp/ws.lk
 for s in 0 1; do VX_DEBUG_STRACE=$s vx run a#t --force --output-logs full > /tmp/ws.o 2>&1; r=$?; [ $r = 0 ] && v=SILENT || v=named; grep -q "VIOLATIONS" /tmp/ws.o || v="$v(no list)"; printf '%-14s' "$v"; done; echo -n "| "; done; echo "$c"; done; echo "columns: plain observer, plain strace | weaker observer, weaker strace"; grep -v '^$' /tmp/ws.o | head -12
