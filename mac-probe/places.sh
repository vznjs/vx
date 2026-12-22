#!/bin/bash
# places.sh : where the tools and the workspace live (home folder, links, shims), plain against sandboxed.
. "$(dirname "$0")/mk.sh"; W=$PWD; H=$(mktemp -d /var/tmp/ph.XXXX); export HOME=$H; N=$(readlink -f "$(command -v node)"); BASE=$PATH
mkdir -p $H/.nvm/v22/bin $H/.local/share/fnm/v22/bin $H/.shims $H/real $H/.volta/bin $H/.volta/img; cp $N $H/.nvm/v22/bin/node; cp $N $H/.local/share/fnm/v22/bin/node
mkdir -p /run/user/$(id -u)/fnm_ms 2>/dev/null; ln -sfn $H/.local/share/fnm/v22 /run/user/$(id -u)/fnm_ms/123 2>/dev/null
ln -sfn $H/.local/share/fnm/v22 /tmp/fnm_ms_$$
printf '#!/bin/sh\nv=$(cat %s/.toolver) || exit 9\nexec %s/.nvm/$v/bin/node "$@"\n' $H $H >$H/.shims/node; echo v22 >$H/.toolver; chmod +x $H/.shims/node
ln -s $H/.nvm/v22/bin/node $H/.volta/bin/node; mkdir $H/lnk; ln -s ../.nvm/v22/bin $H/lnk/bin
cat >a/x.cjs <<'X'
console.log('ran '+process.version, require('path').basename(process.cwd()));require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/o','1')
X
cat >a/vx.config.mjs <<'X'
const c={ command: 'node x.cjs' }; export default { tasks: { p: { exec: c }, b: { exec: { ...c, sandbox: { allow: { read: ['.'], write: ['dist/'] } } } } } }
X
vx lock >/dev/null
t(){ n=$1; for k in p b; do vx run a#$k --force --output-logs full >o 2>&1; echo "$n $k exit $?: $(\grep -aE '^ran|vx\]|not found|fix|refus|denied|hid|No such' o | head -4 | cut -c1-260 | tr '\n' '~')"; done; }
CLEAN=$(echo $BASE | tr : '\n' | while read d; do [ -e $d/node ] || printf %s: $d; done); mkdir $H/vxb; for z in bun vx sh bash env cat setsid strace bwrap socat grep sleep git ps mkdir head uname id; do z1=$(PATH=$BASE command -v $z) && ln -s "$(readlink -f $z1)" $H/vxb/$z; done
for s in "nvm:$H/.nvm/v22/bin" "fnm-run:/run/user/$(id -u)/fnm_ms/123/bin" "fnm-tmp:/tmp/fnm_ms_$$/bin" "shim:$H/.shims" "volta:$H/.volta/bin" "linked-dir:$H/lnk/bin"; do export PATH=${s#*:}:$CLEAN$H/vxb; t ${s%%:*}; done
export PATH=${s#*:}:$CLEAN$H/vxb
ln -s $W $H/ws; cd $H/ws; t linked-workspace; ln -s $H /var/tmp/lh$$; export HOME=/var/tmp/lh$$ PATH=/var/tmp/lh$$/.nvm/v22/bin:$CLEAN$H/vxb; t linked-home
cp -a $W $H/code; cd /var/tmp/lh$$/code; vx lock >/dev/null; t workspace-in-linked-home
mkdir -p $H/code/node_modules/.bin; cat >$H/code/node_modules/.bin/tool <<'X'
#!/usr/bin/env node
console.log('ran tool')
X
chmod +x $H/code/node_modules/.bin/tool; sed -i 's/node x.cjs/tool/' a/vx.config.mjs; vx lock >/dev/null; t bin-in-linked-home
rm -rf $H /var/tmp/lh$$ /tmp/fnm_ms_$$ /run/user/$(id -u)/fnm_ms
