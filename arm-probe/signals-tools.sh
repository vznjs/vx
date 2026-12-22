#!/bin/bash
# everyday tools whose children end while they touch files: wrong or failed runs out of N, plain and sandboxed
. "$(dirname "$(readlink -f "$0")")/mk.sh"; N=${N:-15}
mkdir -p a/dist a/s; for i in $(seq 60); do echo $i>a/s/$i.in; done
printf 'SRC=$(wildcard s/*.in)\nall: $(SRC:s/%%.in=dist/%%.out)\n\ndist/%%.out: s/%%.in\n\t@cat $< >$@\n' >a/Makefile
cat >a/r.rb <<'R'
bad=Hash.new(0); trap(:CHLD){}; 400.times{ 2.times{ spawn("true") }; begin; File.read("s/1.in"); File.exist?("s/2.in") or bad["exist"]+=1; File.write("dist/x","1"); File.rename("dist/x","dist/y"); rescue SystemCallError=>e; bad[e.class]+=1; end }; Process.waitall; puts bad.inspect; exit(bad.empty?)
R
cat >a/n.js <<'J'
const {spawn}=require('child_process'),fs=require('fs');let bad={},left=300;for(let i=0;i<300;i++)spawn('true').on('exit',()=>{for(let k=0;k<20;k++){try{fs.readFileSync('s/1.in');if(!fs.existsSync('s/2.in'))bad.exist=1;fs.writeFileSync('dist/n','1')}catch(e){bad[e.code]=1}}if(!--left){console.log(JSON.stringify(bad));process.exit(Object.keys(bad).length?1:0)}});
J
echo '{"name":"a","type":"commonjs","scripts":{"par":"(sleep .01; echo 1 >dist/p1) & (sleep .012; echo 2 >dist/p2) & for i in s/*.in; do [ -f $i ] || echo MISSING; done; wait"}}'>a/package.json
ck(){ local bad=0; for n in $(seq $N); do rm -rf a/dist; mkdir a/dist; vx run a#$1 --force --output-logs full >o 2>&1; e=$?; { [ $e != 0 ] || grep -q "^MISSING$" o; } && { bad=$((bad+1)); m=$(grep -m1 -iE "MISSING$|interrupt|cannot|error|No such|\{.*=>|\{\"" o | cut -c1-110); }; done; echo "  $1: bad $bad/$N ${m:-}"; m=; }
T=("make:make -j8" "npm:npm run -s par" "ruby:ruby r.rb" "node:node n.js" "xargs:ls s | xargs -P8 -I{} cp s/{} dist/{} \&\& [ \$(ls dist | wc -l) = 60 ]" "busybox:busybox sh -c \"for i in \$(seq -s' ' 40); do (:) \& [ -f s/\$i.in ] || echo MISSING; done; wait\"" "and:cp s/1.in dist/1 \& cp s/2.in dist/2 \& for i in s/*.in; do [ -f \$i ] || echo MISSING; done; wait" "find:find s -name '*.in' -exec cp {} dist \\\\;")
python3 - "${T[@]}" <<'P'
import sys,json
t={}
for x in sys.argv[1:]:
  k,c=x.split(':',1); c=c.replace('\\&','&').replace('\\\\;','\\;').replace('\\;','\\;')
  t[k+'-p']={'exec':{'command':c}}; t[k+'-b']={'exec':{'command':c,'sandbox':{'allow':{'read':['.'],'write':['dist/']}}}}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':t}))
P
vx lock | grep -A3 ✗; for x in "${T[@]}"; do [ -z "$ONLY" ] || [[ " $ONLY " == *" ${x%%:*} "* ]] || continue; k=${x%%:*}; b=$(python3 -c "print('${k}'.split()[0])"); case $k in ruby|busybox) command -v $k >/dev/null || { echo "$k not here"; continue; };; esac; ck $k-p; ck $k-b; done
