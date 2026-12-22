# programs that enter the kernel in less common ways, plain against sandboxed
. "$(dirname "$(readlink -f "$0")")/mk.sh"
python3 - <<'P'
import struct,os
# i386 static: openat-less open("hid",0) via int 0x80, write msg, exit 0
def elf32(path,code,data):
    base=0x08048000; off=52+32; ent=base+off
    b=code(ent)+data; ph=struct.pack('<8I',1,0,base,base,off+len(b),off+len(b),7,0x1000)
    eh=b'\x7fELF\x01\x01\x01'+b'\0'*9+struct.pack('<HHIIIIIHHHHHH',2,3,1,ent,52,0,0,52,32,1,0,0,0)
    open(path,'wb').write(eh+ph+b); os.chmod(path,0o755)
msg=b'ran 32-bit\n'
def c1(ent):
    n=5+5+5+5+2+5+2+2
    return b'\xb8\x04\0\0\0'+b'\xbb\x01\0\0\0'+b'\xb9'+struct.pack('<I',ent+n)+b'\xba'+struct.pack('<I',len(msg))+b'\xcd\x80'+b'\xb8\x01\0\0\0'+b'\x31\xdb'+b'\xcd\x80'
elf32('a/hello32',c1,msg)
def mk(nr_open): # open(path,O_WRONLY|O_CREAT), exit(fd<0)
    p=b'hid.txt\0'
    def c(ent):
        n=5+5+5+5+2+2+5+3+3+2+2-2
        code=b'\xb8\x05\0\0\0'+b'\xbb'+b'PPPP'+b'\xb9'+struct.pack('<I',nr_open)+b'\xba\xa4\x01\0\0'+b'\xcd\x80'+b'\x89\xc3'+b'\xc1\xeb\x1f'+b'\xb8\x01\0\0\0'+b'\xcd\x80'
        return code.replace(b'PPPP',struct.pack('<I',ent+len(code)))
    return c,p
c,p=mk(0); elf32('a/open32',c,p); c,p=mk(0x41); elf32('a/write32',c,p)
P
cat >a/s.c <<'C'
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <spawn.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <sys/mman.h>
#include <linux/sched.h>
#include <sched.h>
extern char **environ;
int main(int c,char**v){ int st;
 if(!strcmp(v[1],"spawn")){pid_t p;char*a[]={"/bin/echo","spawned",0};int e=posix_spawn(&p,a[0],0,0,a,environ);waitpid(p,&st,0);return e||st;}
 if(!strcmp(v[1],"vfork")){pid_t p=vfork();if(!p){execl("/bin/echo","echo","vforked",(char*)0);_exit(9);}waitpid(p,&st,0);return st!=0;}
 if(!strcmp(v[1],"clone3")){struct clone_args a={0};a.exit_signal=17;long p=syscall(SYS_clone3,&a,sizeof a);if(p<0){perror("clone3");return 1;}if(!p)_exit(0);waitpid(p,&st,0);puts("clone3 ok");return st!=0;}
 if(!strcmp(v[1],"memfd")){int f=syscall(SYS_memfd_create,"x",0);int e=open("/bin/echo",0);char b[65536];long n;while((n=read(e,b,sizeof b))>0)write(f,b,n);char*a[]={"echo","memfd ran",0};fexecve(f,a,environ);perror("fexecve");return 1;}
 if(!strcmp(v[1],"openat2")){long h[3]={0,0,0};int f=syscall(437,-100,"src/x",h,24);printf("openat2 %d\n",f<0?errno:0);return f<0;}
 if(!strcmp(v[1],"openat2hid")){long h[3]={0,0,0};int f=syscall(437,-100,"hid.txt",h,24);printf("%s\n",f<0?"hidden":"SEEN");return 0;}
 if(!strcmp(v[1],"thread")){char*b=malloc(1<<20)+(1<<20);(void)b;printf("%d\n",sched_yield());return 0;}
 return 2;}
C
gcc -O0 -o a/s a/s.c 2>&1 | head -3; gcc -static -O0 -o a/ss a/s.c 2>&1 | head -2; echo secret >a/hid.txt
for c in ./hello32 "./open32; echo open=\$?" "./write32; echo wr=\$?" "./s spawn" "./s vfork" "./s clone3" "./s memfd" "./s openat2" "./s openat2hid" "./ss spawn" "./ss openat2hid" "busybox echo bb" "ping -c1 -W1 127.0.0.1 >/dev/null; echo ping=\$?" "ldd ./s >/dev/null; echo \$?" "gdb --version >/dev/null 2>&1; echo \$?" "strace -e trace=none true; echo st=\$?"; do
for k in "" ", sandbox: { allow: { read: ['src/', '*32', 's', 'ss'] } }"; do python3 - "$c" "$k" <<'P'
import sys,json
open('a/vx.config.mjs','w').write("export default { tasks: { t: { exec: { command: %s%s } } } }"%(json.dumps(sys.argv[1]),sys.argv[2]))
P
vx lock 2>&1 | grep -A4 ✗; vx run a#t --output-logs full >o 2>&1; echo "$([ -z "$k" ] && echo plain || echo box) rc=$? | $c | $(grep -vE '^$|^a \$|OUTPUT|┌|└|Summary|vx 0.0|projects|tasks  |cache  |info  |time  |Tasks  |local ' o | cut -c1-150 | head -4 | tr '\n' '~')"; done; done
