#!/bin/bash
# args.sh : odd but ordinary arguments and commands, direct against vx plain against vx sandboxed: what the program receives must be the same.
. "$(dirname "$0")/mk.sh"; cat >a/p.cjs <<'X'
console.log('ARGS '+JSON.stringify(process.argv.slice(2)))
X
A=("a b" "it's" 'say "hi"' '$HOME' '`id`' 'back\slash' 'tab	x' 'two
lines' '' '*' '[id].ts' '(group)/x' '{a,b}' '~' '!x' '#c' 'é日本' '-t' '--grep=foo bar' 'a;b' 'a&&b' '%s' '\n' '\\' "'" '"' "''" '$(x)' '${X}' 'a=b' '>' '|' '^' 'x\')
echo "export default { tasks: { plain: { exec: { command: 'node p.cjs' } }, box: { exec: { command: 'node p.cjs', sandbox: { allow: { read: ['.'] } } } } } }">a/vx.config.mjs; vx lock >/dev/null
D=$(cd a; node p.cjs "${A[@]}"); for m in plain box; do R=$(vx run a#$m --output-logs full -- "${A[@]}" 2>&1 | grep -a '^ARGS'); [ "$R" = "$D" ] && echo "args $m: same" || { echo "args $m DIFFER"; echo "$D"; echo "$R"; }; done
python3 - <<'P'
import json,subprocess,os
C=["echo \"$PWD\" | wc -l","echo 'a  b'","printf '%s\\n' \"it's\" 'x\"y'","echo $((1+2)) ${X:-def} `echo sub`","for i in 1 2 3; do echo $i; done","cat <<'EOF'\nhere $X 'q' \"d\"\nEOF","echo a # comment","echo 'multi\nline'","echo \\$HOME \\\\ '\\\\'","(exit 3) || echo caught","echo \"tab\there\"","node -e \"console.log('n', \\`t\\${1+1}\\`)\"","echo é日本","set -e; false; echo no","echo out; echo err >&2; exit 0","trap 'echo bye' EXIT; echo hi","f() { echo fn \"$@\"; }; f 1 '2 3'","echo '!!' '!x'","x='a b'; echo $x; echo \"$x\"","printf 'no newline'","echo $0 | sed 's/.*sh.*/sh/'; echo $#","case abc in a*) echo m;; esac","echo {1..3}","[ -t 1 ] && echo tty || echo notty","read x; echo \"[$x]\"","echo '%d' '\\n' | cat -A","echo a\\\n b","exec echo replaced","echo \"$(printf 'a\\n\\n')\"end"]
T={}
for i,c in enumerate(C):
  T[f'p{i}']={'exec':{'command':c}};T[f'b{i}']={'exec':{'command':c,'sandbox':{'allow':{'read':['.']}}}}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}));print(subprocess.run(['vx','lock'],capture_output=True,text=True).stdout.strip())
bad=0
for i,c in enumerate(C):
  o=[]
  for k in 'pb':
    r=subprocess.run(['vx','last',f'a#{k}{i}','--log'],capture_output=True,text=True) if 0 else subprocess.run(['vx','run',f'a#{k}{i}','--output-logs','full'],capture_output=True,text=True,stdin=subprocess.DEVNULL)
    s=r.stdout.replace(f'{k}{i}','T').split('Summary')[0];s=s[s.find('OUTPUT'):];s=s[:s.rfind('└─')];o.append((r.returncode,s.strip()))
  d=subprocess.run(['sh','-c',c],cwd='a',capture_output=True,text=True,stdin=subprocess.DEVNULL)
  flat=lambda s:''.join(s.split())
  if o[0]!=o[1] or flat(d.stdout) not in flat(o[0][1]) and flat(d.stdout)!='':bad+=1;print('DIFF',repr(c),'\n  direct',d.returncode,repr(d.stdout),'\n  plain',o[0],'\n  box',o[1])
print(len(C),'commands,',bad,'differ')
P
