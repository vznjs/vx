#!/bin/bash
# moved-in.sh DIR [--poll]: under `vx watch build`, a folder arrives in src/ in one go (mv, cp -r, git stash pop, git checkout), then one file deep in it is deleted, edited, renamed or put back.
# After each step the output (a listing with contents of src/) must equal src/. Prints WRONG lines.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; VX="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1
[ -e "$D" ] && { echo "$D exists"; exit 1; }
mkdir -p "$D/.vx" "$D/packages/app/src"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'node_modules\nout\nw.log\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore; echo '{"name":"app"}' > packages/app/package.json; echo one > packages/app/src/index.txt
L='find src -type f | LC_ALL=C sort | xargs grep -H ""'
echo "export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out'] }, exec: { command: '$L > out' } } } }" > packages/app/vx.config.ts
bun "$VX" lock >/dev/null || exit; git add -A; git commit -qm a
mkdir -p "$D.new"; bun "$VX" watch build --all $2 > w.log 2>&1 & P=$!
sleep 3; cd packages/app; bad=0
mk() { rm -rf "$D.new/n"; mkdir -p "$D.new/n/deep/er"; echo x$1 > "$D.new/n/deep/x"; echo y$1 > "$D.new/n/deep/er/y"; echo z > "$D.new/n/z"; }
chk() { local e i; e=$(eval "$L"); for i in $(seq 30); do [ "$(cat out)" = "$e" ] && return; sleep .1; done; bad=1; echo "WRONG $2 after: $1"; diff <(echo "$e") out | head -3; echo again >> src/index.txt; sleep 1; }
n=0; for how in mv cp stash branch; do for op in "rm src/N/deep/x" "rm src/N/deep/er/y" "rm -r src/N/deep/er" "mv src/N/deep/x src/N/deep/w" "echo q > src/N/deep/er/y" "rm src/N/z"; do
  n=$((n+1)); mk $n; N=n$n
  case $how in mv) mv "$D.new/n" src/$N;; cp) cp -r "$D.new/n" src/$N;;
   stash) cp -r "$D.new/n" src/$N; git stash -qu; sleep .6; git stash pop -q;;
   branch) git switch -qc b$n; cp -r "$D.new/n" src/$N; git add -A src; git commit -qm b; git switch -q main; sleep .6; git merge -q b$n;; esac
  chk "$how in" "$op"; eval "${op//N/$N}"; chk "$how, $op" ; done; done
[ $bad = 0 ] && echo "all right ($n folders) $2"; kill $P; wait $P 2>/dev/null; rm -rf "$D.new"
