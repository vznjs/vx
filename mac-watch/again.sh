#!/bin/bash
# again.sh: (1) what the disk and Bun say on exFAT, (2) small builds that go back and forth, vx / Turborepo / Nx.
unset CI GITHUB_ACTIONS; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null NX_DAEMON=false TURBO_TELEMETRY_DISABLED=1 NO_COLOR=1
VX="$PWD/packages/vx/src/bin.ts"
hdiutil create -size 900m -fs ExFAT -volname EX /tmp/EX.dmg >/dev/null; hdiutil attach /tmp/EX.dmg >/dev/null; mount | grep EX
cat > /tmp/p.mjs <<'X'
import * as fs from 'node:fs'
const d=process.argv[2]; const mk=(p,c)=>{fs.mkdirSync(d+'/'+p.split('/').slice(0,-1).join('/'),{recursive:true});fs.writeFileSync(d+'/'+p,c)}
for(const p of ['dist/a/x.js','dist/b.js','dist/with space/y.js','dist/한글/z.js','dist/café/q.js','dist/e/f/g/h.js']) mk(p,'1')
fs.mkdirSync(d+'/dist/empty');try{fs.symlinkSync('b.js',d+'/dist/l')}catch(e){console.log('link',e.code)}
const show=t=>console.log(t,JSON.stringify(fs.readdirSync(d+'/dist',{withFileTypes:true}).map(e=>e.name+(e.isDirectory()?'/':e.isFile()?'':e.isSymbolicLink()?'@':'?'))))
show('readdir');for(const [g,c] of [['**',d+'/dist'],['dist/**',d]])console.log('glob',g,JSON.stringify([...new Bun.Glob(g).scanSync({cwd:c,onlyFiles:false,dot:true})]))
for(const p of ['dist','dist/a','dist/한글','dist/café','dist/with space'])try{console.log('real',p,fs.realpathSync(d+'/'+p),fs.realpathSync.native(d+'/'+p))}catch(e){console.log('real',p,e.code)}
const s=fs.statSync(d+'/dist/b.js',{bigint:true}),s2=fs.lstatSync(d+'/dist/b.js',{bigint:true});console.log('ino',s.ino,s2.ino,'mode',s.mode.toString(8),'mtime',s.mtimeNs,'ctime',s.ctimeNs)
X
for d in /tmp/apfs /Volumes/EX/p; do mkdir -p $d; echo "## $d"; bun /tmp/p.mjs $d; done
build() { # <tool> <dir>
  T=$1; W=$2; mkdir -p $W/packages/a/src $W/.vx; cd $W || exit; git init -q; printf 'dist\n.vx/cache\nnode_modules\n.turbo\n.nx\n' > .gitignore
  echo '{"name":"r","private":true,"packageManager":"npm@10.9.0","workspaces":["packages/*"]}' > package.json
  echo '{"name":"a","version":"1.0.0","scripts":{"build":"sh gen.sh"}}' > packages/a/package.json
  echo 'mkdir -p "dist/$(cat src/n)"; cat src/n > "dist/$(cat src/n)/x.js"' > packages/a/gen.sh
  echo "export default { plugins: [] }" > .vx/workspace.ts
  echo "export default { tasks: { build: { exec: { command: 'sh gen.sh' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }" > packages/a/vx.config.mjs
  echo '{"tasks":{"build":{"outputs":["dist/**"]}}}' > turbo.json; echo '{"analytics":false,"neverConnectToCloud":true,"targetDefaults":{"build":{"cache":true,"outputs":["{projectRoot}/dist"]}}}' > nx.json
  [ $T = vx ] || npm i -D turbo@2.11.17 nx@24.1.1 >/dev/null 2>&1; echo Button > packages/a/src/n; git add -A >/dev/null 2>&1; git commit -qm i 2>/dev/null
  [ $T = vx ] && bun $VX lock | tail -1
  for n in Button button Button Other Button "with space" Button; do printf "$n" > packages/a/src/n
    case $T in vx) o=$(bun $VX run build --all 2>&1);; turbo) o=$(npx turbo run build 2>&1);; nx) o=$(npx nx run-many -t build 2>&1);; esac
    echo "$T $n rc $? $(echo "$o" | grep -o -i 'local 1[^ ]*\|1 cached\|existing outputs match\|local cache\|1 miss' | head -1) => $(cd packages/a && find dist -type f | sort | tr '\n' ' ')"; done; }
for r in /tmp/apfs2 /Volumes/EX/w; do for t in vx turbo nx; do echo "#### $t $r"; (build $t $r-$t); done; done
cat > /tmp/d.mjs <<'X'
import * as fs from 'node:fs'; const d=process.argv[2]+'/t'; const z=ms=>new Promise(r=>setTimeout(r,ms))
fs.mkdirSync(d,{recursive:true}); const st=(p,t)=>{const s=fs.statSync(p,{bigint:true});console.log(t.padEnd(26),'ino',s.ino,'mtime',s.mtimeNs,'ctime',s.ctimeNs,'size',s.size)}
st(d,'dir new');await z(2500);fs.writeFileSync(d+'/f','1');st(d,'dir, file added');st(d+'/f','file');await z(2500);fs.writeFileSync(d+'/f','2');st(d+'/f','file, same size written');fs.utimesSync(d+'/f',1e9,1e9);st(d+'/f','file, old mtime set');await z(2500);fs.renameSync(d+'/f',d+'/g');st(d,'dir, file renamed');st(d+'/g','file renamed');await z(2500);fs.unlinkSync(d+'/g');st(d,'dir, file removed');fs.chmodSync(d,0o755)
X
cd /tmp; for d in /tmp/apfs /Volumes/EX/p; do echo "## times $d"; bun /tmp/d.mjs $d; done
S="$(dirname "$VX")/../../../mac-watch/srcwalk.py"
for r in /tmp /Volumes/EX; do echo "#### sources $r"; for s in 1 2 3 4 5 6; do python3 "$S" "$VX" $r $s 25 2>&1 | cut -c1-900 & [ $((s%3)) = 0 ] && wait; done; done
