#!/bin/bash
# lost-second-save.sh DIR [new|tracked] [separate]: a dev server that takes 6 s to start and an uncached task `gen` (no inputs) that copies src/feature.txt to out.txt, both under `vx watch`.
# The file is saved as v1 and, 2 s later, as v2, while the server starts; then nothing for 12 s. out.txt must say v2. `separate`: an already running quick server beside `gen`, the slow one in another project.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; VX="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1; K=${2:-new}
[ -e "$D" ] && { echo "$D exists"; exit 1; }
mkdir -p "$D/.vx" "$D/packages/app/src" "$D/packages/api"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'node_modules\nstarts\nout.txt\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore; echo '{"name":"app"}' > packages/app/package.json; echo '{"name":"api"}' > packages/api/package.json; echo one > packages/app/src/index.txt
slow="dev: { exec: { command: 'echo start >> starts; sleep 6; echo ready; exec sleep 1000', persistent: { readyWhen: 'ready' } } }"
gen="gen: { exec: { command: 'cat src/feature.txt > out.txt 2>/dev/null || true' } }"
if [ "$3" = separate ]; then echo "export default { tasks: { dev: { exec: { command: 'echo ready; exec sleep 1000', persistent: { readyWhen: 'ready' } } }, $gen } }" > packages/app/vx.config.ts; echo "export default { tasks: { $slow } }" > packages/api/vx.config.ts
else echo "export default { tasks: { $slow, $gen } }" > packages/app/vx.config.ts; echo "export default { tasks: {} }" > packages/api/vx.config.ts; fi
[ $K = tracked ] && echo v0 > packages/app/src/feature.txt
bun "$VX" lock || exit; git add -A; git commit -qm a
bun "$VX" watch dev gen --all > w.log 2>&1 & P=$!
sleep 3; for t in v1 v2; do echo $t > packages/app/src/feature.txt; sleep 2; done; sleep 12
echo "$K ${3:-}: saved v2, out.txt says $(cat packages/app/out.txt), server starts $(cat packages/*/starts | wc -l)"; kill $P; wait $P 2>/dev/null
