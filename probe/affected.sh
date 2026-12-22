#!/usr/bin/env bash
# affected.sh <name> <url> <pm> <turbo|nx>: N real commits, no build. A commit changes some cache keys; --affected=HEAD~1
# must pick exactly those tasks. The locks are committed with each commit, as a real user would.
set -uo pipefail
name=$1 url=$2 pm=$3 plug=$4; W=${RUNNER_TEMP:=/tmp/dc/af}/$name; OUT=$RUNNER_TEMP/out-$name; rm -rf "${OUT:?}"; mkdir -p "$W" "$OUT"; cd "$W" || exit 1
SRC=${GITHUB_WORKSPACE:-/home/user/vx}; VX="bun $SRC/packages/vx/src/bin.ts"
G="git -c user.name=t -c user.email=t@t -c commit.gpgsign=false -c gc.auto=0"
git init -q; [ -z "$(git remote)" ] && git remote add origin "$url"; git fetch -q --depth $((N+30)) origin HEAD
git rev-list --first-parent -n "$N" FETCH_HEAD | tac > "$OUT/commits"; mkdir -p "$W/node_modules/@vzn"
printf 'node_modules\n' >> .git/info/exclude
for l in vx vx-migrate vx-lockfile; do ln -sfn "$SRC/packages/$l" "node_modules/@vzn/$l"; done
TASKS=$(git show FETCH_HEAD:turbo.json 2>/dev/null | grep -oE '^ *"(build|test|lint|typecheck|check-types|type-check|test:unit|check|test:types|tsc|types|ci:build|compile|publint)":' | sed -E 's/^ *"//; s/":$//' | sort -u | tr '\n' ' '); echo "tasks: ${TASKS:=build}"
i=0; ok=0; more=0; less=0; ref=0
while read -r c <&3; do i=$((i+1))
 git ls-files | grep -v '^\.vx/' > "$OUT/old"; git read-tree -q --reset -u "$c" 2> "$OUT/rt" || { echo "$i read-tree failed $(head -1 "$OUT/rt")"; continue; }
 mkdir -p .vx; [ -f "$OUT/projects.lock" ] && cp "$OUT"/*.lock .vx/
 if [ -f pnpm-lock.yaml ]; then pm=pnpm; elif [ -f bun.lock ]; then pm=bun; elif [ -f yarn.lock ]; then pm=yarn; elif [ -f package-lock.json ]; then pm=npm; fi
 printf "import { %s } from '@vzn/vx-lockfile'\nimport { %s } from '@vzn/vx-migrate'\nexport default { plugins: [%s(), %s()] }\n" "$pm" "$plug" "$plug" "$pm" > .vx/workspace.ts
 $VX lock > "$OUT/lock.log" 2>&1 || { ref=$((ref+1)); [ $ref -lt 3 ] && { echo "$i lock refused"; tail -6 "$OUT/lock.log" | cut -c1-300; }; continue; }
 [ -n "${EXPLAIN:-}" ] && [ $i = 1 ] && { cut -c1-700 "$OUT/lock.log"; }
 cp .vx/*.lock "$OUT/"; $G add -A -f .vx/workspace.ts .vx/*.lock 2>/dev/null; $G add -A; $G commit -q --no-verify --allow-empty -m "$i" || { echo "$i commit failed"; continue; }
 if ! $VX run $TASKS --all --dry --format json > "$OUT/new.json" 2> "$OUT/new.err"; then
  K=; for t in $TASKS; do $VX run "$t" --all --dry --format json > "$OUT/one.json" 2> "$OUT/new.err" && K="$K $t" || { echo "$i dry of $t failed"; tail -3 "$OUT/new.err" | cut -c1-300; }; done
  TASKS=$K; [ -z "$K" ] && exit 1; $VX run $TASKS --all --dry --format json > "$OUT/new.json" 2> "$OUT/new.err"; rm -f "$OUT/prev.json"
 fi
 [ $i = 1 ] && { $VX run $TASKS --all --dry --format json > "$OUT/twice.json" 2>/dev/null; OUT=$OUT bun -e 'const r=f=>JSON.parse(require("fs").readFileSync(process.env.OUT+"/"+f,"utf8")).tasks;const a=new Map(r("new.json").map(t=>[t.id,t]));const u=r("twice.json").filter(t=>a.get(t.id)?.hash!==t.hash);const s=new Set(u.map(t=>t.id));const roots=u.filter(t=>!t.deps.some(d=>s.has(d)));console.log("NEW KEY EACH RUN: "+u.length+" of "+a.size+", first in line: "+roots.map(t=>t.id+" ["+t.cacheStatus+"]").slice(0,12).join(", "))'; }
 if [ -f "$OUT/prev.json" ]; then
  $VX run $TASKS --affected=HEAD~1 --dry --format json > "$OUT/aff.json" 2> "$OUT/aff.err"; r=$?
  VXBIN="$VX" R=$r I=$i C=$c OUT=$OUT bun "$SRC/probe/affected.ts"
 fi
 mv "$OUT/new.json" "$OUT/prev.json"
done 3< "$OUT/commits"
