#!/bin/bash
# express.sh: things tests do, plain against sandboxed with every wide grant there is. Only differences are printed.
. "$(dirname "$(readlink -f "$0")")/mk.sh"
echo '{"name":"a","type":"commonjs"}'>a/package.json
python3 - <<'P'
import json
C={
'hostname-server':"node -e \"const o=require('os').hostname(),h=require('http').createServer((q,r)=>r.end('ok')).listen(0,()=>require('http').get({host:o,port:h.address().port},r=>{console.log(r.statusCode);process.exit()}).on('error',e=>{console.log(e.code);process.exit(1)}))\"",
'lan-ip':"node -e \"const i=Object.values(require('os').networkInterfaces()).flat().filter(x=>!x.internal).length;console.log('outside addresses',i>0)\"",
'lan-server':"node -e \"const i=Object.values(require('os').networkInterfaces()).flat().find(x=>x.family=='IPv4'&&!x.internal);const h=require('http').createServer((q,r)=>r.end('ok')).listen(0,i&&i.address,()=>{console.log('listens');process.exit()})\"",
'ipv6':"node -e \"const h=require('http').createServer((q,r)=>r.end('ok')).listen(0,'::1',()=>require('http').get({host:'::1',port:h.address().port},r=>{console.log(r.statusCode);process.exit()})).on('error',e=>{console.log(e.code);process.exit(1)})\"",
'127.0.0.2':"node -e \"const h=require('http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.2',()=>require('http').get({host:'127.0.0.2',port:h.address().port},r=>{console.log(r.statusCode);process.exit()})).on('error',e=>{console.log(e.code);process.exit(1)})\"",
'sub-localhost':"node -e \"const h=require('http').createServer((q,r)=>r.end('ok')).listen(0,()=>require('http').get({host:'app.localhost',port:h.address().port},r=>{console.log(r.statusCode);process.exit()}).on('error',e=>{console.log(e.code);process.exit(1)}))\"",
'udp':"node -e \"const d=require('dgram').createSocket('udp4');d.on('message',m=>{console.log(''+m);process.exit()});d.bind(0,()=>d.send('hey',d.address().port,'127.0.0.1'))\"",
'multicast':"node -e \"const d=require('dgram').createSocket({type:'udp4',reuseAddr:true});d.on('message',m=>{console.log(''+m);process.exit()});d.on('error',e=>{console.log(e.code);process.exit(1)});d.bind(5353,()=>{d.addMembership('224.0.0.251');d.send('mdns',5353,'224.0.0.251')});setTimeout(()=>{console.log('nothing');process.exit(1)},1500)\"",
'broadcast':"node -e \"const d=require('dgram').createSocket('udp4');d.on('error',e=>{console.log(e.code);process.exit(1)});d.bind(0,()=>{d.setBroadcast(true);d.send('x',9,'255.255.255.255',e=>{console.log(e?e.code:'sent');process.exit(e?1:0)})})\"",
'port80':"python3 -c \"import socket;s=socket.socket();s.bind(('127.0.0.1',80));print('bound 80')\"",
'raw':"python3 -c \"import socket;socket.socket(socket.AF_INET,socket.SOCK_RAW,1);print('raw')\"",
'abstract':"python3 -c \"import socket;s=socket.socket(socket.AF_UNIX);s.bind(chr(0)+'vxabs');s.listen();c=socket.socket(socket.AF_UNIX);c.connect(chr(0)+'vxabs');print('abstract ok')\"",
'socketpair':"python3 -c \"import socket;a,b=socket.socketpair();a.send(b'x');print(b.recv(1))\"",
'netlink':"python3 -c \"import socket;s=socket.socket(16,3,0);s.bind((0,0));print('netlink')\"",
'shm':"python3 -c \"from multiprocessing import shared_memory as m;s=m.SharedMemory(create=True,size=1<<20);print(s.size);s.close();s.unlink()\"",
'mp-lock':"python3 -c \"import multiprocessing as m;l=m.Lock();print(l.acquire())\"",
'sysv':"python3 -c \"import ctypes;c=ctypes.CDLL(None);i=c.shmget(0,4096,0o1600);print(i>=0);c.shmctl(i,0,0)\"",
'pty':"python3 -c \"import pty,os;m,s=pty.openpty();print(os.isatty(s))\"",
'script':"script -qec 'tty >/dev/null && echo tty' /dev/null | tr -d '\\r'",
'fuse':"test -e /dev/fuse && echo fuse || echo none","kvm":"test -e /dev/kvm && echo kvm || echo none","net-tun":"test -e /dev/net/tun && echo tun || echo none",
'devs':"ls /dev | grep -vE 'loop|tty|vcs|ram|core|vd|sd|nbd|hvc|console|cpu|char|block|bus|log|mqueue|hugepages|snapshot|pts|kmsg' | tr '\\n' ' '",
'stdin-dev':"echo hi | cat /dev/stdin","fd3":"exec 3>&1; echo x >/dev/fd/3",
'userns':"unshare -Ur true && echo ns","mountns":"unshare -Urm sh -c 'mount -t tmpfs x /mnt && echo mounted'",'netns':"unshare -Urn true && echo netns",
'ptrace':"strace -o /dev/null true && echo traced",
'perf':"cat /proc/sys/kernel/perf_event_paranoid",'inotify':"cat /proc/sys/fs/inotify/max_user_watches",
'chroot':"python3 -c \"import os;os.chroot('/');print('chroot')\"",
'chown':"touch dist/o; chown 1000:1000 dist/o && stat -c %u dist/o",
'xattr':"python3 -c \"import os;open('dist/x','w').close();os.setxattr('dist/x','user.a',b'1');print(os.getxattr('dist/x','user.a'))\"",
'setuid':"cp /bin/true dist/s; chmod 4755 dist/s; stat -c %a dist/s",
'flock':"flock dist/lk echo locked","mkfifo":"mkfifo dist/f; (echo hi >dist/f &); cat dist/f; rm dist/f",
'big-file':"truncate -s 5G dist/big; stat -c %s dist/big; rm dist/big","falloc":"fallocate -l 1M dist/fa && stat -c %s dist/fa",
'io_uring':"python3 -c \"import ctypes;b=ctypes.create_string_buffer(120);print(ctypes.CDLL(None).syscall(425,8,b)>=0)\"",
'bpf':"python3 -c \"import ctypes;print(ctypes.CDLL(None).syscall(321,0,0,0))\"",
'time':"date +%Z","who":"id -un; id -Gn | wc -w","hosts":"getent hosts localhost | head -1","resolve":"getent hosts $(hostname) >/dev/null && echo resolves",
'boot':"cat /proc/sys/kernel/random/boot_id | wc -c","cgroup":"cat /proc/self/cgroup | wc -l","sys":"ls /sys | wc -l","df":"df -P . >/dev/null && echo df","uptime":"uptime >/dev/null && echo up","ps":"ps aux >/dev/null && echo ps",
}
T={}
for k,c in C.items():
  T[k+'-p']={'exec':{'command':'mkdir -p dist; '+c}}
  T[k+'-b']={'exec':{'command':'mkdir -p dist; '+c,'sandbox':{'allow':{'read':['.'],'write':['dist/'],'network':True,'localBinding':True,'unixSockets':True,'pty':True,'systemInfo':['*']}}}}
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T})); open('keys','w').write('\n'.join(C))
P
vx lock 2>&1 | grep -A5 ✗; while read k; do for b in p b; do timeout 20 vx run "a#$k-$b" --output-logs full 2>&1 </dev/null >o; e=${PIPESTATUS[0]}; [ -s o ] || e=x; r=$(sed -n '/OUTPUT/,/└/p' o | grep -vE 'OUTPUT|└|├|^ *$' | cut -c1-200 | head -4 | tr '\n' '~'; grep -o "failed (.*" o); [ $b = p ] && P=$r || B=$r; done; [ "$P" = "$B" ] || { echo "## $k"; echo "  plain: $P"; echo "  box:   $B"; }; done <keys
