#!/bin/bash
# mac-many-workers.sh CHECKOUT: tasks that each start 8 worker processes of 350 MB, on a Mac with 7 GB: what vx records and reserves, and what running them side by side costs.
R=$1; W=$(mktemp -d /private/tmp/mwXXXXXX); cd "$W"; export T=$W NO_COLOR=1; echo "memory $(($(sysctl -n hw.memsize)>>20)) MB, $(sysctl -n hw.ncpu) cores"
mkdir -p .vx node_modules/@vzn; for p in vx vx-history; do ln -s "$R/packages/$p" node_modules/@vzn/$p; done; echo node_modules > .gitignore
echo "import { vxHistory } from '@vzn/vx-history'
export default { plugins: [vxHistory()] }" > .vx/workspace.ts
cat > w.py <<'P'
# one worker: 350 MB of its own, read through again and again for 4 s of work
import os, time
b = bytearray(os.urandom(350 << 20)); n = 0
for r in range(40):
    for i in range(0, len(b), 4096): n += b[i]
P
echo 'for i in 1 2 3 4 5 6 7 8; do python3 ../w.py & done; wait' > t.sh
for i in 1 2 3; do mkdir p$i; echo "export default { name: 'p$i', tasks: { test: { exec: { command: 'bash ../t.sh' } } } }" > p$i/vx.config.mjs; done
git init -q; vx(){ bun "$R/packages/vx/src/bin.ts" "$@"; }; vx lock | tail -1
(cd p1; bash ../t.sh & sleep 6; ps -A -o rss=,command= | grep 'w.py' | grep -v grep | awk '{s+=$1} END{print NR " workers hold " int(s/1024) " MB"}'; wait)
sw(){ sysctl -n vm.swapusage; vm_stat | grep -E 'Swapouts|Compressions'; }
for c in 1 3 3 1; do vx run --all test --concurrency $c > o 2>&1; echo "== --concurrency $c: exit $? $(grep -E '^ *time' o) $(grep -oE 'admit held.*in all' o)"; sw | tr '\n' ' '; echo; done
vx history | grep test
