#!/bin/bash
# mac-temp-walls.sh <vx> : (Mac) a workspace and another program's folder inside the user temp folder, both made by `mktemp -d` (tmp.XXXXXXXXXX): the sandbox must still hide them; the task's own mktemp must work with the fix.
export VXSRC=$1; H=$(cd "$(dirname "$0")"; pwd); T=$(getconf DARWIN_USER_TEMP_DIR); W=$(command mktemp -d "${T}tmp.XXXXXXXXXX"); O=$(command mktemp -d "${T}other.XXXXXXXXXX"); echo secret > $O/f; echo $W $O
eval "$(sed -e '/uname/d' -e 's#^W=$(mktemp -d); export HOME=$(mktemp -d)#export HOME=$(command mktemp -d /private/var/tmp/hXXXXXX)#' $H/mk.sh)"; mkdir a/hid; echo h > a/hid/h; W=$(pwd -P); O=$(cd $O; pwd -P)
for c in "cat hid/h" "cat $O/f" "echo x > $O/w" "echo x > hid/w" 'f=$(mktemp) && echo x > $f && cat $f' "sleep 1; cat $O/f"; do run "$c" "read: ['src/']" > o 2>&1; echo "$(grep -q '> success' o && echo opened || echo refused) | $c | $(grep -cE '^(file-|openat)' o)"; done
