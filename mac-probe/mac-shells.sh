# Everyday shell and runtime starts in the sandbox, on a Mac or Linux: here-documents, temp folder checks, Bun. bash mac-shells.sh (vx on PATH, mk.sh and the checkout as mk.sh wants)
cd "$(dirname "$0")"; . ./mk.sh >/dev/null
cat >a/src/hd.sh <<'X'
#!/bin/bash
cat <<EOF
hello $1
EOF
X
cat >a/src/hd.zsh <<'X'
#!/usr/bin/env zsh
cat <<EOF
hello $1
EOF
X
chmod +x a/src/hd.*; mkdir -p a/dist
G="read: ['.'], write: ['dist/']"; NOW=0
t(){ for i in 1 2 3; do vx_out=$(run "$1" "${2:-$G}" 2>&1); echo "$vx_out" | tail -n +4 | sed -E 's,[0-9.]+m?s\),T),;s,vx-task-[0-9a-f-]*,vx-task-N,g;s,\([0-9]+\) deny,(N) deny,;s,sh-thd-[0-9]*,sh-thd-N,g' | tr '\n' '~' | cut -c1-520; echo; done | sort | uniq -c; echo "   ^ $1   [${2:-$G}]"; }
t 'bash --version | head -1; bash src/hd.sh a; echo $?'
t './src/hd.sh a > dist/x && cat dist/x' "read: ['.'], write: ['dist/']"
t 'bash src/hd.sh a; echo $?' "read: ['.'], write: ['.']"
t 'bash -c "cat <<< hi"; echo $?'
t './src/hd.zsh a; echo $?'
t 'sh src/hd.sh a; echo $?'
t 'echo "$TMPDIR"; [ -w "$TMPDIR" ]; echo w $?; [ -d "$TMPDIR" ]; echo d $?; bash -c "[ -w \"\$TMPDIR\" ]; echo bash w \$?"; python3 -c "import os;t=os.environ[\"TMPDIR\"];print(os.access(t,2),os.access(t,3),os.access(\"dist\",2),os.access(\".\",2),os.stat(t).st_uid==os.getuid(),oct(os.stat(t).st_mode))"; ls -ld "$TMPDIR"'
t 'bun -e "console.log(1)"'
t 'bun --version'
t 'node -e "console.log(1)"'
t 'node -e "require(\"fs\").watch(\"src\",()=>{});setTimeout(()=>process.exit(),200)"'
t 'node -e "require(\"fs\").watch(\"src\",()=>{});setTimeout(()=>process.exit(),200)"' "read: ['.'], machLookup: ['com.apple.FSEvents']"
t 'git log --oneline | head -1; ps >/dev/null; echo ps $?'
