# selfswap.sh <vx> [cached]: vx watch; a task writes its undeclared folder src/gen aside and swaps it in on every run. How many cycles start in 10 s after one save? (more than about 3: it loops)
V=$(realpath $1); T=$(mktemp -d); export HOME=$T/h NO_COLOR=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1; mkdir -p $T/h $T/w/.vx $T/w/p/src/gen; cd $T/w; printf 'dist\n.vx/cache\n.vx/tmp\n' > .gitignore; echo 'export default { plugins: [] }' > .vx/workspace.ts; echo 1 > p/src/x; echo 1 > p/src/gen/a
C="rm -rf ../tmpgen ../oldgen; mkdir ../tmpgen; cat src/x > ../tmpgen/a; mv src/gen ../oldgen; mv ../tmpgen src/gen"
[ "$2" = cached ] && X=", outputs: { files: ['dist/**'] }, cache: true"; echo "export default { tasks: { build: { exec: { command: '$C; mkdir -p dist; cat src/gen/a > dist/o' }, inputs: { files: ['src/**'] }$X } } }" > p/vx.config.ts
echo tmpgen >> .gitignore; echo oldgen >> .gitignore; git init -q; $V lock > /dev/null 2>&1; git add -A; git -c user.name=a -c user.email=a@a commit -qm x
$V watch build --all > $T/log 2>&1 < /dev/null & P=$!; for i in $(seq 200); do grep -q ^watching $T/log && break; sleep .05; done; sleep 3; a=$(grep -c ^changed $T/log); echo 2 > p/src/x; sleep 10; b=$(grep -c ^changed $T/log); kill -TERM $P; wait $P 2>/dev/null
echo "$(basename $V) ${2:-uncached}: cycles at rest $a, after one save $((b-a)), dist $(cat p/dist/o)"
