#!/bin/bash
# folder-out.sh DIR [--poll]: under `vx watch build`, a folder that was there from the start leaves src/ in one go: to the Trash (mv out of the repository), into an ignored folder, into another package, replaced by a file. The output (a list of src/) must follow.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; VX="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1; [ -e "$D" ] && { echo "$D exists"; exit 1; }
mkdir -p "$D/.vx" "$D.trash"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'out\nw.log\ntmp/\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore; mkdir tmp
L='find src -type f | LC_ALL=C sort | xargs grep -H ""'
for p in app lib; do mkdir -p packages/$p/src; echo "{\"name\":\"$p\"}" > packages/$p/package.json; for f in a b c d e; do mkdir -p packages/$p/src/$f/deep; echo $f > packages/$p/src/$f/x; echo $f > packages/$p/src/$f/deep/y; done; echo i > packages/$p/src/index
echo "export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out'] }, exec: { command: '$L > out' } } } }" > packages/$p/vx.config.ts; done
bun "$VX" lock >/dev/null || exit; git add -A; git commit -qm a; mkdir packages/app/src/new; echo n > packages/app/src/new/untracked; mkdir packages/app/src/emptyish
bun "$VX" watch build --all $2 > w.log 2>&1 & P=$!; sleep 4; bad=0
chk() { for p in app lib; do for i in $(seq 30); do [ "$(cat packages/$p/out)" = "$(cd packages/$p; eval "$L")" ] && continue 2; sleep .1; done; bad=1; echo "WRONG $p after: $1"; done; [ $bad = 1 ] && { echo again >> packages/app/src/index; echo again >> packages/lib/src/index; sleep 1.5; }; sleep .3; }
s=packages/app/src
mv $s/a "$D.trash/a"; chk "tracked folder to the Trash"; mv "$D.trash/a" $s/a; chk "put back"; mv $s/a "$D.trash/a"; chk "to the Trash again"
mv $s/new "$D.trash/new"; chk "untracked folder (from before the start) to the Trash"
mv $s/b tmp/b; chk "into an ignored folder"; mv $s/c packages/lib/src/fromapp; chk "into another package"
mv $s/d/deep "$D.trash/deep"; chk "a folder in a folder"; mv $s/d "$D.trash/d"; echo f > $s/d; chk "replaced by a file"
mv $s "$D.trash/src"; mkdir $s; echo n > $s/index; chk "the whole src/ replaced"; mv "$D.trash/src" $s/old; chk "the old one moved into it"
[ $bad = 0 ] && echo "all right $2"; kill $P; wait $P 2>/dev/null; rm -rf "$D.trash"
