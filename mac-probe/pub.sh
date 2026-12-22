#!/bin/bash
# pub.sh: the published packages as a user gets them: npm install, vx init/lock/run through npx, sandbox, hit, a refused read, vx info. Any OS.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null NO_COLOR=1; unset CI GITHUB_ACTIONS
W=$(mktemp -d /var/tmp/pubXXXX); cd $W; git init -q .; echo node_modules >.gitignore
echo '{"private":true,"workspaces":["p"]}' >package.json; mkdir -p p/src .vx; echo '{"name":"p","scripts":{"build":"mkdir -p dist && cat src/a > dist/a"}}' >p/package.json; echo 1 >p/src/a; echo s >p/hid
npm i -D @vzn/vx @vzn/vx-sandbox --no-audit --no-fund 2>&1 | tail -3; ls -d node_modules/@vzn/*; file node_modules/@vzn/vx-*/vx* node_modules/@vzn/vx-*/bin/* 2>/dev/null | head -4 | cut -c1-200
cat >.vx/workspace.ts <<'X'
import { sandbox } from '@vzn/vx-sandbox'
export default { plugins: [sandbox()] }
X
cat >p/vx.config.ts <<'X'
import { defineProject } from '@vzn/vx/config'
const box = { allow: { read: ['.'], write: ['dist/'] } }
export default defineProject({ tasks: {
  build: { exec: { command: 'mkdir -p dist && cat src/a > dist/a', sandbox: box }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } },
  bad: { exec: { command: 'cat hid', sandbox: { allow: { read: ['src/'] } } } },
  plain: { exec: { command: 'uname -sm; sysctl -n sysctl.proc_translated 2>/dev/null || true' } },
} })
X
t() { echo "--- $*"; s=$(date +%s); "$@" 2>&1 | \grep -v '^ *$' | tail -n ${L:-7} | cut -c1-200; echo "rc ${PIPESTATUS[0]}"; }
t npx vx lock; t npx vx run --all build; rm -rf p/dist; t npx vx run --all build; cat p/dist/a; echo 2 >p/src/a; t npx vx run --all build; cat p/dist/a; L=16 t npx vx run --all bad; L=12 t npx vx run --all plain; L=30 t npx vx info; time npx vx run --all build >/dev/null; time ./node_modules/.bin/vx run --all build >/dev/null
rm -rf "$W"
