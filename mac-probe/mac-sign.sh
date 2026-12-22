# On a Mac: signing and packaging in the sandbox, 6 runs each, before and after a trial rule. bash mac-sign.sh <vx checkout>
CO=$1; cd "$(dirname "$0")"; . ./mk.sh >/dev/null
echo '#include <stdio.h>
int main(){puts("c");return 0;}' > a/src/m.c; echo 'console.log(7)' > a/src/i.js; echo '{"main":"src/i.js","output":"dist/sea.blob","disableExperimentalSEAWarning":true}' > a/sea.json
echo '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>A</string><key>CFBundleIdentifier</key><string>x.y</string></dict></plist>' > a/src/Info.plist
G="read: ['.'], write: ['dist/']"
t(){ python3 - "$2" "${3:-$G}" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { allow: { %s } } } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
rm -rf a/dist; if ! (cd a; sh -c "$2") >/tmp/pl 2>&1; then echo "$1: PLAIN FAILS $(tail -2 /tmp/pl | tr '\n' ' ')"; return; fi
vx lock >/dev/null 2>&1; ok=0; : > /tmp/al; for i in 1 2 3 4 5 6; do rm -rf a/dist; if vx run a#t --output-logs full > /tmp/o 2>&1; then ok=$((ok+1)); else cat /tmp/o >> /tmp/al; fi; done
echo "$1: $ok of 6"; \grep -E "deny|fix:|vx: |rror" /tmp/al | sed -E 's/\([0-9]+\) deny/ deny/;s/(xcrun_db|NSIRD)[^ ,]*/\1/g' | sort | uniq -c | sort -rn | cut -c1-260 | head -6; }
CC='mkdir -p dist && cc -o dist/m src/m.c'
all(){ t cc "$CC"; t "codesign" "$CC && codesign -f -s - dist/m && codesign -v dist/m"; t "codesign verify only" "$CC && codesign -v dist/m"; t "strip" "$CC && strip dist/m && dist/m"; t "lipo" "$CC && lipo -info dist/m"; t "install_name_tool" "$CC && install_name_tool -add_rpath /x dist/m && dist/m"
t "bun --compile" "mkdir -p dist && bun build --compile --outfile dist/b src/i.js && dist/b"
t "bundle" "$CC && mkdir -p dist/A.app/Contents/MacOS && cp dist/m dist/A.app/Contents/MacOS/A && cp src/Info.plist dist/A.app/Contents/ && codesign -f -s - dist/A.app && codesign -v --strict dist/A.app"
t "node sea blob" "mkdir -p dist && node --experimental-sea-config sea.json && cp \$(command -v node) dist/n && codesign --remove-signature dist/n && codesign -s - dist/n && dist/n -p 1"
t "pkgbuild" "$CC && mkdir -p dist/r && cp dist/m dist/r/ && pkgbuild --root dist/r --identifier x.y --version 1 dist/x.pkg"
t "ditto zip" "$CC && ditto -c -k dist/m dist/m.zip"; t "hdiutil" "$CC && hdiutil create -quiet -size 2m -fs HFS+ -srcfolder src dist/x.dmg"; t "xattr" "$CC && xattr -w user.k v dist/m && xattr -p user.k dist/m"; }
all
echo "===== with the rule"; python3 - "$CO" <<'P'
import sys
p=sys.argv[1]+'/packages/vx-sandbox/src/runtime.ts';s=open(p).read();a="    const rules = [\n";assert a in s
open(p,'w').write(s.replace(a,a+"      '(allow system-fsctl (fsctl-command (_IO \"A\" 20)))',\n",1))
P
all
