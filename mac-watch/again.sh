#!/bin/bash
# again.sh: why files of an earlier build stay on an exFAT disk.
VX="$PWD/packages/vx/src/bin.ts"; M="$PWD/mac-watch/macout.py"
hdiutil create -size 900m -fs ExFAT -volname EX /tmp/EX.dmg >/dev/null; hdiutil attach /tmp/EX.dmg >/dev/null
cat > /tmp/dbg.mjs <<'X'
import * as fs from 'node:fs'; import path from 'node:path'; const a=process.argv[2]; const J=s=>JSON.stringify(s).replace(/[^\x20-\x7e]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
const g=[...new Bun.Glob('**').scanSync({cwd:a+'/dist',onlyFiles:false,followSymlinks:false,dot:true})];console.log('glob in dist',J(g));console.log('glob dist/**',J([...new Bun.Glob('dist/**').scanSync({cwd:a,onlyFiles:false,dot:true})]))
const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=d+'/'+e.name;let r='',l='';try{r=fs.realpathSync(p)}catch(x){r=x.code}try{const s=fs.lstatSync(p);l=(s.isDirectory()?'dir':s.isFile()?'file':s.isSymbolicLink()?'link':'?')+' ino '+s.ino+' size '+s.size}catch(x){l=x.code}
console.log(J(p.slice(a.length)),'dirent',e.isDirectory()?'dir':e.isFile()?'file':e.isSymbolicLink()?'link':'?',l,'real',r===p?'same':J(r));if(e.isDirectory())walk(p)}}
walk(a+'/dist');try{for(const f of g){const p=a+'/dist/'+f;if(fs.lstatSync(p).isFile()){fs.renameSync(p,a+'/zz');console.log('rename ok',J(f));fs.unlinkSync(a+'/zz');console.log('gone',!fs.existsSync(p))}}}catch(x){console.log('ERR',x.code,x.message)}
X
mkdir -p /tmp/plain
for r in /Volumes/EX /tmp/plain; do echo "#### ASCII $r"; for s in 1 2 3 4 5 6; do ASCII=1 python3 "$M" "$VX" $r $s 30 2>&1 | cut -c1-900 & [ $((s%3)) = 0 ] && wait; done; done
for s in 1 2 5; do echo "#### DBG names $s"; DBG=/tmp/dbg.mjs python3 "$M" "$VX" /Volumes/EX $s 30 2>&1 | cut -c1-3500; echo "#### DBG ascii $s"; ASCII=1 DBG=/tmp/dbg.mjs python3 "$M" "$VX" /Volumes/EX $s 30 2>&1 | cut -c1-3500; done
