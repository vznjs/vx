# On a Mac: counting cores with sysctl, and opening a terminal, in the sandbox. bash mac-ncpu.sh <vx checkout>
cd "$(dirname "$0")"; . ./mk.sh >/dev/null; G="read: ['.'], write: ['dist/']"
t(){ python3 - "$2" "$G${3:+, $3}" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { allow: { %s } } } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
vx lock 2>&1 | \grep -v ✓; echo "#### $1  [$3]"; S=$(date '+%Y-%m-%d %H:%M:%S'); ok=0; for i in 1 2 3; do vx run a#t --output-logs full > /tmp/o$i 2>&1 && ok=$((ok+1)); done; echo "$ok of 3"; sed '/Summary/,$d' /tmp/o1 | \grep -vE '^$|OUTPUT|┌|└|a \$|::' | cut -c1-260
[ -n "$LOG" ] && { sleep 2; log show --start "$S" --style compact --predicate 'eventMessage CONTAINS "deny("' 2>/dev/null | \grep -oE 'Sandbox: .*' | sed -E 's/\([0-9]+\)//' | sort | uniq -c | sort -rn | head -8 | cut -c1-220; }; }
sw_vers -productVersion; echo "plain: $(sysctl -n hw.ncpu) $(getconf _NPROCESSORS_ONLN)"
LOG=1; t 'sysctl -n hw.ncpu' 'sysctl -n hw.ncpu'; t 'sysctl hw.ncpu' 'sysctl hw.ncpu'; t 'sysctl -n hw.logicalcpu' 'sysctl -n hw.logicalcpu'; t 'sysctl -n machdep.cpu.brand_string' 'sysctl -n machdep.cpu.brand_string'; t 'script' 'script -q /dev/null echo hi'; t 'python pty' 'python3 -c "import pty;print(pty.openpty())"'
LOG=; t getconf 'getconf _NPROCESSORS_ONLN'; t nproc 'nproc'; t 'make -j' 'printf "all:\n\t@echo ok\n" > dist/M 2>/dev/null; mkdir -p dist; printf "all:\n\t@echo ok\n" > dist/M; make -j$(sysctl -n hw.ncpu) -f dist/M'
for g in "systemInfo: ['hw.ncpu']" "systemInfo: ['sysctl.oidfmt.hw.ncpu']" "systemInfo: ['sysctl.*']" "systemInfo: ['*']" "systemInfo: ['sysctl.name2oid','sysctl.oidfmt']"; do t 'sysctl -n hw.ncpu' 'sysctl -n hw.ncpu' "$g"; done
t script 'script -q /dev/null echo hi' 'pty: true'; t 'python pty' 'python3 -c "import pty;print(pty.openpty())"' 'pty: true'
