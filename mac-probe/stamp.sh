#!/bin/bash
# stamp.sh : a built output changed by hand in ways a stat may miss; the next run must put the build back.
. "$(dirname "$0")/mk.sh"; echo 1 >a/v; printf 'node_modules\n.vx/cache\ndist\n' >.gitignore; git init -q 2>/dev/null
N=${N:-5}; echo "export default {tasks:{x:{cache:true,exec:{command:'mkdir -p dist/s/t dist/e; for i in \$(seq $N); do echo \$i >dist/s/t/f\$i; done; echo abc >dist/a; ln -sf a dist/l; chmod 755 dist/a'},inputs:{files:['v']},outputs:{files:['dist/**']}}}}" >a/vx.config.mjs; vx lock >/dev/null; git add -A; git -c user.name=t -c user.email=t@t commit -qm i
snap(){ (cd a/dist; find . -printf '%p %y %m %l\n' | sort; find . -type f | sort | xargs -d '\n' cat) | md5sum; }
vx run a#x >/dev/null 2>&1; W=$(snap); vx run a#x >/dev/null 2>&1
while IFS='|' read -r n c; do vx run a#x >/dev/null 2>&1; sleep .02; (cd a/dist; eval "$c") ; [ "$(snap)" = "$W" ] && echo "$n: (changed nothing)"; vx run a#x >o 2>&1; r=$(\grep -oE 'up-to-date|restored-local|success$' o | head -1); [ "$(snap)" = "$W" ] && echo "$n: put back ($r)" || { echo "$n: WRONG ($r) <<<<"; rm -rf a/dist; }; done <<'X'
in place, same size|printf 9 | dd of=s/t/f3 conv=notrunc 2>/dev/null
in place, mtime put back|touch -r s/t/f3 ../m; printf 9 | dd of=s/t/f3 conv=notrunc 2>/dev/null; touch -r ../m s/t/f3
sed -i, mtime put back|touch -r s/t/f3 ../m; sed -i s/3/8/ s/t/f3; touch -r ../m s/t/f3; touch -r ../m s/t
mode only|chmod 644 a
mode of a folder|chmod 700 s
extra file deep|echo z >s/t/zz
extra file, folder time put back|touch -r s/t ../m; echo z >s/t/zz; touch -r ../m s/t
extra empty folder|mkdir s/new
empty folder gone|rmdir e
link retargeted|ln -sfn s/t/f1 l
link made a copy|rm l; cp a l
swap two files|mv s/t/f1 x; mv s/t/f2 s/t/f1; mv x s/t/f2
file gone|rm s/t/f4
file truncated|: >a
through mmap|python3 -c "import mmap;f=open('a','r+b');m=mmap.mmap(f.fileno(),0);m[0]=120;m.flush()"
hard link edited elsewhere|ln a ../hl; echo xyz >../hl; rm ../hl
folder replaced by a link|mv s ../s2; ln -s ../s2 s
tree copied back older|cp -a . ../old; echo q >s/t/f1; rm -rf ../old/s/t/f2; rm -rf ./*; cp -a ../old/. .; rm -rf ../old
dist replaced by a file|cd ..; rm -rf dist; echo f >dist
X
