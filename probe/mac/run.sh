#!/usr/bin/env bash
export VXREPO=$GITHUB_WORKSPACE TMPDIR=/private/tmp; cd "$GITHUB_WORKSPACE/probe/mac"; sw_vers; mount | head -3; mkdir -p /private/tmp/dcw /private/tmp/cr
mkdir -p /private/tmp/b; printf '#!/bin/sh\nexec bun %s/packages/vx/src/bin.ts "$@"\n' "$GITHUB_WORKSPACE" > /private/tmp/b/vx; chmod +x /private/tmp/b/vx; export PATH=/private/tmp/b:$PATH
echo "### shapes"; python3 shapes.py 2>&1
unset CI GITHUB_ACTIONS
for s in 1 2 3 4; do for c in "polwalk.py $s 60" "projwalk.py $s 20" "wtwalk.py $s 12" "editwalk.py $s" "walk107.py $s 15" "walk112.py $s 25" "genwalk.py $s 40"; do echo "### $c"; perl -e 'alarm 240; exec @ARGV' python3 $c 2>&1 | tail -6 | cut -c1-1500; done; done
