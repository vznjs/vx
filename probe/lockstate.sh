#!/usr/bin/env bash
# lockstate.sh <name> <url>: a lock committed on one machine (installed, built) must pass vx lock --check in a fresh clone.
set -uo pipefail
name=$1 url=$2; W=${RUNNER_TEMP:=/tmp/dc/ls}/$name; OUT=$RUNNER_TEMP/out-$name; mkdir -p "$W" "$OUT"; cd "$W" || exit 1
SRC=${GITHUB_WORKSPACE:-/home/user/vx}; V=$SRC/packages; VX="bun $V/vx/src/bin.ts"
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 NX_DAEMON=false NX_NO_CLOUD=true
G="git -c user.name=t -c user.email=t@t -c commit.gpgsign=false"
[ -d .git ] || { git init -q; git remote add origin "$url"; git fetch -q --depth 1 origin HEAD; git checkout -q FETCH_HEAD; }; git log -1 --format='commit %H %cs'; [ -n "${GITHUB_WORKSPACE:-}" ] && corepack enable
pm=npm; if [ -f pnpm-lock.yaml ]; then pm=pnpm; elif [ -f bun.lock ]; then pm=bun; elif [ -f yarn.lock ]; then pm=yarn; fi; plug=; [ -f nx.json ] && plug=nx; { [ -f turbo.json ] || [ -f turbo.jsonc ]; } && plug=turbo; echo "$pm ${plug:-scripts}"
inst() { case $pm in yarn) yarn install --immutable || yarn install --no-immutable;; pnpm) pnpm install --frozen-lockfile;; npm) npm ci || npm install --no-audit --no-fund;; bun) bun install --frozen-lockfile || bun install;; esac; }
link() { mkdir -p node_modules/@vzn node_modules/.bin; for l in vx vx-migrate vx-lockfile vx-history vx-ci; do rm -rf "node_modules/@vzn/$l"; ln -s "$V/$l" "node_modules/@vzn/$l"; done; ln -sf "$V/vx-migrate/src/nx-exec.cjs" node_modules/.bin/nx-exec; ln -sf "$V/vx-migrate/src/nx-env.cjs" node_modules/.bin/nx-env; }
inst > "$OUT/install.log" 2>&1; echo "install $?"; git checkout -q -f .
check() { $VX lock --check > "$OUT/c.log" 2>&1; r=$?; echo "$1: --check exit $r"; [ $r = 0 ] && return; sed -E 's/\x1b\[[0-9;]*m//g' "$OUT/c.log" | tail -12 | cut -c1-300; cp .vx/*.lock "$OUT/"; $VX lock > /dev/null 2>&1; for l in projects dependencies; do diff "$OUT/$l.lock" ".vx/$l.lock" | cut -c1-400 | head -8; done; cp "$OUT"/{projects,dependencies}.lock .vx/; }
explain() {
 cat .vx/workspace.ts; echo "--- config"; cut -c1-400 packages/utils/vx.config.mts; git status --short | head -30; git clean -ndx | grep -v node_modules/ | head -20
 G2="$OUT/g"; mkdir -p "$G2"; $VX lock --check > "$OUT/e.log" 2>&1; echo "again: $?"
 echo "--- old line"; grep -A1 '#[a-z0-9]*$' .vx/projects.lock | grep -a 'update-native-event' | grep -o '"build":{.*' | cut -c1-900
 cp -r .vx "$G2/vx"; $VX lock > "$OUT/e2.log" 2>&1; echo "relock $?"; git diff --stat | tail -5; git diff packages/utils/vx.lock.json | head -60; git checkout -q -f .
 for d in node_modules/.cache .nx node_modules/.nx node_modules/.vite packages/utils/node_modules/.cache packages/utils/node_modules/.vite; do [ -e "$d" ] && ls -la "$d" | head -5; done
 find node_modules packages/utils/node_modules -maxdepth 3 -newer "$OUT/init.log" -not -path '*/.pnpm/*' | head -30; }
one() { # $1: name
 link; $VX lock > "$OUT/lock-$1.log" 2>&1 || { echo "$1: lock refused"; tail -5 "$OUT/lock-$1.log" | cut -c1-300; return; }
 $G add -A; $G add -f .vx/*.lock .vx/workspace.ts; $G commit -q --no-verify -m "$1"; echo "$1: $(wc -c < .vx/projects.lock) bytes, $(git status --short | wc -l) files left"
 timeout "${BT:-900}" $VX run build --all > "$OUT/build-$1.log" 2>&1; echo "$1: build exit $?"; git checkout -q -f .; check "$1 after a build"; [ -n "${EXPLAIN:-}" ] && [ "$1" = native ] && explain
 F=$RUNNER_TEMP/fresh-$name-$1; rm -rf "${F:?}"; git -c advice.detachedHead=false clone -q "file://$W" "$F"; (cd "$F" || exit; [ "$plug" = nx ] || { link; check "$1 fresh clone, no install"; rm -rf node_modules; }; inst > "$OUT/i2.log" 2>&1; echo "  install $?"; git checkout -q -f .; link; check "$1 fresh clone, installed")
 rm -rf "${F:?}"
}
B=$(git rev-parse HEAD); printf 'node_modules\n' >> .git/info/exclude
if [ -n "$plug" ]; then mkdir -p .vx; printf "import { %s } from '@vzn/vx-lockfile'\nimport { %s } from '@vzn/vx-migrate'\nexport default { plugins: [%s(), %s()] }\n" "$pm" "$plug" "$plug" "$pm" > .vx/workspace.ts; one keep; fi
git reset -q --hard "$B"; git clean -fdxq -e node_modules -e .yarn; inst >> "$OUT/install.log" 2>&1; git checkout -q -f .; link
bun "$V/vx-migrate/src/bin.ts" --native > "$OUT/init.log" 2>&1; echo "init exit $?"; [ -n "${EXPLAIN:-}" ] && { sed -E 's/\x1b\[[0-9;]*m//g' "$OUT/init.log" | cut -c1-500 | tail -60; }; one native
true
