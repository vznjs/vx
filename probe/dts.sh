#!/usr/bin/env bash
# history.sh <name> <url> <commit> <pm> <plugin>: N real commits built in turn with one cache; every few commits what the
# cache gives back is compared with a build that uses none. TASKS, FILTERS, N, EVERY from the environment.
set -ufo pipefail
name=$1 url=$2 commit=$3 pm=$4 plug=$5; W=$RUNNER_TEMP/$name; OUT=$RUNNER_TEMP/out; export OUT; mkdir -p "$W" "$OUT"; cd "$W"
git init -q; git remote add origin "$url"; [ "$commit" = HEAD ] && commit=$(git ls-remote origin HEAD | cut -f1); git fetch -q --depth $((N+40)) origin "$commit"
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
corepack enable; VX="bun $GITHUB_WORKSPACE/packages/vx/src/bin.ts"
args=(); for f in $FILTERS; do args+=(--filter "$f"); done; [ ${#args[@]} = 0 ] && args=(--all)
printf '/.vx/\n' >> .git/info/exclude
made() { git ls-files -o -i --exclude-standard | grep -vE '(^|/)(node_modules|\.vx|\.turbo|\.nx|\.yarn|\.pnpm-store)/|^\.pnp|/cache/|\.log$' | sort; }
hashes() { made | while IFS= read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && printf '%s %s\n' "$f" "$(sha1sum < "$f" | cut -c1-12)"; done; }
wipe() { made > "$OUT/w"; xargs -d '\n' rm -f < "$OUT/w"; }
sum() { grep -aE '^ +([0-9]+ (success|failed|skipped|up)|local [0-9]|time )' "$1" | tr -s ' \n' ' ' | cut -c1-150; }
F=packages/payload/dist/index.bundled.d.ts; i=0; last=; h() { sha1sum < "$1" | cut -c1-10; }
git rev-list --first-parent -n 18 "$commit" | tac | head -6 > "$OUT/commits"
while read -r c <&3; do i=$((i+1)); git checkout -q -f "$c"
 mkdir -p .vx; printf "import { pnpm } from '@vzn/vx-lockfile'\nimport { turbo } from '@vzn/vx-migrate'\nexport default { plugins: [turbo(), pnpm()] }\n" > .vx/workspace.ts
 sig=$(git ls-files -s '*package.json' '*lock*' .npmrc pnpm-workspace.yaml | sha1sum); [ "$sig" != "$last" ] && pnpm install --frozen-lockfile > "$OUT/i.log" 2>&1; last=$sig
 mkdir -p node_modules/@vzn; for l in vx vx-migrate vx-lockfile; do rm -rf "node_modules/@vzn/$l"; ln -s "$GITHUB_WORKSPACE/packages/$l" "node_modules/@vzn/$l"; done
 $VX lock > /dev/null 2>&1; $VX run build "${args[@]}" > "$OUT/w.log" 2>&1; cp $F "$OUT/warm$i.d.ts"
 echo "$i $(git log -1 --format=%h) warm $(h $F) | $(grep -aE ' payload#build$' "$OUT/w.log" | tr -s ' ')"
 for k in 1 2; do $VX run build --filter payload --no-cache > "$OUT/n.log" 2>&1; echo "   no cache, on top $(h $F)"; done
 wipe; $VX run build --filter payload --no-cache > "$OUT/n.log" 2>&1; echo "   no cache, wiped, payload alone $(h $F)"; cp $F "$OUT/cold$i.d.ts"
 [ $i = 1 ] && { wipe; $VX run build "${args[@]}" --no-cache > "$OUT/n.log" 2>&1; echo "   no cache, wiped, all $(h $F)"; }
 diff "$OUT/warm$i.d.ts" "$OUT/cold$i.d.ts" | cut -c1-300 | head -20
 wipe; $VX run build "${args[@]}" > "$OUT/w.log" 2>&1; echo "   restored $(h $F)"
done 3< "$OUT/commits"; grep -n '"build' packages/payload/package.json; cat packages/payload/.swcrc | head -5
