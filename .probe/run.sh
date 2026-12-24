python3 .probe/times.py; df . | tail -1
B="bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --compile-autoload-tsconfig packages/vx/src/bin.ts --outfile"
$B /tmp/vxmain | tail -1; git apply .probe/fix.patch; $B /tmp/vxfix | tail -1
for v in vxmain vxfix; do echo "== $v"; python3 .probe/foldermove.py /tmp/$v edit swap back in out | cut -c1-230; python3 .probe/foldermove2.py /tmp/$v root-back link-back depsrc-back depsrc-swap | cut -c1-230; done
for s in 1 2; do python3 .probe/mvwatch.py /tmp/vxfix $s | cut -c1-300 | tail -3 & done; wait
