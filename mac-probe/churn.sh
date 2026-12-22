# 24 sandboxed tasks start while another process keeps replacing files under what they may read; plain tasks for comparison
. "$(dirname "$(readlink -f "$0")")/mk.sh"
RATE=${RATE:-0.02}
cat > churn.py <<'P'
import os,time,sys,random,shutil
rate=float(sys.argv[1]); os.makedirs('a/gen',exist_ok=True); i=0
end=time.time()+float(sys.argv[2])
while time.time()<end:
    i+=1; n=random.randrange(12); p=f'a/gen/f{n}.ts'
    k=random.random()
    try:
        if k<.6: open(p+'.tmp','w').write(str(i)); os.rename(p+'.tmp',p)
        elif k<.75: os.remove(p)
        elif k<.9: d=f'a/gen/d{n%4}'; shutil.rmtree(d,ignore_errors=True); os.makedirs(d+'/x'); open(d+'/x/y.ts','w').write('1')
        else: open(p,'w').write('z')
    except OSError: pass
    time.sleep(rate)
P
go(){ python3 - "$2" "$3" <<'P'
import sys,json
sb=sys.argv[1]; c=sys.argv[2]
body=','.join("t%d: { exec: { command: %s%s } }"%(i,json.dumps('sleep 0.%d; '%(i%3)+c),'' if sb=='-' else ", sandbox: { allow: { read: [%s], write: [%s] } }"%tuple(sb.split('|'))) for i in range(24))
open('a/vx.config.mjs','w').write("export default { tasks: { "+body+", all: { dependsOn: ["+','.join("'t%d'"%i for i in range(24))+"] } } }")
P
vx lock 2>&1 | \grep -A4 ✗; f=0;t=0; python3 churn.py $RATE 60 & C=$!
for i in 1 2 3; do vx run a#all --concurrency 8 >o 2>&1; n=$(\grep -oE '[0-9]+ failed · ' o | head -1 | tr -dc 0-9); [ "${n:-0}" -gt 0 ] && cp o /tmp/churn-last; f=$((f+${n:-0})); t=$((t+24)); done; kill $C
echo "$1: $f of $t failed $([ $f -gt 0 ] && \grep -E 'bwrap|vx\]|= |fix|No such|denied' /tmp/churn-last | sort | uniq -c | sort -rn | cut -c1-260 | head -4)"; }
case "${1:-all}" in
1) go plain - 'cat src/x; ls gen >/dev/null'; go "read ." "'.'|" 'cat src/x; ls gen >/dev/null'; go "read gen/" "'src/','gen/'|" 'cat src/x; ls gen >/dev/null';;
2) go "read gen/**" "'src/**','gen/**'|" 'cat src/x; ls gen >/dev/null'; go "read gen/*.ts" "'src/**','gen/*.ts'|" 'cat src/x; ls gen >/dev/null';;
3) go "read gen/**/*.ts" "'src/**','gen/**/*.ts'|" 'cat src/x; ls gen >/dev/null'; go "read . write src/out/" "'.'|'src/out/'" 'echo 1 >> src/out/o'; go "write gen/*.log" "'.'|'gen/*.log'" 'echo 1 > gen/a.log';;
esac
