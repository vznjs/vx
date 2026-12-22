#!/usr/bin/env bash
# A file renamed only by case (Button.js -> button.js) on one branch; a Mac switches branches with one cache.
export VXREPO=$GITHUB_WORKSPACE NO_COLOR=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 DO_NOT_TRACK=1 TURBO_TELEMETRY_DISABLED=1 NX_DAEMON=false; unset CI GITHUB_ACTIONS
B=$(mktemp -d /private/tmp/caseXXXX); export HOME=$B/home VX_CACHE_DIR=$B/store; mkdir -p "$HOME"; VX="bun $VXREPO/packages/vx/src/bin.ts"
g() { git -c user.name=t -c user.email=t@t "$@"; }
mk() { # <dir> <tool>
 mkdir -p "$1"/packages/{ui,app}/src "$1/.vx"; cd "$1"; printf 'dist\nnode_modules\n.turbo\n.nx\n/.vx/cache\n' > .gitignore
 echo '{"name":"r","private":true,"packageManager":"npm@10.9.0","workspaces":["packages/*"]}' > package.json
 for k in Button Card; do echo "export const $k = '$k'" > packages/ui/src/$k.js; done; mkdir packages/ui/src/Forms; echo 1 > packages/ui/src/Forms/a.js; echo 1 > packages/app/src/main.js
 echo '{"name":"ui","version":"1.0.0","scripts":{"build":"rm -rf dist && mkdir -p dist && cp -R src/. dist/"}}' > packages/ui/package.json
 echo '{"name":"app","version":"1.0.0","dependencies":{"ui":"*"},"scripts":{"build":"rm -rf dist && mkdir -p dist && cp -R ../ui/dist dist/ui && cp src/main.js dist/"}}' > packages/app/package.json
 case $2 in
 vx) echo 'export default {}' > .vx/workspace.ts
  echo 'export default { tasks: { build: { exec: { command: "mkdir -p dist && cp -R src/. dist/" }, inputs: { files: ["src/**"] }, outputs: { files: ["dist/**"] }, cache: true } } }' > packages/ui/vx.config.mjs
  echo 'export default { tasks: { build: { exec: { command: "mkdir -p dist && cp -R ../ui/dist dist/ui && cp src/main.js dist/" }, dependsOn: ["packages/ui#build"], inputs: { files: ["src/**"] }, outputs: { files: ["dist/**"] }, cache: true } } }' > packages/app/vx.config.mjs
  RUN="$VX run build --all"; $VX lock > /dev/null || $VX lock;;
 turbo) echo '{"tasks":{"build":{"dependsOn":["^build"],"outputs":["dist/**"]}}}' > turbo.json; npm i -D turbo@2.11.17 --silent > /dev/null 2>&1; RUN="npx turbo run build";;
 nx) echo '{"targetDefaults":{"build":{"dependsOn":["^build"],"outputs":["{projectRoot}/dist"],"cache":true}}}' > nx.json; npm i -D nx@24.1.1 --silent > /dev/null 2>&1; RUN="npx nx run-many -t build";;
 esac
 git init -q -b main; g add -A; g commit -qm main; g checkout -qb feature; git mv packages/ui/src/Button.js packages/ui/src/button.js; g mv packages/ui/src/Forms packages/ui/src/tmp; g mv packages/ui/src/tmp packages/ui/src/forms; g commit -qam lower; g checkout -q main
}
show() { (cd packages && find ui/dist app/dist -name '*.js' | LC_ALL=C sort | tr '\n' ' '); echo; }
for t in vx turbo nx; do echo "=== $t"; (mk "$B/$t" $t
 r() { $RUN > "$B/log" 2>&1 || { echo FAILED; tail -15 "$B/log"; }; grep -E "^  cache|local [0-9]|Cached:|existing outputs|Nx read" "$B/log" | tr -s ' '; }
 echo "main built:     $(r) "; show; git checkout -q feature; echo "feature built:  $(r)"; show; git checkout -q main; ls packages/ui/src; echo "main restored:  $(r)"; show
 echo "again:          $(r)"; echo "again:          $(r)"
 echo 2 > packages/app/src/main.js; echo "app edited:     $(r)"; show
 rm -rf packages/*/dist; echo "clean restore of that state (what a teammate gets): $(r)"; show); done
echo "=== why the bundle is not saved"; cd "$VXREPO/probe/mac"; unset VX_CACHE_DIR; SHOW=1 python3 shapes.py bundle case
