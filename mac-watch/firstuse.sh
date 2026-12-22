#!/bin/bash
# firstuse.sh [npm|pnpm|yarn|bun ...]: the released vx on a machine that never had it: init, lock, run twice, edit, watch, why, last, info, upgrade, in one small workspace per manager.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; unset CI GITHUB_ACTIONS BUN_OPTIONS NODE_ENV
B=$(cd "$(mktemp -d)" && pwd -P); export HOME=$B/home COREPACK_ENABLE_DOWNLOAD_PROMPT=0; mkdir -p $HOME
for m in ${@:-npm pnpm yarn bun}; do
 command -v $m >/dev/null || { echo "## $m missing"; continue; }
 W=$B/$m; mkdir -p $W/packages/a/src $W/packages/b/src; cd $W || exit
 git init -q -b main; git config user.email a@b.c; git config user.name t; echo node_modules > .gitignore; echo dist >> .gitignore
 echo '{"name":"r","private":true,"version":"1.0.0","workspaces":["packages/*"],"scripts":{"build":"echo root"}}' > package.json
 [ $m = pnpm ] && echo 'packages: ["packages/*"]' > pnpm-workspace.yaml
 for p in a b; do echo "{\"name\":\"$p\",\"version\":\"1.0.0\",\"scripts\":{\"build\":\"mkdir -p dist && cp src/x dist/x\",\"test\":\"grep -q . src/x\"}}" > packages/$p/package.json; echo $p > packages/$p/src/x; done
 echo "## $m $($m --version)"; $m install >/dev/null 2>$B/err || tail -3 $B/err; git add -A; git commit -qm 0
 case $m in npm) X="npx --yes @vzn/vx";R="npx vx";; pnpm) X="pnpm dlx @vzn/vx"; R="pnpm exec vx";; yarn) X="npx --yes @vzn/vx"; R="yarn -s vx";; bun) X="bunx @vzn/vx"; R="bunx vx";; esac
 t() { local s=$(date +%s); echo "\$ $*"; "$@" 2>&1 </dev/null | tail -n ${L:-14}; echo "  [exit ${PIPESTATUS[0]}, $(( $(date +%s)-s )) s]"; }
 t $X init; t ${X/@vzn\/vx/@vzn\/vx-migrate}; git status --short | head; L=25 t $R lock; t $R run build --all; t $R run build --all; echo 2 >> packages/a/src/x; t $R run build --all; cat packages/a/dist/x 2>&1 | tr '\n' ' '; echo
 L=6 t $R why a#build; L=6 t $R last; L=40 t $R info; L=4 t $R upgrade
 $R watch build --all > w.log 2>&1 & P=$!; for i in $(seq 60); do grep -q watching w.log && break; sleep .25; done; echo 3 >> packages/b/src/x; for i in $(seq 40); do grep -qs 3 packages/b/dist/x && break; sleep .1; done; echo "watch: $(tr '\n' ' ' < packages/b/dist/x) after $i tenths"; kill $P; wait $P 2>/dev/null; tail -4 w.log
done
