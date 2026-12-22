#!/bin/bash
# probe-file.sh DIR [SECONDS]: 40 packages, everything cached. One terminal starts and stops `vx watch build`, another runs `vx run build --all` again and again with nothing edited.
# POLL=--poll: the watch polls, as on a Docker mount of a Mac folder.
# Every run after the first must be all hits. Prints the runs that were not, with what vx said, and whether a key saw `.vx-watch-probe` (the file vx watch writes in each folder it starts to watch).
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; VX="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1; S=${2:-40}
[ -e "$D" ] && { echo "$D exists"; exit 1; }
mkdir -p "$D/.vx"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'node_modules\nout.txt\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore
for i in $(seq 40); do mkdir -p packages/p$i/src; echo '{"name":"p'$i'"}' > packages/p$i/package.json; echo $i > packages/p$i/src/a
echo "export default { tasks: { build: { cache: true, inputs: { files: ['**'] }, outputs: { files: ['out.txt'] }, exec: { command: 'cat src/a > out.txt' } } } }" > packages/p$i/vx.config.ts; done
bun "$VX" lock >/dev/null || exit; git add -A; git commit -qm a; bun "$VX" run build --all > first.log 2>&1; echo '*.log' >> .git/info/exclude; bun "$VX" run build --all > /dev/null 2>&1
( e=$((SECONDS+S)); while [ $SECONDS -lt $e ]; do bun "$VX" watch build --all $POLL > w.log 2>&1 & P=$!; for i in $(seq 40); do grep -q watching w.log && break; sleep .05; done; kill $P; wait $P; done ) 2>/dev/null &
n=0; b=0; e=$((SECONDS+S)); while [ $SECONDS -lt $e ]; do n=$((n+1)); bun "$VX" run build --all > r.log 2>&1; if grep -qE "miss|probe|changed|not saved" r.log; then b=$((b+1)); [ $b -lt 4 ] && grep -E "miss|probe|changed|not saved" r.log | cut -c1-260; fi; done; wait
echo "$n runs, $b not all hits"
