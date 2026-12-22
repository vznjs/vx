#!/bin/bash
# mac-rest.sh <A|B> [vx checkout] : the Linux sandbox probes, run on this machine; compare a Mac's output with Linux's.
H=$(cd "$(dirname "$0")" && pwd); V=${2:-/home/user/vx}; S=$(mktemp -d /var/tmp/restXXXX); cp "$H"/*.py "$H"/*.sh "$H"/*.ts $S 2>/dev/null
cd $S; export VXSRC=$V VXREPO=$V; perl -pi -e "s#/home/user/vx/#$V/#g; s#'/home/user/vx#'$V#g; s#=/home/user/vx#=$V#g" *.py *.sh
if [ "$(uname)" = Darwin ]; then mkdir g; for p in timeout:gtimeout sed:gsed find:gfind date:gdate stat:gstat md5sum:gmd5sum; do t=$(command -v ${p#*:}) && ln -s "$t" g/${p%%:*}; done; export PATH="$S/g:$PATH"; ls g | tr '\n' ' '; fi
T() { l=$1; shift; echo "::group::$*"; s=$(date +%s); perl -e 'alarm shift; exec @ARGV' "$l" "$@" > o 2>&1; r=$?; tail -c 12000 o; echo "== $* rc=$r $(( $(date +%s)-s ))s"; echo "::endgroup::"; }
P() { T "$1" python3 "${@:2}"; }
case $1 in
A) P 200 promises.py; P 400 read-kept.py; P 400 write-kept.py; P 150 link-matrix.py 1 40; P 150 mixed-settings.py; P 200 netforms.py; BOX=1 P 150 retry-life.py 3 25; P 150 shape-life.py 5 25; P 150 link-life.py 5 25; P 150 outside.py 5 25; P 100 two-spell.py; P 100 kinds.py 1; P 150 who-did-it.py 1 4; P 200 watch-grants.py; P 100 shared-root.py 2;;
B) for f in rules promises deps-rules signals-shell tee-end link-clear links-in-grants args quotes stamp reached-port scripts-in-box churn places; do T 180 bash $f.sh; done; T 200 bash idle-local.sh 120;;
esac
