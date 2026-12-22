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
