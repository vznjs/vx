#!/bin/bash
# weaker-threads.sh <vx checkout> : 30 refused writes on threads of Node, Bun and Python and one relative one, with weakerWhenNested. Run it in an unprivileged container (docker run --security-opt seccomp=unconfined).
export VXSRC=$1; cd /mnt/project-files/org/hardening-findings/sandbox-and-plugins; . ./mk.sh >/dev/null
cat > a/src/t.mjs <<'J'
import fs from 'node:fs'; import {Worker,isMainThread} from 'node:worker_threads'
if(isMainThread){ await Promise.allSettled(Array.from({length:30},(_,i)=>fs.promises.writeFile('src/n'+i,'x'))); await new Promise(r=>new Worker(new URL(import.meta.url)).on('exit',r)) } else { try{fs.writeFileSync('src/w','x')}catch{}; process.chdir }
J
printf 'import threading,os\ndef f(i):\n  try: open("src/p%%d"%%i,"w")\n  except OSError: pass\nfor i in range(30): threading.Thread(target=f,args=(i,)).start()\n' > a/src/t.py
for c in 'node src/t.mjs' 'bun src/t.mjs' 'python3 src/t.py' 'cd src; (echo x > rel; true)'; do python3 - "$c" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { weakerWhenNested: true, allow: { read: ['src/'], write: ['dist/'] } } } } } }"%json.dumps(sys.argv[1]))
P
vx lock >/dev/null; s=$(date +%s%N); vx run a#t --output-logs full > o 2>&1; r=$?; echo "$c: exit $r, named $(grep -o 'a/src/[a-z]*[0-9]*\]' o | sort -u | wc -l) $(grep -oE 'and [0-9]+ more.*' o | head -1) $(grep -c 'cannot run' o) $(( ($(date +%s%N)-s)/1000000 ))ms"; done
