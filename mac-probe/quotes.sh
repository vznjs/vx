#!/bin/bash
# quotes.sh : how many quoted words a sandboxed command may hold, and how many arguments `vx run t -- …` may forward.
. "$(dirname "$0")/mk.sh"
cfg(){ python3 - "$1" "$2" <<'P'
import sys,json
json_=json.dumps
c,box=sys.argv[1],sys.argv[2]=='box'
e={'command':c}
if box:e['sandbox']={'allow':{'read':['.']}}
open('a/vx.config.mjs','w').write('export default '+json_({'tasks':{'t':{'exec':e}}}))
P
vx lock >/dev/null; }
try(){ vx run a#t --output-logs full "$@" >o 2>&1; e=$?; echo "exit $e $(\grep -E '^[0-9]+$|vx\]' o | head -1 | cut -c1-420)"; }
echo "== words in single quotes in the command"; for n in 20 50 80 100 150 200 400; do for m in plain box; do cfg "printf '%s\n' $(seq -f "'src/file%g.ts'" $n | tr '\n' ' ')| wc -l" $m; echo "$n $m: $(try)"; done; done
echo "== arguments after --"; for a in 'src/file%g.ts' 'src/my file%g.ts' 'src/[id]/file%g.ts'; do for n in 50 100 200 400 1000 2000; do seq -f "$a" $n >args; mapfile -t A <args; for m in plain box; do cfg "sh -c 'echo \$#' x" $m; echo "$a x$n $m: $(try -- "${A[@]}")"; done; done; done
