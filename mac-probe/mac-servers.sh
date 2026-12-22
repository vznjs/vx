# Test runners that start a server, wait, test, and stop it again by listing its processes with ps: plain against sandboxed. bash mac-servers.sh <folder with node_modules of the tools>
NM=$1; cd "$(dirname "$0")"; . ./mk.sh >/dev/null
cat > a/src/s.js <<'X'
const h=require('http').createServer((q,r)=>r.end('ok'));h.listen(+process.argv[2],'127.0.0.1',()=>console.log('up'))
X
echo 'console.log("tested")' > a/src/t.js
python3 - "$NM" <<'P'
import json,sys
NM=sys.argv[1]
C=dict(ssat='start-server-and-test "node src/s.js 47611" http-get://127.0.0.1:47611 "node src/t.js"',conc='concurrently -k -s first "node src/s.js 47612" "sleep 1; node src/t.js"',race='npm-run-all -p --race srv tst',runp='run-p --race srv tst',tkill='node -e "const k=require(\'tree-kill\');const c=require(\'child_process\').spawn(\'sh\',[\'-c\',\'sleep 30; true\'],{stdio:\'inherit\'});setTimeout(()=>k(c.pid,\'SIGTERM\',e=>console.log(\'killed\',String(e).slice(0,90))),300);c.on(\'exit\',(a,b)=>console.log(\'exit\',a,b))"',pidtree='node -e "require(\'pidtree\').default(process.pid,{root:true},(e,p)=>console.log(e?String(e).slice(0,90):p.includes(process.pid)))"',psnode='node -e "console.log(require(\'child_process\').spawnSync(\'ps\',[\'-A\',\'-o\',\'pid,ppid\']).status)"',pgrep='pgrep -P $$ >/dev/null; echo $?',lsof='lsof -p $$ >/dev/null 2>&1; echo $?',top='top -l 1 >/dev/null 2>&1; echo $?',ps='ps -p $$ >/dev/null; echo $?')
t={}
for n,c in C.items():
  for m in('plain','box'):
    e={'command':'export PATH=$PWD/node_modules/.bin:$PATH; '+c,'timeout':'12s'}
    if m=='box':e['sandbox']={'allow':{'localBinding':True,'machLookup':['com.apple.SystemConfiguration.DNSConfiguration','com.apple.SystemConfiguration.configd'],'read':['.',NM+'/']}}
    t[n+'-'+m]={'exec':e}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':t}));open('names','w').write('\n'.join(C)+'\n')
open('a/package.json','w').write(json.dumps(dict(name='a',scripts=dict(srv='node src/s.js 47613',tst='sleep 1; node src/t.js'))))
P
ln -s "$NM/node_modules" a/node_modules; vx lock >/dev/null || exit
while read -r n; do for m in plain box; do vx run a#$n-$m --output-logs full >o.$n.$m 2>&1 </dev/null; echo "$n $m: exit $? $(\grep -aoE '└─.*' o.$n.$m | cut -c1-90)"; sed '1,/OUTPUT/d;/Summary/,$d' o.$n.$m | \grep -v '^$\|└─' | cut -c1-200 | head -14 | sed 's/^/      /'; done; done < names
