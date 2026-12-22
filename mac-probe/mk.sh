export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
[ "$(uname)" = Darwin ] && mktemp(){ command mktemp -d /private/var/tmp/mkXXXXXX; }  # not in the user temp folder: a Mac fix opens parts of it
W=$(mktemp -d); export HOME=$(mktemp -d) NO_COLOR=1; cd "$W"
git init -q .; git config user.email a@b; git config user.name a; mkdir -p .vx node_modules/@vzn a/src; for p in vx vx-sandbox; do ln -s ${VXSRC:-/home/user/vx}/packages/$p node_modules/@vzn/$p; done
echo "import { sandbox } from '@vzn/vx-sandbox'
export default { plugins: [sandbox()] }" >.vx/workspace.ts
echo node_modules>.gitignore; echo 1 >a/src/x; echo '{"name":"a","type":"module"}'>a/package.json
run(){ # cmd allow
python3 - "$1" "$2" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s, sandbox: { allow: { %s } } } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
echo "#### $1   [$2]"; vx lock >/dev/null; vx run a#t --output-logs full | sed '/Summary/,$d' | \grep -v '^$'; }
R="read: ['.'], write: ['dist/']"
