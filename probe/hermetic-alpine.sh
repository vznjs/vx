#!/bin/bash
# hermetic-alpine.sh CHECKOUT: one task with sandbox { hermetic: true } on a busybox system.
R=$1; W=$(mktemp -d /var/tmp/heXXXXXX); cd "$W"
mkdir -p .vx packages/a/src node_modules/@vzn; ln -s "$R/packages/vx" node_modules/@vzn/vx; ln -s "$R/packages/vx-sandbox" node_modules/@vzn/vx-sandbox
echo '{"name":"r","private":true,"workspaces":["packages/*"]}' > package.json; echo '{"name":"a","version":"1.0.0"}' > packages/a/package.json; echo hi > packages/a/src/i
printf '.vx/cache\nnode_modules\ndist\n' > .gitignore
cat > .vx/workspace.ts <<'X'
import { defineWorkspace } from '@vzn/vx'
import { sandbox } from '@vzn/vx-sandbox'
export default defineWorkspace({ plugins: [sandbox()] })
X
t(){ cat > packages/a/vx.config.ts <<X
import { defineProject } from '@vzn/vx'
export default defineProject({ tasks: { t: { inputs: { files: ['src/**'] }, exec: { command: 'read x < src/i; echo got \$x', sandbox: $1 } } } })
X
}
git init -q; vx(){ bun "$R/packages/vx/src/bin.ts" "$@"; }
t "{ allow: { read: ['src'] } }"; vx lock >/dev/null 2>&1 || vx lock; git add -A; git commit -qm x; echo "== plain sandbox"; vx run packages/a#t --force 2>&1 | grep -vE '^ *$' | head -12
t "{ hermetic: true, allow: { read: ['src'] } }"; vx lock >/dev/null; echo "== hermetic"; vx run packages/a#t --force 2>&1 | grep -vE '^ *$' | head -20
rm -rf /tmp/w; mkdir -p /tmp/w; B=$(command -v bwrap); printf '#!/bin/bash\nprintf "%%s\\n" "$@" > /tmp/w/$$\nexec %s "$@"\n' "$B" > /tmp/w/bwrap; chmod +x /tmp/w/bwrap
PATH=/tmp/w:$PATH vx run packages/a#t --force >/dev/null 2>&1; cd /tmp/w; for f in [0-9]*; do grep -q setsid $f && { echo "== bwrap args"; grep -v seccomp $f | tr '\n' ' ' | sed 's/ --/\n--/g' | grep -vE "chdir|setenv" | cut -c1-200 | head -90; break; }; done
echo "== links"; ls -la /usr/bin/setsid /bin/busybox /bin/sh /lib/ld-musl* /usr/lib/ld-musl* 2>&1; ls -ld /bin /lib /sbin
echo "== ldd of several"; ldd /bin/bash /usr/bin/strace /usr/bin/socat 2>&1 | head -20; echo "-- strace alone"; ldd "$(command -v strace)"
