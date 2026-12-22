#!/bin/bash
# mac-bg.sh [vx checkout] : a refused read by a background program, in the ways scripts start one: named by vx or not, and what the Mac's own log says.
[ -n "$1" ] && export VXSRC=$1; cd "$(dirname "$0")"; . ./mk.sh >/dev/null; mkdir a/hid; G="read: ['src/']"; N=0
t(){ ok=0; for i in 1 2 3 4; do N=$((N+1)); echo h > a/hid/h$N; c=${1//HH/hid/h$N}; run "$c" "$G" > o 2>&1; grep -v '^a \$' o | grep -v '^####' | grep -q "h$N" && ok=$((ok+1)); done; l=; [ "$(uname)" = Darwin ] && { sleep 1; l="log: $(log show --last 20s --style compact --predicate 'eventMessage CONTAINS "deny"' 2>/dev/null | grep -E "hid/h($((N-3))|$((N-2))|$((N-1))|$N)\b" | sed -E 's/.*(Sandbox: )/\1/' | cut -c1-90 | head -2 | tr '\n' '~')"; }; echo "$ok of 4 | $1 | $l"; }
t 'cat HH 2>/dev/null; true'; t '(cat HH 2>/dev/null &); sleep 0.2; true'; t '(cat HH 2>/dev/null &); sleep 1; true'; t 'cat HH 2>/dev/null & sleep 0.3; true'; t 'cat HH 2>/dev/null & wait; true'; t '(cat HH 2>/dev/null; true) & wait'; t 'sh -c "cat HH 2>/dev/null &"; sleep 0.3'; t 'nohup cat HH >/dev/null 2>&1 & sleep 0.3; true'; t '(sh -c "cat HH; true" 2>/dev/null &); sleep 0.3'; t '(python3 -c "import os
try: open(os.sys.argv[1])
except OSError: pass" HH &); sleep 0.5'
