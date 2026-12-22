# With all-together-mac-sandbox.patch applied (the temp folder opened by names). On a Mac: programs that ask the system for the temp folder instead of $TMPDIR, and a trial fix that gives each task its own. bash mac-usertmp2.sh <vx checkout>
CO=$1; export VXSRC=$1; cd "$(dirname "$0")"; H=$PWD; . ./mk.sh >/dev/null
echo "system: $(getconf DARWIN_USER_TEMP_DIR)"; echo "suffix: $(DIRHELPER_USER_DIR_SUFFIX=vxq getconf DARWIN_USER_TEMP_DIR)"; ls -ld "$(getconf DARWIN_USER_TEMP_DIR)vxq" 2>&1; echo "mktemp: $(DIRHELPER_USER_DIR_SUFFIX=vxq mktemp)"; echo "nested: $(DIRHELPER_USER_DIR_SUFFIX=vxq/n1 getconf DARWIN_USER_TEMP_DIR)"
echo 'import Foundation
print(NSTemporaryDirectory().contains("vx"))
let d = URL(fileURLWithPath: "dist"); let u = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: d, create: true); print("ok", u.path.contains("vx"))
try "x".write(to: URL(fileURLWithPath: "dist/atomic"), atomically: true, encoding: .utf8)' > "$H/.t.swift"; swiftc -o /tmp/tswift "$H/.t.swift"; DIRHELPER_USER_DIR_SUFFIX=vxq sh -c 'mkdir -p dist; /tmp/tswift'
echo '#include <stdio.h>
int main(){puts("c");return 0;}' > a/src/m.c; mkdir -p a/bin; cp /tmp/tswift a/bin/
G="read: ['.'], write: ['dist/']"
t(){ python3 - "$2" "$G${3:+, $3}" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { allow: { %s } } } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
vx lock >/dev/null 2>&1; ok=0; : > /tmp/al; for i in 1 2 3 4; do rm -rf a/dist; if vx run a#t --output-logs full > /tmp/o 2>&1; then ok=$((ok+1)); else cat /tmp/o >> /tmp/al; fi; done
echo "$1: $ok of 4"; \grep -E "deny|vx: |rror|mktemp" /tmp/al | sed -E 's/\([0-9]+\) deny/ deny/;s/(xcrun_db|NSIRD|tmp\.)[^ ,]*/\1/g' | sort | uniq -c | sort -rn | cut -c1-240 | head -5; }
all(){ t mktemp 'f=$(mktemp) && echo x > "$f" && cat "$f"'; t "mktemp -d" 'd=$(mktemp -d) && echo x > "$d/a"'; t "mktemp -t" 'f=$(mktemp -t abc) && echo x > "$f"'; t "swift program" 'mkdir -p dist && bin/tswift' "machLookup: ['com.apple.DiskArbitration.diskarbitrationd','com.apple.CoreServices.coreservicesd']"
t pkgbuild "mkdir -p dist/r && cp src/m.c dist/r/ && pkgbuild --root dist/r --identifier x.y --version 1 dist/x.pkg" "machLookup: ['com.apple.DiskArbitration.diskarbitrationd','com.apple.CoreServices.coreservicesd']"; }
all
t cc 'mkdir -p dist; cc -o dist/m src/m.c && ./dist/m'; echo 'import Foundation
print(Date() > Date(timeIntervalSince1970: 0))' > a/src/h.swift; t swiftc 'mkdir -p dist; swiftc -o dist/h src/h.swift && ./dist/h'; t 'clang modules' 'mkdir -p dist; printf "@import Foundation;\nint main(){return 0;}" > dist/a.m; clang -fmodules -o dist/a dist/a.m'; t 'xcrun find' 'xcrun --find clang'
