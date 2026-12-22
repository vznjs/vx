#!/bin/bash
# case-run.sh DIR: plain `vx run`, no watch: src/Button.txt renamed to src/button.txt (only the case differs, on a disk that ignores case). Does a second run build again? What does git say?
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; V="${VXREPO:-/home/user/vx}/packages/vx/src/bin.ts"; D=$1; mkdir -p "$D/.vx" "$D/packages/app/src"; cd "$D"; git init -qb main; git config user.email a@b.c; git config user.name a
echo 'export default {}' > .vx/workspace.ts; printf 'out\n.vx/*\n!.vx/workspace.ts\n!.vx/*.lock\n' > .gitignore; echo '{"name":"app"}' > packages/app/package.json; echo B > packages/app/src/Button.txt
echo "export default { tasks: { build: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['out'] }, exec: { command: 'ls src > out' } } } }" > packages/app/vx.config.ts
bun "$V" lock >/dev/null; git add -A; git commit -qm a; bun "$V" run build --all | grep -a app; mv packages/app/src/Button.txt packages/app/src/button.txt
echo "ignorecase $(git config core.ignorecase); git status: '$(git status --short)'; ls-files: $(git ls-files -co packages/app/src)"; bun "$V" run build --all | grep -a app; echo "disk $(ls packages/app/src), out $(cat packages/app/out)"
