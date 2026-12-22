#!/bin/bash
# suite.sh <i> <n> | suite.sh pkgs: vx's own test files, those CI never runs on a Mac; a file that fails runs again alone.
unset CI GITHUB_ACTIONS; R=$PWD; F=/tmp/files
if [ "$1" = pkgs ]; then ls packages/vx-*/tests/*.test.ts | grep -v 'live\|docker\|vx-sandbox' > $F; else
 cd packages/vx; ls tests/*.test.ts | grep -v 'live' > /tmp/all; bun -e "const {testFiles}=await import('./scripts/test-shard.ts');for(const s of ['safe','unsafe'])for(const f of testFiles(s,true))console.log('tests/'+f)" | sort > /tmp/plat
 sort /tmp/all | comm -23 - /tmp/plat | awk "NR%$2==$1" > $F; fi
echo "files $(wc -l < $F)"; : > /tmp/bad
one() { local f=$1 d=.; case $f in packages/*) d=${f%%/tests/*}; f=tests/${f##*/tests/};; esac; (cd $d; perl -e 'alarm shift; exec @ARGV' 240 bun test --timeout 60000 ./$f > "$2" 2>&1); }
export -f one
xargs -P 3 -I{} bash -c 'o=/tmp/o.$$; one {} $o || { echo {} >> /tmp/bad; }; rm -f $o' < $F
echo "failed first: $(wc -l < /tmp/bad)"
sort /tmp/bad | while read f; do one $f /tmp/o1 && echo "FLAKY $f" || { echo "FAILS $f"; grep -A0 '^(fail)' /tmp/o1 | head -12; grep -B2 -A14 '^error:' /tmp/o1 | cut -c1-240 | head -70; echo ----; }; done
