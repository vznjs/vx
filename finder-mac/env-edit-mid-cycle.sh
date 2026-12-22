#!/bin/bash
# env-edit-mid-cycle.sh DIR [.env.local|src/env.txt] [cached|uncached]: `vx watch build test`: a quick build that copies FILE to out.txt, beside a 5 s test of the same project.
# FIRST=1: FILE is edited during the first run instead (1.5 s after the build).
# A source edit starts a cycle; FILE is edited 2 s into it, when the build is done and the test still runs. After the cycle out.txt must hold the edit.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; VX="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1; F=${2:-.env.local}; C=${3:-cached}
[ -e "$D" ] && { echo "$D exists"; exit 1; }
mkdir -p "$D/.vx" "$D/packages/app/src"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'node_modules\nout.txt\n.env.local\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore; echo '{"name":"app"}' > packages/app/package.json; echo 1 > packages/app/src/index.txt; echo KEY=1 > packages/app/$F
[ $C = cached ] && M="cache: true, inputs: { files: ['src/**', '$F'] }, outputs: { files: ['out.txt'] }," || M=""
echo "export default { tasks: { build: { $M exec: { command: 'cat $F > out.txt' } }, test: { cache: true, inputs: { files: ['src/index.txt'] }, outputs: { files: [] }, exec: { command: 'sleep 5' } } } }" > packages/app/vx.config.ts
bun "$VX" lock >/dev/null || exit; git add -A; git commit -qm a
bun "$VX" watch build test --all > w.log 2>&1 & P=$!
if [ -n "$FIRST" ]; then until [ -s packages/app/out.txt ]; do sleep .1; done; sleep 1.5; else sleep 7; echo 2 > packages/app/src/index.txt; sleep 2; fi; echo KEY=2 > packages/app/$F; sleep 12
echo "$F $C${FIRST:+ first run}: the file says $(cat packages/app/$F), the build $(cat packages/app/out.txt) $(cmp -s packages/app/$F packages/app/out.txt && echo right || echo WRONG)"; kill $P; wait $P 2>/dev/null
