# On a Mac: paths typed in another case, with and without the sandbox, and a workspace on another disk. bash mac-case-box.sh <vx checkout>
CO=$1; cd "$(dirname "$0")"; H=$PWD; . ./mk.sh >/dev/null; ROOT=$PWD
sum(){ sed -E '/^::|^##|^ *$|Summary/d' | \grep -E "a#t ──|deny|fix:|warn|✗|cache  |projects  |denied|No such|not permitted" | cut -c1-230 | sed 's/^/   /'; }
mkdir -p Apps/Web/src Apps/Web/dist; echo hi >Apps/Web/src/a; echo '{"name":"a"}' >Apps/Web/package.json; rm -rf a
cfg(){ python3 - "$1" "$2" "$3" "$4" <<'P'
import sys,json
c,g,i,o=sys.argv[1:]
s=',sandbox:{allow:{%s}}'%g if g else ''
open('Apps/Web/vx.config.mjs','w').write('export default {tasks:{t:{exec:{command:%s%s},inputs:{files:[%s]},outputs:{files:[%s]},cache:true}}}'%(json.dumps(c),s,json.dumps(i),json.dumps(o)))
P
git add -A; git commit -qm x; vx lock 2>&1 | sum; }
C='mkdir -p dist && cat src/a > dist/x && cat dist/x'; G="read: ['.'], write: ['dist/']"
echo "== standing in the folder typed three ways"
for g in "" "$G"; do cfg "$C" "$g" 'src/**' 'dist/**'; for d in Apps/Web apps/web APPS/Web/SRC/..; do rm -rf Apps/Web/dist; echo "$d ${g:+boxed}"; (cd "$ROOT/$d" && vx run t --output-logs full 2>&1 | sum); (cd "$ROOT/$d" && vx run t --output-logs full 2>&1 | \grep "cache  "); done; done
echo "== root typed in another case, sandboxed, forced"; U=$(echo "$ROOT" | sed 's,/tmp\.,/TMP.,'); (cd "$U/apps/WEB" && pwd && node -p 'process.cwd()' && vx run t --force --output-logs full 2>&1 | sum)
t(){ echo "== $1   [$2] in:$3 out:$4"; rm -rf Apps/Web/dist; cfg "$1" "$2" "$3" "$4"; vx run t --all --force --output-logs full 2>&1 | sum; rm -rf Apps/Web/dist; vx run t --all 2>&1 | \grep "cache  "; ls Apps/Web 2>/dev/null | tr '\n' ' '; echo; }
t "$C" "read: ['SRC/','dist/'], write: ['dist/']" 'src/**' 'dist/**'
t "$C" "read: ['.'], write: ['DIST/']" 'src/**' 'dist/**'
t 'mkdir -p DIST && cat SRC/A > DIST/x && cat dist/x' "$G" 'src/**' 'dist/**'
t 'mkdir -p DIST && cat SRC/A > DIST/x && cat dist/x' "" 'src/**' 'dist/**'
t "$C" "" 'SRC/**' 'dist/**'
t "$C" "" 'src/A' 'dist/**'
t "$C" "" 'src/**' 'Dist/**'
t "$C" "" 'src/**' 'dist/X'
t "$C" "$G" 'src/A' 'Dist/x'
echo "== other disks"
for f in "Case-sensitive APFS" "HFS+" "ExFAT"; do n=$(echo "$f" | tr -dc A-Za-z | cut -c1-9); rm -f /tmp/$n.dmg; hdiutil create -quiet -size 300m -fs "$f" -volname "$n" /tmp/$n.dmg 2>&1; hdiutil attach -quiet /tmp/$n.dmg; mount | \grep "Volumes/$n" | cut -c1-120
 sed "s,dir='/var/tmp',dir='/Volumes/$n'," "$H/parity.py" > /tmp/par-$n.py; echo "@@ $n"; perl -e 'alarm 100; exec @ARGV' python3 /tmp/par-$n.py "$CO" 2>&1 | cut -c1-400; echo "@@"; hdiutil detach -quiet -force /Volumes/$n; done
echo "@@ home"; python3 "$H/parity.py" "$CO" | cut -c1-400; echo "@@"
