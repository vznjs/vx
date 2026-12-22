#!/usr/bin/env bash
# first-hour.sh <name> <url> <commit> <pm> <filters>; tasks in $TASKS, vx init mode in $MODE (keep|native)
set -ufo pipefail
name=$1 url=$2 commit=$3 pm=$4; filters=${5:-}
W=$RUNNER_TEMP/$name; OUT=$RUNNER_TEMP/out; mkdir -p "$W" "$OUT"; cd "$W"
git init -q; git remote add origin "$url"; git fetch -q --depth 1 origin "$commit"; git checkout -q FETCH_HEAD
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 TURBO_TELEMETRY_DISABLED=1 NX_DAEMON=false
corepack enable
case $pm in yarn) inst="yarn install";; *) inst="pnpm install --frozen-lockfile";; esac
if [ "$name" = calcom ]; then cp .env.example .env; echo SKIP_DB_MIGRATIONS=1 >> .env; sed -i -e 's/^NEXTAUTH_SECRET=$/NEXTAUTH_SECRET=benchbenchbenchbenchbenchbench12/' -e 's/^CALENDSO_ENCRYPTION_KEY=$/CALENDSO_ENCRYPTION_KEY=benchbenchbenchbenchbenchbench12/' .env; ln -sf ../../.env apps/web/.env; fi
echo "### install"; $inst > "$OUT/install.log" 2>&1; echo "exit $?"; tail -5 "$OUT/install.log"
git add -A; git -c user.name=p -c user.email=p@example.com commit -qm start --no-verify
sed -i '/^minimumReleaseAge:/d' pnpm-workspace.yaml 2>/dev/null; [ -f .npmrc ] && sed -i '/minimum-release-age/d' .npmrc; [ -f .yarnrc.yml ] && sed -i '/npmMinimalAgeGate/d' .yarnrc.yml && printf 'npmMinimalAgeGate: 0\n' >> .yarnrc.yml
git -c user.name=p -c user.email=p@example.com commit -qam age --no-verify
extra=(); [ "$MODE" = keep ] && extra=(--keep)
echo "### vx init ${extra[*]:-}"; bunx @vzn/vx init "${extra[@]}" < /dev/null > "$OUT/init.log" 2>&1; echo "exit $?"
grep -vE '^(Progress|Packages|\+)' "$OUT/init.log" | cut -c1-400 | tail -70
echo "### tree"; git status --short | grep -v 'vx.config' | head -20; echo "configs $(git status --short -uall | grep -c vx.config)"
cat .vx/workspace.ts
cd "$W"; for l in vx vx-migrate vx-lockfile vx-history vx-ci; do t=$W/node_modules/@vzn/$l; echo "$l $(test -e "$t" && echo installed || echo MISSING)"; rm -rf "$t"; mkdir -p "$W/node_modules/@vzn"; ln -s "$GITHUB_WORKSPACE/packages/$l" "$t"; done
VX="bun $GITHUB_WORKSPACE/packages/vx/src/bin.ts"; [ "$VXSRC" = release ] && VX="bunx @vzn/vx"
args=(); for f in $filters; do args+=(--filter "$f"); done; [ ${#args[@]} = 0 ] && args=(--all)
list() { git ls-files -o -i --exclude-standard | grep -vE '(^|/)(node_modules|\.vx|\.turbo|\.nx|\.yarn)/' | sort; }
echo "### lock"; $VX lock 2>&1 | cut -c1-500 | tail -40
echo "### lock --check"; $VX lock --check 2>&1 | cut -c1-300 | tail -5
git add -A; git -c user.name=p -c user.email=p@example.com commit -qm vx --no-verify
list > "$OUT/before.txt"
for n in 1 2 3; do echo "### run $n"; timeout 2400 $VX run $TASKS "${args[@]}" > "$OUT/run$n.log" 2>&1; echo "exit $?"
 if [ $n = 1 ]; then grep -E '\[vx\]|✗|failed' "$OUT/run1.log" | cut -c1-600 | head -40; fi
 grep -aE '^ +([0-9]+ (success|failed|skipped|up)|local [0-9]|time )' "$OUT/run$n.log" | tail -4; [ $n != 1 ] && grep '\[vx\]' "$OUT/run$n.log" | cut -c1-400 | head; done
mkdir -p "$GITHUB_WORKSPACE/keep"; cp "$OUT"/*.log "$OUT"/h1 "$OUT"/h2 "$OUT"/*.txt .vx/projects.lock "$GITHUB_WORKSPACE/keep/" 2>/dev/null; echo "### tail of run 1"; tail -60 "$OUT/run1.log" | cut -c1-300
list > "$OUT/after.txt"; echo "### changed tracked files"; git status --short | head
echo "### outputs removed, then restored"; comm -13 "$OUT/before.txt" "$OUT/after.txt" > "$OUT/made.txt"; wc -l < "$OUT/made.txt"
(while read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && sha1sum "$f"; done < "$OUT/made.txt") > "$OUT/h1"; xargs -d '\n' rm -f < "$OUT/made.txt"
timeout 2400 $VX run $TASKS "${args[@]}" > "$OUT/run4.log" 2>&1; echo "exit $?"; grep -aE '^ +([0-9]+ (success|failed|skipped|up)|local [0-9]|time )' "$OUT/run4.log"
(while read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && sha1sum "$f"; done < "$OUT/made.txt") > "$OUT/h2"; diff "$OUT/h1" "$OUT/h2" | cut -c1-200 | awk '{print $1}' | sort | uniq -c; diff "$OUT/h1" "$OUT/h2" | awk '{print $1,$3}' | sed -E 's#(([^/]*/){3}).*#\1#' | sort | uniq -c | sort -rn | head -20
