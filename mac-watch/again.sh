#!/bin/bash
# again.sh: what each file call answers under a folder without rights.
cat > /tmp/p.mjs <<'X'
import * as fs from 'node:fs'; import {rm} from 'node:fs/promises'
const t=(n,f)=>{let r;try{r=f();r=r===undefined?'ok':String(r).slice(0,80)}catch(e){r=e.code+' path='+e.path+' '+e.syscall}console.log(n.padEnd(34),r)}
for(const m of [0o000,0o111,0o300,0o500]){fs.mkdirSync('/tmp/q'+m+'/s',{recursive:true});const s='/tmp/q'+m+'/s',f=s+'/f';fs.writeFileSync(f,'x');fs.chmodSync(s,m);console.log('## mode',m.toString(8))
t('realpathSync(dir)',()=>fs.realpathSync(s));t('realpathSync.native(dir)',()=>fs.realpathSync.native(s));t('lstat file',()=>fs.lstatSync(f).size);t('readdir',()=>fs.readdirSync(s));t('glob dir/**',()=>[...new Bun.Glob('**').scanSync({cwd:s,onlyFiles:false,dot:true})]);t('glob parent',()=>[...new Bun.Glob('s/**').scanSync({cwd:'/tmp/q'+m,onlyFiles:false,dot:true})])
t('rmSync force',()=>fs.rmSync(f,{force:true}));t('unlinkSync',()=>fs.unlinkSync(f));t('rmdirSync',()=>fs.rmdirSync(s));fs.chmodSync('/tmp/q'+m,0o755);try{fs.chmodSync(s,0o700);console.log('still there',fs.readdirSync(s))}catch{console.log('gone')}}
X
bun /tmp/p.mjs
VX="$PWD/packages/vx/src/bin.ts"
go() { echo "#### $1"; for s in 1 2 3 4 5 6; do python3 mac-watch/macout.py "$VX" "$2" $s 30 2>&1 | cut -c1-1500 & [ $((s%3)) = 0 ] && wait; done; wait; }
mkdir -p /tmp/plain; go "the Mac's own disk" /tmp/plain
for f in ExFAT "Case-sensitive APFS" "HFS+J" ; do n=$(echo "$f" | tr -dc A-Za-z | cut -c1-8); hdiutil create -size 600m -fs "$f" -volname "$n" "/tmp/$n.dmg" >/dev/null 2>&1; hdiutil attach "/tmp/$n.dmg" >/dev/null 2>&1; go "$f" "/Volumes/$n"; done
