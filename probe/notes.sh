#!/usr/bin/env bash
# What vx lock says about caching in each mode, and the turbo.json behind it.
export VXREPO=$GITHUB_WORKSPACE NO_COLOR=1; cd "$(mktemp -d)"
for u in https://github.com/solidjs/solid https://github.com/tamagui/tamagui https://github.com/medusajs/medusa https://github.com/elizaOS/eliza; do n=$(basename $u); echo "===== $n"; git clone -q --depth 1 $u $n; cd $n
 grep -v '^ *//' turbo.json | head -90; find . -name turbo.json -not -path './turbo.json' -not -path '*/node_modules/*' | head -5
 [ $n = eliza ] && cat vibestack/turbo.json packages/vibestack/turbo.json 2>/dev/null | head -80
 for m in keep native; do echo "--- $m"; bun $VXREPO/packages/vx-migrate/src/bin.ts --from turbo --$m --no-install --force > ../init.log 2>&1; grep -iE "uncached|not cached|cache" ../init.log | cut -c1-700
  mkdir -p node_modules/@vzn; for l in $VXREPO/packages/*; do ln -sfn $l node_modules/@vzn/$(basename $l); done
  [ $n = eliza ] && { sed -i "s/'!.git', //g" $(git ls-files -o --exclude-standard '*vx.config*') 2>/dev/null; sed -i 's/"!\.git",\?//' turbo.json; }
  bun $VXREPO/packages/vx/src/bin.ts lock > ../lock.log 2>&1; echo "lock $?"; grep -iE "uncached|clean|✗" ../lock.log | cut -c1-900 | head -12; done; cd ..; done
