#!/bin/bash
# mac-patterns.sh: which regular expressions macOS's sandbox takes, and which it takes but never matches. Needs no vx.
D=$(mktemp -d /private/tmp/patXXXX); X='[A-Za-z0-9]'; X10=$X$X$X$X$X$X$X$X$X$X; N=$D/tmp.aB3dE5fG7h
t() { printf '(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (regex #"%s"))\n' "$2" > $D.sb; o=$(sandbox-exec -f $D.sb /usr/bin/touch "${3:-$N}" 2>&1) && r=works || r="fails: $(echo "$o" | head -1 | cut -c1-120)"; rm -f "$N"; echo "$1: $r"; }
t 'ten classes' "^$D/[^/]+[.]$X10\$"; t 'ten classes, folder below' "^$D/[^/]+[.]$X10(/.*)?\$"; t '{10}' "^$D/[^/]+[.]$X{10}\$"; t 'group with |' "^$D/(tmp[.]$X10|xc.*)\$"; t 'nested group with |' "^$D/([^/]+[.]$X10(/.*)?|xc.*)\$"; t '| of two words' "^$D/(tmp|xc)[.].*\$"; t 'dollar in |' "^$D/tmp(/|\$)" $D/tmp; t '\.' "^$D/tmp\\.a.*"; t '+' "^$D/t+m.*"; t '(?:)' "^$D/(?:tmp).*"; t '\d' "^$D/tmp.*\\d.*"; t '[[:alnum:]]' "^$D/tmp[.][[:alnum:]]+\$"
for n in 50 100 150 200 400; do b=$(python3 -c "print('|'.join('pkg-%d'%i for i in range($n)))"); t "$n names" "^$D/($b|tmp[.].*)\$"; done
