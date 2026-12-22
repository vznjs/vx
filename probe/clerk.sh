#!/usr/bin/env bash
# clerk's expo-passkeys: built, edited, built again, by vx and by Turborepo: are its type files there?
export NO_COLOR=1 HUSKY=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 TURBO_TELEMETRY_DISABLED=1; unset CI GITHUB_ACTIONS; V=$GITHUB_WORKSPACE/packages; corepack enable
cd "$(mktemp -d)"; git clone -q --depth 1 https://github.com/clerk/javascript c; cd c; pnpm install --frozen-lockfile > ../i.log 2>&1; echo "install $?"; P=packages/expo-passkeys
sed -n '/"scripts"/,/}/p' $P/package.json; cat $P/tsup.config.* $P/tsdown.config.* $P/tsconfig*.json 2>/dev/null
see() { echo "  d.ts files: $(find $P/dist -name '*.d.ts' | wc -l), js: $(find $P/dist -name '*.js' | wc -l), buildinfo beside: $(ls $P/*.tsbuildinfo 2>/dev/null | tr '\n' ' ')"; }
F=$(ls $P/src/*.ts | head -1)
echo "== turbo"; for n in 1 2; do pnpm turbo build --filter @clerk/expo-passkeys > ../t.log 2>&1; echo " build $n: exit $? $(grep Cached: ../t.log)"; see; echo "// edit $n" >> $F; done; git checkout -q .; git clean -xfdq packages/*/dist $P/*.tsbuildinfo .turbo
for m in keep native; do echo "== vx $m"; bun $V/vx-migrate/src/bin.ts --from turbo --$m --no-install --force 2>&1 | grep -i "buildinfo\|expo-passkeys" | cut -c1-300; mkdir -p node_modules/@vzn; for l in $V/*; do ln -sfn $l node_modules/@vzn/$(basename $l); done; bun $V/vx/src/bin.ts lock 2>&1 | grep -i "buildinfo\|✗" | cut -c1-400
 for n in 1 2 3; do bun $V/vx/src/bin.ts run build --filter @clerk/expo-passkeys > ../v.log 2>&1; echo " build $n: exit $? $(grep -aE '^ +(local|[0-9]+ succ)' ../v.log | tr -s ' ' | tr '\n' ' ')"; see; [ $n = 1 ] && echo "// edit $n" >> $F; done; git checkout -q $P; git clean -xfdq packages/*/dist $P/*.tsbuildinfo; done
