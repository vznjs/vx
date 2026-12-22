import { loadProjectConfigs } from '/home/runner/work/vx/vx/packages/vx/src/workspace/project-loader.ts'
import {writeFileSync,mkdirSync} from 'fs'
const seen=new Map<string,number>(); let n=0
for(let i=0;i<120;i++){const names=[0,1,2].map(k=>{const f=`/tmp/ovr/r${process.pid}/${i}-${k}/vx.config.mjs`;mkdirSync(f.slice(0,-14),{recursive:true});const w=[`await Bun.sleep(${Math.floor(Math.random()*4)})`,`await 1`,`await Bun.file(import.meta.path).text()`,''][Math.floor(Math.random()*4)];writeFileSync(f,`${w}\nconsole.log('log')\nexport default { tasks: { t: { exec: { command: 'true' } } } }\n`);return f})
const r=await Promise.allSettled(names.map(c=>loadProjectConfigs([c])));n++
for(const x of r)if(x.status==='rejected'){const m=String(x.reason).replace(/r\d+\/\d+-\d/g,'R').slice(0,400);seen.set(m,(seen.get(m)??0)+1)}}
console.log(n,[...seen])
