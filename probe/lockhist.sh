#!/usr/bin/env bash
# lockhist.sh <name> <url>: N commits that touch the lockfile, no install. For each package: did vx's dependency digest change,
# did Turborepo's hashOfExternalDependencies change. TURBO: a turbo binary.
set -uo pipefail
name=$1 url=$2; W=${RUNNER_TEMP:=/tmp/dc/lh}/$name; export OUT=$RUNNER_TEMP/out-$name; rm -rf "${OUT:?}"; mkdir -p "$W" "$OUT"; cd "$W" || exit 1
SRC=${GITHUB_WORKSPACE:-/home/user/vx}; VX="bun $SRC/packages/vx/src/bin.ts"; export TURBO_TELEMETRY_DISABLED=1 GIT_CONFIG_NOSYSTEM=1
if [ -z "${TURBO:-}" ]; then mkdir -p "$RUNNER_TEMP/tb"; (cd "$RUNNER_TEMP/tb" && npm install --no-audit --no-fund turbo@2.11.17 >/dev/null 2>&1); TURBO=$RUNNER_TEMP/tb/node_modules/.bin/turbo; fi
[ -d .git ] || { git init -q; git remote add origin "$url"; }; git fetch -q --filter=blob:none --depth "${DEPTH:-3000}" origin HEAD
L=; for l in pnpm-lock.yaml bun.lock yarn.lock package-lock.json; do git cat-file -e "FETCH_HEAD:$l" 2>/dev/null && { L=$l; break; }; done; echo "lockfile $L"; [ -z "$L" ] && exit 0
case $L in pnpm*) pm=pnpm;; bun*) pm=bun;; yarn*) pm=yarn;; *) pm=npm;; esac
git log --first-parent --format=%H -n "$N" FETCH_HEAD -- "$L" | tac > "$OUT/commits"; echo "$(wc -l < "$OUT/commits") commits"
KEEP='(^|/)(package\.json|\.npmrc|\.yarnrc|\.yarnrc\.yml|bunfig\.toml)$|^(pnpm-lock\.yaml|bun\.lock|yarn\.lock|package-lock\.json|pnpm-workspace\.yaml)$|\.patch$'
while read -r c; do git ls-tree -r "$c" | KEEP="$KEEP" awk -F'\t' '$1 ~ / blob / && $2 ~ ENVIRON["KEEP"]' | grep -v node_modules > "$OUT/t-$c"; done < "$OUT/commits"
cat "$OUT"/t-* | cut -d' ' -f3 | cut -f1 | sort -u > "$OUT/oids"; echo "$(wc -l < "$OUT/oids") blobs"; git config remote.origin.promisor >/dev/null && git -c fetch.negotiationAlgorithm=noop fetch -q --no-tags --no-write-fetch-head --recurse-submodules=no --filter=blob:none --stdin origin < "$OUT/oids"
X=$RUNNER_TEMP/x-$name; GD=$W/.git
i=0; while read -r c <&3; do i=$((i+1)); rm -rf "${X:?}"; mkdir -p "$X"; cd "$X" || exit 1; git init -q
 cut -f2 "$OUT/t-$c" > "$OUT/paths"; GIT_INDEX_FILE=$OUT/idx git --git-dir="$GD" read-tree "$c"; GIT_INDEX_FILE=$OUT/idx git --git-dir="$GD" --work-tree="$X" checkout-index -f --stdin < "$OUT/paths" 2> "$OUT/ci.err" || head -2 "$OUT/ci.err"
 mkdir -p .vx node_modules/@vzn; for l in vx vx-lockfile; do ln -sfn "$SRC/packages/$l" "node_modules/@vzn/$l"; done
 printf "import { %s } from '@vzn/vx-lockfile'\nexport default { plugins: [%s()] }\n" "$pm" "$pm" > .vx/workspace.ts; rm -f .vx/*.lock
 $VX lock > "$OUT/lock.log" 2>&1 || { echo "$i ${c:0:9} vx lock refused: $(sed -E 's/\x1b\[[0-9;]*m//g' "$OUT/lock.log" | grep -v '^ *$' | sed -n '1,3p' | tr '\n' ' ' | cut -c1-300)"; rm -f "$OUT/vx.prev"; }
 echo '{"tasks":{"build":{}}}' > turbo.json; find . -name turbo.json -not -path './turbo.json' -not -path '*/node_modules/*' -delete
 "$TURBO" run build --dry=json > "$OUT/turbo.json" 2> "$OUT/turbo.err" || { echo "$i ${c:0:9} turbo: $(tail -3 "$OUT/turbo.err" | tr '\n' ' ' | cut -c1-200)"; echo > "$OUT/turbo.json"; }
 cp .vx/dependencies.lock "$OUT/vx.now" 2>/dev/null || : > "$OUT/vx.now"
 I=$i C=$c bun "$SRC/probe/lockhist.ts"; cp "$OUT/vx.now" "$OUT/vx.prev"; cp "$OUT/turbo.json" "$OUT/turbo.prev"
done 3< "$OUT/commits"
