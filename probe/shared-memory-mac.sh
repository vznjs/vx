#!/bin/bash
# shared-memory-mac.sh CHECKOUT: what vx records as peak memory for a browser test and forked workers on a Mac, against the system's own footprint of the tree.
R=$1; W=$(mktemp -d /private/tmp/smXXXXXX); cd "$W"; export T=$W R NO_COLOR=1
npm init -y >/dev/null; npm install playwright@1.61.0 >/dev/null 2>&1; npx playwright install chromium-headless-shell >/dev/null 2>&1
mkdir -p .vx p node_modules/@vzn; ln -s "$R/packages/vx" node_modules/@vzn/vx; echo node_modules > .gitignore; echo 'export default { plugins: [] }' > .vx/workspace.ts
cat > p/browser.js <<'P'
const { chromium } = require('playwright')
;(async () => { const bs = await Promise.all([1,2,3,4].map(() => chromium.launch())); for (const b of bs) { const g = await b.newPage(); await g.setContent('<h1>hi</h1>'.repeat(500)) } await new Promise(r => setTimeout(r, 6000)); for (const b of bs) await b.close() })()
P
cat > p/fork.py <<'P'
import os, time
data = b'x' * (200 << 20); kids = []
for _ in range(8):
    k = os.fork()
    if k == 0: data.count(b'y'); time.sleep(6); os._exit(0)
    kids.append(k)
for k in kids: os.waitpid(k, 0)
P
cat > p/look.sh <<'P'
# look.sh NAME CMD...: runs CMD; after 4 s the tree's resident sizes added up, and `footprint` of the same processes
n=$1; shift; "$@" & P=$!; sleep 4
tree(){ echo $1; for c in $(pgrep -P $1); do tree $c; done; }
L=$(tree $P); { echo "processes $(echo $L | wc -w)"; ps -o rss= -p $(echo $L | tr ' ' ,) | awk '{s+=$1} END{printf "ps added up: %d MB\n", s/1024}'; sudo footprint $(for p in $L; do echo -p $p; done) 2>&1 | grep -iE 'footprint' | tail -3; bun "$R/probe/mac-footprint.ts" $P; } > $T/$n.txt
wait $P
P
cat > p/vx.config.mjs <<'P'
const t = (n, c) => [n, { exec: { command: `bash look.sh ${n} ${c}`, env: { passThrough: ['T', 'R', 'HOME'] } } }]
export default { name: 'p', tasks: Object.fromEntries([t('browser', 'node browser.js'), t('fork', 'python3 fork.py')]) }
P
git init -q; vx(){ bun "$R/packages/vx/src/bin.ts" "$@"; }; vx lock | tail -1
for n in browser fork; do vx run --all $n > o 2>&1; echo "== $n exit $?: vx says $(vx last --format json | grep -m1 -o 'peakRssBytes": *[0-9]*' | grep -o '[0-9]*$' | awk '{printf "%d", $1/1048576}') MB"; cat $T/$n.txt; done; tail -5 o
