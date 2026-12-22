# Does a sandboxed cached task stay "up to date" (✓) when nothing changed? bash mac-warm.sh   (Mac; Linux as control)
cd "$(dirname "$0")"; . ./mk.sh >/dev/null
st(){ python3 - <<'P'
import os
for r,d,f in os.walk('a'):
  for x in ['']+f:
    p=os.path.join(r,x).rstrip('/');s=os.lstat(p);print('     ',p,s.st_ino,oct(s.st_mode),s.st_size,s.st_mtime_ns%10**12,s.st_ctime_ns%10**12)
P
}
b(){ # name, box, command, outputs
echo "== $1"; rm -rf a/dist a/one; python3 - "$2" "$3" "$4" <<'P'
import sys,json
g,c,o=sys.argv[1:]
open('a/vx.config.mjs','w').write('export default {tasks:{t:{exec:{command:%s%s},inputs:{files:["src/**"]},outputs:{files:[%s]},cache:true}}}'%(json.dumps(c),',sandbox:{allow:{%s}}'%g if g else '',json.dumps(o)))
P
git add -A; git commit -qm "$1"; vx lock >/dev/null
for i in 1 2 3 4; do vx run t --all | \grep "cache  .*local\|miss" | tail -1; [ -n "$V" ] && st; done; vx why a#t 2>&1 | head -12 | cut -c1-200 | sed 's/^/   | /'; }
C='mkdir -p dist && cat src/x > dist/x'
b plain "" "$C" 'dist/**'
V=1 b "boxed dist/" "read: ['.'], write: ['dist/']" "$C" 'dist/**'
b "boxed, cat back" "read: ['.'], write: ['dist/']" "$C && cat dist/x" 'dist/**'
b "boxed dist/**" "read: ['.'], write: ['dist/**']" "$C" 'dist/**'
b "boxed ." "read: ['.'], write: ['.']" "$C" 'dist/**'
b "boxed, printing nothing written before" "read: ['.'], write: ['dist/']" 'cat src/x > dist/x' 'dist/**'
b "boxed, one file" "read: ['.'], write: ['one']" 'cat src/x > one' 'one'
b "boxed, read src/ only" "read: ['src/'], write: ['dist/']" "$C" 'dist/**'
