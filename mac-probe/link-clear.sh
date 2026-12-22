#!/bin/bash
# link-clear.sh : tasks whose outputs hold or are links to folders and files that are not theirs: miss, hit, restore after a wipe, wipe; nothing outside the outputs may change.
. "$(dirname "$0")/mk.sh"; mkdir -p shared/d a/keep a/build; echo s >shared/d/s; echo k >a/keep/k; echo 1 >a/v
python3 - <<'P'
import json
C={'inner_dir':('mkdir -p dist; echo $V >dist/a; ln -sfn ../../shared/d dist/sh',['dist/**']),'inner_keep':('mkdir -p dist; echo $V >dist/a; ln -sfn ../keep dist/k',['dist/**']),'abs':('mkdir -p dist; echo $V >dist/a; ln -sfn $PWD/keep dist/k',['dist/**']),
'self':('ln -sfn keep cur',['cur']),'selfglob':('ln -sfn keep cur; echo $V >cur/new',['cur/**']),'file':('mkdir -p dist; ln -sf ../keep/k dist/f; echo $V >dist/a',['dist/**']),'loop':('mkdir -p dist; echo $V >dist/a; ln -sfn . dist/l; ln -sfn ../dist dist/m',['dist/**']),
'dang':('mkdir -p dist; echo $V >dist/a; ln -sfn nope dist/d',['dist/**']),'flip':('rm -rf dist; if [ $V = 1 ]; then ln -s keep dist; else mkdir dist; echo $V >dist/a; fi',['dist/**','dist']),'flip2':('rm -rf dist; if [ $V = 2 ]; then ln -s keep dist; else mkdir dist; echo $V >dist/a; fi',['dist/**']),
'star':('mkdir -p dist; ln -sfn ../keep dist/k; echo $V >dist/a.js',['dist/**/*.js']),'one':('mkdir -p dist; ln -sfn ../keep dist/k; echo $V >dist/a',['dist/*']),'root':('mkdir -p ../out; ln -sfn ../a/keep ../out/k; echo $V >../out/a',None)}
for n,(c,o) in C.items():
  k={'cache':True,'exec':{'command':'V=$(cat v); '+c},'inputs':{'files':['v']},'outputs':{'files':o} if o else {'files':[],'workspaceFiles':['out/**']}}
  open(f'{n}.cfg','w').write('export default '+json.dumps({'tasks':{'x':k}}))
P
printf 'node_modules\n.vx/cache\n*.cfg\nr\n/out\ndist\ncur\nv\nw\n' >.gitignore; git init -q 2>/dev/null; git add -A; git -c user.name=t -c user.email=t@t commit -qm i
tree(){ find a/dist a/cur out -printf '%p %y %l\n' 2>/dev/null | sort; cat a/dist/a a/dist/a.js out/a a/cur/new 2>/dev/null; }
for f in *.cfg; do cp $f a/vx.config.mjs; echo 1 >a/v; vx lock >r 2>&1 || { echo "$f refused: $(sed -n 3,4p r | tr '\n' ' ' | cut -c1-200)"; continue; }; bad=; echo -n "$f:"
for s in 1 2 1 w1 w2 2 h1 h1; do v=${s: -1}; case $s in w*) rm -rf a/dist a/cur out;; esac; echo $v >a/v; vx run a#x >r 2>&1; e=$?; tree >w; [ -e w$v.$f ] || cp w w$v.$f; cmp -s w w$v.$f || bad="$bad [$s tree differs: $(diff w w$v.$f | grep '^[<>]' | tr '\n' ';' | cut -c1-200)]"; g=$(git status --short -- shared a/keep a/build); [ -n "$g" ] && { bad="$bad [$s changed $(echo $g)]"; git checkout -q shared a/keep; :; }; [ -e shared/d/s ] || bad="$bad SHARED LOST"; echo -n " $e$(\grep -oE '[0-9]+(✓|↑|∅)|no-op' r | head -1)"; done; echo "$bad"; rm -rf a/dist a/cur out; done
