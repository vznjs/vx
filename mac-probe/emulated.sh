#!/bin/bash
# emulated.sh <vx checkout> : the sandbox's everyday verdicts, for a vx that runs under emulation (QEMU user mode in `docker --platform`, Rosetta). `vx` must be on PATH.
export VXSRC=$1; cd "$(dirname "$0")"; . ./mk.sh > /dev/null; uname -m; bun -p 'process.arch' ; vx info | grep -E "sandbox|bun " ; mkdir -p b/src; echo '{"name":"b"}' > b/package.json; echo hid > b/src/h; echo in > a/src/i
T() { n=$1; python3 - "$2" "$3" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { %s } } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
vx lock > /tmp/lk 2>&1 || cat /tmp/lk; s=$(date +%s); perl -e 'alarm 60; exec @ARGV' vx run a#t --output-logs full > /tmp/o 2>&1; r=$?; echo "### $n: exit $r $(( $(date +%s)-s ))s (want $4)"; grep -vE "^ *(Summary|projects|info|time|cache)|^$|a \\$" /tmp/o | cut -c1-260 | head -${5:-12}; }
R="${WEAK:+weakerWhenNested: true, }allow: { read: ['.'], write: ['dist/'] }"
T plain 'mkdir -p dist; cat src/i > dist/o; cat dist/o' "$R" 0
T 'hidden read' 'cat ../b/src/h; true' "$R" 1
T 'refused write' 'echo x > src/new; true' "$R" 1
T 'net, no grant' 'curl -sS -m 5 http://example.test/ ; true' "$R" 1
T 'local server' 'bun -e "const s=Bun.serve({port:0,fetch:()=>new Response(String(1))});console.log(await (await fetch(s.url)).text());s.stop(true)"' "$R" 0
T hermetic 'cat src/i | wc -l' "hermetic: true, $R" 0
T 'no strict' 'node -v; (sleep 0.1; echo late) & wait; exit 3' "$R" 3
