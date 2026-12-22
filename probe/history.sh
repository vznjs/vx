#!/usr/bin/env bash
# history.sh <name> <url> <commit> <pm> <plugin>: N real commits built in turn with one cache; every few commits what the
# cache gives back is compared with a build that uses none. TASKS, FILTERS, N, EVERY from the environment.
set -ufo pipefail
name=$1 url=$2 commit=$3 pm=$4 plug=$5; W=$RUNNER_TEMP/$name; OUT=$RUNNER_TEMP/out; export OUT; mkdir -p "$W" "$OUT"; cd "$W"
git init -q; git remote add origin "$url"; [ "$commit" = HEAD ] && commit=$(git ls-remote origin HEAD | head -1 | cut -f1); git fetch -q --depth $((N+40)) origin "$commit"
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
corepack enable; VX="bun $GITHUB_WORKSPACE/packages/vx/src/bin.ts"
args=(); for f in $FILTERS; do args+=(--filter "$f"); done; [ ${#args[@]} = 0 ] && args=(--all)
printf '/.vx/\n' >> .git/info/exclude
made() { git ls-files -o -i --exclude-standard | grep -vE '(^|/)(node_modules|\.vx|\.turbo|\.nx|\.yarn|\.pnpm-store)/|^\.pnp|/cache/|\.log$' | sort; }
hashes() { made | while IFS= read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && printf '%s %s\n' "$f" "$(sha1sum < "$f" | cut -c1-12)"; done; }
wipe() { made > "$OUT/w"; xargs -d '\n' rm -f < "$OUT/w"; }
sum() { grep -aE '^ +([0-9]+ (success|failed|skipped|up)|local [0-9]|time )' "$1" | tr -s ' \n' ' ' | cut -c1-150; }
git rev-list --first-parent -n "$N" "$commit" | tac > "$OUT/commits"; i=0; last=; good=
while read -r c <&3; do i=$((i+1))
 git checkout -q -f "$c" || { echo "$i checkout failed"; continue; }
 mkdir -p .vx; printf "import { %s } from '@vzn/vx-lockfile'\nimport { %s } from '@vzn/vx-migrate'\nexport default { plugins: [%s(), %s()] }\n" "$pm" "$plug" "$plug" "$pm" > .vx/workspace.ts
 sig=$(git ls-files -s '*package.json' '*lock*' .npmrc .yarnrc.yml pnpm-workspace.yaml | sha1sum)
 if [ "$sig" != "$last" ]; then case $pm in yarn) yarn install --immutable;; pnpm) pnpm install --frozen-lockfile;; npm) npm ci || npm install --no-audit --no-fund;; esac > "$OUT/install$i.log" 2>&1 || { echo "$i install failed"; tail -5 "$OUT/install$i.log"; }; last=$sig; fi
 mkdir -p node_modules/@vzn; for l in vx vx-migrate vx-lockfile; do rm -rf "node_modules/@vzn/$l"; ln -s "$GITHUB_WORKSPACE/packages/$l" "node_modules/@vzn/$l"; done
 mkdir -p node_modules/.bin; ln -sf "$GITHUB_WORKSPACE/packages/vx-migrate/src/nx-exec.cjs" node_modules/.bin/nx-exec; ln -sf "$GITHUB_WORKSPACE/packages/vx-migrate/src/nx-env.cjs" node_modules/.bin/nx-env
 $VX lock > "$OUT/lock$i.log" 2>&1 || { echo "$i lock refused"; tail -8 "$OUT/lock$i.log" | cut -c1-300; continue; }
 timeout 1500 $VX run $TASKS "${args[@]}" > "$OUT/warm$i.log" 2>&1; r=$?
 echo "$i $(git log -1 --format='%h %s' | cut -c1-70) | exit $r |$(sum "$OUT/warm$i.log")"
 [ $r != 0 ] && [ "${shown:-0}" -lt 3 ] && { shown=$((${shown:-0}+1)); grep -aE "\[vx\]|✗| failed " "$OUT/warm$i.log" | cut -c1-260 | head -10; }
 git status --short | head -5
 if [ $((i % EVERY)) = 0 ] || [ $i = "$N" ]; then
  hashes > "$OUT/walk"; wipe; $VX run $TASKS "${args[@]}" > "$OUT/hit$i.log" 2>&1; echo "   restored: exit $? |$(sum "$OUT/hit$i.log")"; hashes > "$OUT/hit"
  for k in 1 2; do wipe; $VX run $TASKS "${args[@]}" --no-cache > "$OUT/cold$i-$k.log" 2>&1; hashes > "$OUT/cold$k"; done; echo "   cold:|$(sum "$OUT/cold$i-2.log")"
  bun -e 'const r=f=>new Map(require("fs").readFileSync(process.env.OUT+"/"+f,"utf8").split("\n").filter(Boolean).map(l=>{const i=l.lastIndexOf(" ");return[l.slice(0,i),l.slice(i+1)]}));const [w,h,a,b]=["walk","hit","cold1","cold2"].map(r);const g=(n,l)=>{const m={};for(const f of l){const k=f.split("/").slice(0,4).join("/");(m[k]??=[]).push(f)}console.log("   "+n+": "+l.length);for(const[k,v]of Object.entries(m).slice(0,12))console.log("      "+v.length+" "+k+"  e.g. "+v[0])};const steady=[...a].filter(([f,x])=>b.get(f)===x);console.log("   files cold "+a.size+", same twice "+steady.length+", restored "+h.size);g("RESTORED DIFFERS",steady.filter(([f,x])=>h.has(f)&&h.get(f)!==x).map(x=>x[0]));g("RESTORED HAS MORE",[...h.keys()].filter(f=>!a.has(f)&&!b.has(f)));g("not restored",steady.filter(([f])=>!h.has(f)).map(x=>x[0]));g("walk differs from restored",[...h].filter(([f,x])=>w.get(f)!==x).map(x=>x[0]))'
 fi
done 3< "$OUT/commits"
mkdir -p "$GITHUB_WORKSPACE/keep"; cp "$OUT"/*.log "$OUT"/{walk,hit,cold1,cold2} "$GITHUB_WORKSPACE/keep/" 2>/dev/null; true
