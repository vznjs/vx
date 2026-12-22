import subprocess,os,time,tempfile,sys
# Which changes to a file seatbelt names `file-write*`, by the call.
d=os.path.realpath(tempfile.mkdtemp());prof='(version 1)(allow default)(deny file-write* (subpath "%s"))'%d
open(d+'/a','w').write('x');os.mkdir(d+'/e')
import datetime
ops={'touch':'touch a','touch -t':'touch -t 202001010000 a','chmod':'chmod 700 a','chflags':'chflags hidden a','xattr':'xattr -w k v a','append':'echo y >> a','trunc':': > a','create':'echo > new','rename':'mv a b','unlink':'rm -f a','rmdir':'rmdir e','mkdir':'mkdir n','link':'ln a c','symlink':'ln -s a s','cp -p':'cp -p /etc/hosts a','ditto':'ditto /etc/hosts a','SetFile':'SetFile -a V a','utimes':'python3 -c "import os;os.utime(\'a\')"','setattrlist-crtime':'SetFile -d "01/01/2020" a','clone':'cp -c /etc/hosts n2'}
for k,c in ops.items():
  t=datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S');p=subprocess.run(['sandbox-exec','-p',prof,'sh','-c','cd "%s"; %s'%(d,c)],capture_output=True,text=True)
  time.sleep(1.2)
  o=subprocess.run(['log','show','--start',t,'--style','compact','--predicate','eventMessage CONTAINS "%s"'%os.path.basename(d)],capture_output=True,text=True).stdout
  import re
  print(k,p.returncode,sorted(set(re.findall(r'deny\(\d+\) (\S+)',o))),flush=True)
