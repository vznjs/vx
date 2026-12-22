# On a Mac: which grant lets `sysctl` answer, and a trial rule. bash mac-ncpu2.sh <vx checkout>
CO=$1; sed -i.bak '/^sw_vers/,$d' "$(dirname "$0")/mac-ncpu.sh"; . "$(dirname "$0")/mac-ncpu.sh"; sw_vers -productVersion; uname -m; LOG=
all(){ t ncpu 'sysctl -n hw.ncpu' "$1"; t logical 'sysctl -n hw.logicalcpu' "$1"; t brand 'sysctl -n machdep.cpu.brand_string' "$1"; t mem 'sysctl -n hw.memsize' "$1"; t p 'sysctl -n hw.perflevel0.logicalcpu; true' "$1"; }
LOG=1; all ""; LOG=
t 'numbered grant' 'sysctl -n hw.ncpu' "systemInfo: ['sysctl.oidfmt.6.3']"; t 'make -j' 'mkdir -p dist; printf "all:\n\t@echo ok\n" > dist/M; echo "make -j$(sysctl -n hw.ncpu)"'
t 'cores in a script' 'mkdir -p dist; N=$(sysctl -n hw.ncpu || echo 1); echo "building with $N"'
perl -0pi -e "s/(    const rules = \[\n)/\$1      '(allow sysctl-read (sysctl-name-prefix \"sysctl.oidfmt.\") (sysctl-name-prefix \"sysctl.name.\") (sysctl-name \"sysctl.name2oid\"))',\n/" "$CO/packages/vx-sandbox/src/runtime.ts"; echo "===== with the rule: $(grep -c oidfmt "$CO/packages/vx-sandbox/src/runtime.ts")"; LOG=1; all ""; t 'with facts granted' 'sysctl -n machdep.cpu.brand_string' "systemInfo: ['machdep.cpu.brand_string']"
