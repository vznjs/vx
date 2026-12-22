#!/bin/bash
# Ordinary programs that get signals while they touch files, plain against sandboxed: a shell with background jobs, perl, python, ruby, make -j.
. "$(dirname "$(readlink -f "$0")")/mk.sh"
mkdir -p a/dist a/sub; echo x>a/e.txt
cat >a/jobs.sh <<'S'
i=0; bad=0; while [ $i -lt 1500 ]; do i=$((i+1)); (:) & (:) & 
[ -r e.txt ] || { bad=$((bad+1)); echo "test -r false"; }
[ -f e.txt ] || { bad=$((bad+1)); echo "test -f false"; }
echo $i > dist/n || { bad=$((bad+1)); echo "redirect failed"; }
read l < e.txt || { bad=$((bad+1)); echo "read failed"; }
. ./src.sh || { bad=$((bad+1)); echo "source failed"; }
cd sub && cd .. || { bad=$((bad+1)); echo "cd failed"; }
done; wait; echo "bad $bad"; [ $bad = 0 ]
S
echo ':' >a/src.sh
cat >a/p.pl <<'P'
use POSIX; my $n=0; $SIG{CHLD}=sub{ $n++; while(waitpid(-1,WNOHANG)>0){} }; my %b;
for my $i (1..1500){ for(1..2){ my $p=fork; if(!$p){POSIX::_exit(0)} }
 open(my $f,'<','e.txt') or $b{"open read: $!"}++; open(my $g,'>','dist/p') or $b{"open write: $!"}++; close $g if $g; rename('dist/p','dist/q') or $b{"rename: $!"}++; (-r 'e.txt') or $b{"-r: $!"}++; mkdir('dist/d') or $b{"mkdir: $!"}++; rmdir('dist/d') or $b{"rmdir: $!"}++; }
print "perl signals $n bad: ".join(', ',map{"$_ x$b{$_}"}sort keys %b)."\n"; exit(%b?1:0);
P
cat >a/p.py <<'P'
import signal,os,collections
n=[0];b=collections.Counter()
signal.signal(signal.SIGALRM,lambda *a:n.__setitem__(0,n[0]+1)); signal.setitimer(signal.ITIMER_REAL,.001,.001)
def t(k,f):
  try: f()
  except OSError as e: b[f'{k}: {e.strerror}']+=1
for i in range(6000):
  t('open',lambda:open('e.txt').close()); t('write',lambda:open('dist/y','w').close()); t('rename',lambda:os.rename('dist/y','dist/z')); t('mkdir',lambda:os.mkdir('dist/e')); t('rmdir',lambda:os.rmdir('dist/e')); t('scandir',lambda:os.listdir('.')); t('stat',lambda:os.stat('e.txt')); t('unlink',lambda:os.unlink('dist/z'))
print('python signals',n[0],'bad',dict(b)); raise SystemExit(bool(b))
P
G="read: ['.'], write: ['dist/']"
for x in "sh jobs.sh" "bash jobs.sh" "perl p.pl" "python3 p.py"; do echo "## $x"; echo "plain:"; (cd a; $x 2>&1 | sort | uniq -c | sort -rn | head -6); echo box:; run "$x 2>&1" "$G" | \grep -v "^├\|^┌\|^a \\$\|^####" | sort | uniq -c | sort -rn | head -8; done
