#!/usr/bin/env bash
# What differs between two builds: names, then the first bytes that differ in the smallest file.
cd "$OUT/c" || exit; for t in *.tar; do mkdir -p "${t%.tar}"; tar xf "$t" -C "${t%.tar}"; done
for p in "own1 own2" "own1 keep-cold" "keep-cold keep-hit" "own1 native-cold"; do set -- $p; echo "### $1 against $2"; diff -rq "$1" "$2" | sed -E 's/-[A-Za-z0-9_-]{8}\.(js|css|mjs)/-HASH.\1/g' | cut -c1-200 | sort | uniq -c | sort -rn | head -12
 diff -rq "$1" "$2" | awk '/^Files/{print $2}' | xargs -r ls -S -r 2>/dev/null | head -4 | while read -r f; do g="$2/${f#*/}"; o=$(cmp "$f" "$g" | grep -oE 'byte [0-9]+|char [0-9]+' | grep -oE '[0-9]+'); echo "-- $f at $o"; for x in "$f" "$g"; do tail -c +$((o>120?o-120:1)) "$x" | head -c 320 | tr '\n' ' '; echo; done; done; done
