#!/bin/bash
# background-jobs.sh [jobs] [runs]: a build script that starts a few steps with & and looks at files while they end. Counts green runs with a wrong output, plain, sandboxed, and sandboxed under strace.
. "$(dirname "$(readlink -f "$0")")/mk.sh"; J=${1:-4}; N=${2:-40}
mkdir -p a/dist; for i in $(seq 40); do echo $i>a/src/f$i; done
cat >a/build.sh <<S
i=0; while [ \$i -lt $J ]; do i=\$((i+1)); cat src/f\$i >dist/o\$i & done
for i in $(seq -s' ' 40); do if [ -f src/f\$i ]; then echo "has \$i"; else echo "MISSING \$i"; fi; done >dist/list
wait
S
cat >a/vx.config.mjs <<P
const io = { inputs: { files: ['src/**', 'build.sh'] }, outputs: { files: ['dist/**'] }, cache: true }
export default { tasks: { box: { exec: { command: 'sh build.sh', sandbox: { allow: { read: ['.'], write: ['dist/'] } } }, ...io }, plain: { exec: { command: 'sh build.sh' }, inputs: io.inputs } } }
P
vx lock | \grep ✗; for t in plain box strace; do [ $t = strace ] && export VX_DEBUG_STRACE=1; u=${t/strace/box}; g=0;w=0;f=0; for n in $(seq $N); do rm -rf a/dist; mkdir a/dist; if vx run a#$u --force >o 2>&1; then g=$((g+1)); [ "$(\grep -c has a/dist/list)" = 40 ] || w=$((w+1)); else f=$((f+1)); \grep -m2 -i "interrupt\|cannot" o; fi; done; echo "$J jobs, $t: green $g, of them WRONG $w, failed $f"; done
unset VX_DEBUG_STRACE; for n in $(seq 60); do rm -rf a/dist; mkdir a/dist; vx run a#box --force >/dev/null 2>&1; \grep -q MISSING a/dist/list && break; done; echo "--- a wrong one, then the next run:"; \grep MISSING a/dist/list; rm -rf a/dist; vx run a#box | \grep "a#box"; \grep MISSING a/dist/list; ls a/src | \grep -c f
