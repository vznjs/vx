# On a Mac: can a sandboxed program list processes (ps, pgrep), and with which grant or rule? bash mac-ps.sh
cd "$(dirname "$0")"; . ./mk.sh >/dev/null
s(){ echo "== $1"; sandbox-exec -p "$1" /bin/sh -c 'ps -p $$ -o pid= >/dev/null; echo "ps $?"; pgrep -P 1 launchd >/dev/null; echo "pgrep $?"; top -l 1 >/dev/null; echo "top $?"' 2>&1 | sed 's/^/   /'; }
ls -l /bin/ps /usr/bin/pgrep /usr/bin/top
s '(version 1)(allow default)'
s '(version 1)(allow default)(allow process-exec (with no-sandbox) (literal "/bin/ps"))'
s '(version 1)(allow default)(allow process-exec* (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top"))'
for g in "read: ['.']" "read: ['.'], machLookup: ['com.apple.sysmond']" "read: ['.'], machLookup: true" "read: ['.'], systemInfo: ['*']"; do
  run 'sleep 5 & ps -p $$ -o pid= >/dev/null; echo "ps $?"; pgrep -P $$ >/dev/null; echo "pgrep $?"; kill %1 2>/dev/null; true' "$g" 2>&1 | cut -c1-200; done
# children left running after a tool that kills by pgrep
cat > a/src/k.js <<'X'
const {spawn,spawnSync}=require('child_process');const c=spawn('sh',['-c','sleep 47; true'],{stdio:'ignore'});setTimeout(()=>{const r=spawnSync('pgrep',['-P',String(c.pid)]);const kids=String(r.stdout).split('\n').filter(Boolean);console.log('pgrep',r.status,'children',kids.length);for(const k of kids)process.kill(+k);c.kill()},300);c.on('exit',()=>console.log('top gone'))
X
for g in "read: ['.']" "read: ['.'], machLookup: ['com.apple.sysmond']"; do run 'node src/k.js' "$g" 2>&1 | cut -c1-160; echo "still running outside after the task: $(pgrep -f 'sleep 47' | wc -l)"; pkill -f 'sleep 47'; done
