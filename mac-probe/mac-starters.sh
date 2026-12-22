# The starters of examples/ as a newcomer uses them on this machine: published vx from npm, every task, an edit, a second run. bash mac-starters.sh <vx checkout>
unset CI GITHUB_ACTIONS; export NO_COLOR=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
for e in basic ci vite next turbo; do W=$(mktemp -d)/w; cp -R "$1/examples/$e" $W; cd $W; git init -q; git add -A; git -c user.name=a -c user.email=a@b commit -qm i
echo "=== $e"; bun install > /tmp/bi 2>&1 || tail -5 /tmp/bi; export PATH=$W/node_modules/.bin:$PATH; vx --version; vx lock 2>&1 | tail -3
T=$(cat package.json $(git ls-files | grep 'vx.config') turbo.json 2>/dev/null | grep -oE '^ *(build|test|lint|check|typecheck|format)\b' | tr -d ' ' | sort -u | tr '\n' ' '); [ -n "$T" ] || T="build"; echo "tasks: $T"
r(){ vx run $T --all > /tmp/o 2>&1; c=$?; echo "$1 exit $c $(grep -E 'cache   ' /tmp/o | head -1) $(grep -E '^  tasks' /tmp/o)"; [ $c = 0 ] || { grep -vE '^$' /tmp/o | tail -40 | cut -c1-220; }; }
r first; r again; f=$(git ls-files | grep -E '/src/.*\.(ts|tsx|js|css|c)$|app/.*tsx$' | head -1); echo "edit $f"; echo "" >> $f; r edited; git checkout -q $f; r back; find . -name dist -not -path '*/node_modules/*' -prune -exec rm -rf {} +; r restored; git status --short | head -5; done
