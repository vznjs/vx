#!/usr/bin/env bash
# watchhist.sh <name> <url> <pm> <plug>: vx watch left running while real commits are checked out one after another (sources
# only, manifests stay). After each, once watch is quiet: a plain run must find everything cached and change no output.
set -ufo pipefail
name=$1 url=$2 pm=$3 plug=$4; : "${RUNNER_TEMP:=/tmp/dc/wh}"; W=$RUNNER_TEMP/$name; OUT=$RUNNER_TEMP/out-$name; export OUT; mkdir -p "$W" "$OUT"; cd "$W" || exit 1
SRC=${GITHUB_WORKSPACE:-/home/user/vx}; VX="bun $SRC/packages/vx/src/bin.ts"
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 NX_DAEMON=false NX_NO_CLOUD=true
[ -d .git ] || { git init -q; git remote add origin "$url"; git fetch -q --depth $((N+30)) origin HEAD; }; [ -n "${GITHUB_WORKSPACE:-}" ] && corepack enable
C=$(git rev-parse FETCH_HEAD); git rev-list --first-parent -n "$N" "$C" | tac > "$OUT/commits"; base=$(head -1 "$OUT/commits"); git checkout -q -f "$base"
printf '/.vx/\n' >> .git/info/exclude; mkdir -p .vx; printf "import { %s } from '@vzn/vx-lockfile'\nimport { %s } from '@vzn/vx-migrate'\nexport default { plugins: [%s(), %s()] }\n" "$pm" "$plug" "$plug" "$pm" > .vx/workspace.ts
case $pm in yarn) yarn install --immutable;; pnpm) pnpm install --frozen-lockfile;; npm) npm ci || npm install --no-audit --no-fund;; bun) bun install --frozen-lockfile;; esac > "$OUT/install.log" 2>&1; echo "install $?"; git checkout -q -f .
mkdir -p node_modules/@vzn node_modules/.bin; for l in vx vx-migrate vx-lockfile; do rm -rf "node_modules/@vzn/$l"; ln -s "$SRC/packages/$l" "node_modules/@vzn/$l"; done; for l in nx-exec nx-env; do ln -sf "$SRC/packages/vx-migrate/src/$l.cjs" "node_modules/.bin/$l"; done
args=(); for f in ${FILTERS:-}; do args+=(--filter "$f"); done; [ ${#args[@]} = 0 ] && args=(--all)
$VX lock > "$OUT/lock.log" 2>&1 || { echo "lock refused"; tail -8 "$OUT/lock.log"; exit 0; }
plain() { sed -E 's/\x1b\[[0-9;?]*[a-zA-Z]//g'; }
sum() { plain < "$1" | grep -aE '^ +(tasks|cache|time) ' | tail -3 | tr -s ' \n' ' ' | cut -c1-200; }
hashes() { git ls-files -o -i --exclude-standard | grep -vE '(^|/)(node_modules|\.vx|\.turbo|\.nx|\.yarn|\.pnpm-store)/|/cache/|\.log$' | sort | while IFS= read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && printf '%s %s\n' "$f" "$(sha1sum < "$f" | cut -c1-12)"; done; }
$VX run $TASKS "${args[@]}" > "$OUT/r0.log" 2>&1; echo "first run: exit $? |$(sum "$OUT/r0.log")"
$VX watch $TASKS "${args[@]}" > "$OUT/w.log" 2>&1 & WP=$!
cpu() { ps -eo pid=,ppid=,times= | awk -v r="$WP" '{p[$1]=$2;t[$1]=$3} END{for(x in p){y=x;while(y>1&&y!=r)y=p[y];if(y==r)n+=t[x]}print n+0}'; }
quiet() { # a silent log and an idle process tree for 10 seconds
 local n=0 t=0 last= s; while [ $n -lt 10 ] && [ $t -lt "${MAX:-900}" ]; do sleep 1; t=$((t+1)); s="$(wc -c < "$OUT/w.log") $(cpu)"; if [ "$s" = "$last" ]; then n=$((n+1)); else n=0; fi; last=$s; done; echo "$t"; }
quiet > /dev/null; i=0
while read -r c <&3; do i=$((i+1)); kill -0 "$WP" 2>/dev/null || { echo "watch ended"; tail -20 "$OUT/w.log" | plain; break; }
 at=$(wc -c < "$OUT/w.log")
 git restore --source="$c" --staged --worktree -- . ':(exclude,glob)**/package.json' ':(exclude,glob)**/*lock*' ':(exclude,glob)**/turbo.json*' ':(exclude,glob)**/project.json' ':(exclude)nx.json' ':(exclude)pnpm-workspace.yaml' ':(exclude,glob)**/.npmrc' ':(exclude,glob)**/.gitignore'
 n=$(git diff --cached --name-only HEAD | wc -l); s=$(quiet); tail -c +$((at+1)) "$OUT/w.log" | plain > "$OUT/w$i.log"; hashes > "$OUT/a"
 $VX run $TASKS "${args[@]}" > "$OUT/r$i.log" 2>&1; r=$?; hashes > "$OUT/b"
 printf '%s %s %ss after | watch:%s | run exit %s:%s | files changed by the run: %s\n' "$i" "${c:0:9}" "$s" "$(grep -aoE '^ +(success|failed|skipped|aborted|up) ' "$OUT/w$i.log" | sort | uniq -c | tr -s ' \n' ' ')" "$r" "$(sum "$OUT/r$i.log")" "$(diff "$OUT/a" "$OUT/b" | grep -c '^[<>]')"
 diff "$OUT/a" "$OUT/b" | head -5; done 3< "$OUT/commits"
kill -TERM "$WP"; for _ in $(seq 20); do kill -0 "$WP" 2>/dev/null || break; sleep 1; done; kill -0 "$WP" 2>/dev/null && echo "watch still alive after TERM" && kill -9 "$WP"; mkdir -p "$SRC/keep"; cp "$OUT"/*.log "$SRC/keep/" 2>/dev/null; true

echo "== lock notes"; plain < "$OUT/lock.log" | cut -c1-900 | head -40; for r in 0 1 2; do echo "== run $r: not from the cache"; plain < "$OUT/r$r.log" | grep -aE "^ +(success|failed|skipped) " | grep -vaE "up to date|local ✓" | cut -c1-170 | head -60; done
