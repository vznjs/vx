B="bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --compile-autoload-tsconfig packages/vx/src/bin.ts --outfile"
$B /tmp/vxmain | tail -1; git apply .probe/fix.patch; $B /tmp/vxfix | tail -1
for v in vxmain vxfix; do for r in before after; do python3 .probe/macmid.py /tmp/$v 6 $r & done; done; wait
for v in vxmain vxfix; do bash .probe/selfswap.sh /tmp/$v & bash .probe/selfswap.sh /tmp/$v cached & done; wait
for v in vxmain vxfix; do for s in in rep; do python3 .probe/macgap.py /tmp/$v $s 100 & done; done; wait
