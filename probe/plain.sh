#!/usr/bin/env bash
# plain.sh <name> <url>: a workspace without Turborepo or Nx; its own `<pm> -r build` against vx init from scripts, first as written, then with the cache lines filled in.
# From versus.sh: the files a cold build leaves under the repository's own tool and under vx,
# from the plugin (keep) and from written configs (native). TASKS from the environment.
set -ufo pipefail
name=$1 url=$2 pm=$3 plug=$4; W=$RUNNER_TEMP/$name; OUT=$RUNNER_TEMP/out; export OUT; mkdir -p "$W" "$OUT"; cd "$W"
git init -q; git remote add origin "$url"; git fetch -q --depth 1 origin HEAD; git checkout -q FETCH_HEAD; git log -1 --format='commit %H %cs'
export HUSKY=0 CYPRESS_INSTALL_BINARY=0 PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_OPTIONS=--max-old-space-size=8192 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 NX_DAEMON=false NX_NO_CLOUD=true
if [ -f pnpm-lock.yaml ]; then pm=pnpm; elif [ -f bun.lock ]; then pm=bun; elif [ -f yarn.lock ]; then pm=yarn; elif [ -f package-lock.json ]; then pm=npm; fi; [ -f nx.json ] && plug=nx; [ -f turbo.json ] || [ -f turbo.jsonc ] && plug=turbo; echo "$pm $plug"
[ "${TRIAL:-}" = 1 ] && { git -C "$GITHUB_WORKSPACE" apply probe/migrate-trial.patch && echo "trial fix applied"; }
corepack enable; V=$GITHUB_WORKSPACE/packages; VX="bun $V/vx/src/bin.ts"
printf '/.vx/\n/.nx/\n.turbo/\n' >> .git/info/exclude
made() { git ls-files -o --exclude-standard > "$OUT/x"; git ls-files -o -i --exclude-standard >> "$OUT/x"; grep -vE '(^|/)(node_modules|\.vx|\.turbo|\.nx|\.yarn|\.pnpm-store)/|^\.pnp|/cache/|\.log$|vx\.config\.|install-state' "$OUT/x" | sort -u; }
hashes() { made | while IFS= read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && printf '%s %s\n' "$f" "$(sha1sum < "$f" | cut -c1-12)"; done; }
inst() { case $pm in yarn) yarn install --immutable || yarn install --no-immutable;; pnpm) pnpm install --frozen-lockfile;; npm) npm ci || npm install --no-audit --no-fund;; bun) bun install --frozen-lockfile || bun install;; esac; }
link() { mkdir -p node_modules/@vzn node_modules/.bin; for l in vx vx-migrate vx-lockfile vx-history vx-ci; do rm -rf "node_modules/@vzn/$l"; ln -s "$V/$l" "node_modules/@vzn/$l"; done; ln -sf "$V/vx-migrate/src/nx-exec.cjs" node_modules/.bin/nx-exec; ln -sf "$V/vx-migrate/src/nx-env.cjs" node_modules/.bin/nx-env; }
wipe() { made | grep -vxFf "$OUT/base" > "$OUT/w"; xargs -d '\n' rm -f < "$OUT/w"; git checkout -q -f .; }
sum() { grep -aE '^ +([0-9]+ (success|failed|skipped|up)|local [0-9]|time )' "$1" | tr -s ' \n' ' ' | cut -c1-150; }
inst > "$OUT/install.log" 2>&1; r=$?; echo "install $r"; [ $r != 0 ] && tail -12 "$OUT/install.log" | cut -c1-200; git status --short | head -5; git checkout -q -f .
made > "$OUT/base"; echo "$(wc -l < "$OUT/base") files before"
printf '\n' >> "$OUT/base"; sed -i '/^$/d' "$OUT/base"; echo __none__ >> "$OUT/base"
save() { [ -n "${KEEPDIR:-}" ] && { mkdir -p "$OUT/c"; tar cf "$OUT/c/$1.tar" "$KEEPDIR" 2>/dev/null; }; return 0; }
own() { case $pm in pnpm) timeout 1500 pnpm -r --if-present run build;; npm) timeout 1500 npm run build --workspaces --if-present;; yarn) if [ -d .yarn/releases ] || grep -q '"packageManager": *"yarn@[2-9]' package.json; then timeout 1500 yarn workspaces foreach -A -t run build; else timeout 1500 yarn workspaces run build; fi;; bun) timeout 1500 bun run --filter '*' build;; esac; }
for k in 1 2; do own > "$OUT/own$k.log" 2>&1; echo "own $k: exit $? | $(grep -aE '^ *(Tasks|Failed):|Successfully ran|failed$|- [^ ]+:[^ ]+$' "$OUT/own$k.log" | tail -12 | tr -s ' \n' ' ' | cut -c1-600)"; hashes > "$OUT/own$k"; save "own$k"; wipe; done
cmp() { K=$1 bun -e 'const r=f=>new Map(require("fs").readFileSync(process.env.OUT+"/"+f,"utf8").split("\n").filter(Boolean).map(l=>{const i=l.lastIndexOf(" ");return[l.slice(0,i),l.slice(i+1)]}));const [a,b,h]=["own1","own2",process.env.K].map(r);const g=(n,l)=>{const m={};for(const f of l){const k=f.split("/").slice(0,+(process.env.SEGS||3)).join("/");(m[k]??=[]).push(f)}console.log("   "+n+": "+l.length);for(const[k,v]of Object.entries(m).slice(0,25))console.log("      "+v.length+" "+k+"  e.g. "+v[0])};const both=[...a.keys()].filter(f=>b.has(f));const steady=both.filter(f=>a.get(f)===b.get(f));console.log("   files own "+a.size+"/"+b.size+", same twice "+steady.length+", "+process.env.K+" "+h.size);g("MISSING under vx",both.filter(f=>!h.has(f)));g("more under vx",[...h.keys()].filter(f=>!a.has(f)&&!b.has(f)));g("DIFFERENT",steady.filter(f=>h.has(f)&&h.get(f)!==a.get(f)))'; }
two() { m=$1; $VX lock > "$OUT/$m-lock.log" 2>&1 || { echo "$m: lock refused"; tail -15 "$OUT/$m-lock.log" | cut -c1-400; return; }
 rm -rf .vx/cache; export VX_CACHE_DIR=$RUNNER_TEMP/store-$m
 for k in cold hit; do timeout 1500 $VX run $TASKS --all > "$OUT/$m-$k.log" 2>&1; echo "$m $k: exit $? |$(sum "$OUT/$m-$k.log")"; [ "$(grep -c '' "$OUT/$m-$k.log")" -gt 0 ] && grep -aq "failed" "$OUT/$m-$k.log" && { echo "--- end of the log"; tail -45 "$OUT/$m-$k.log" | cut -c1-260; echo "---"; }; hashes > "$OUT/$m-$k"; save "$m-$k"
 [ $k = cold ] && grep -aE "\[vx\]|✗| failed " "$OUT/$m-$k.log" | cut -c1-330 | head -25; cmp "$m-$k"; wipe; done; }
bun "$V/vx-migrate/src/bin.ts" --from scripts < /dev/null > "$OUT/init.log" 2>&1; echo "init exit $?"; grep -vE "^(Progress|Packages|\+)" "$OUT/init.log" | cut -c1-260 | head -40
git status --short | grep -v vx.config | head -5; link; echo "$(find . -name 'vx.config.*' -not -path '*/node_modules/*' | wc -l) configs"
git add -A; git -c user.name=p -c user.email=p@example.com commit -qm vx --no-verify; made > "$OUT/base"; echo __none__ >> "$OUT/base"; two asis
bun "$GITHUB_WORKSPACE/probe/fill.ts"; git add -A; git -c user.name=p -c user.email=p@example.com commit -qm cache --no-verify; two cached
mkdir -p "$GITHUB_WORKSPACE/keep"; cp "$OUT"/*.log "$GITHUB_WORKSPACE/keep/" 2>/dev/null; true
