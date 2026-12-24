import os,tempfile,time
T=tempfile.mkdtemp(); os.makedirs(T+'/a/in'); open(T+'/a/in/f','w').write('x'); open(T+'/f','w').write('x'); time.sleep(1.2)
def s(p): x=os.lstat(p); return (x.st_mtime,x.st_ctime)
def show(n,before,after): print(f"{n}: mtime moved {after[0]!=before[0]}, ctime moved {after[1]!=before[1]}, ctime>mtime {after[1]>after[0]}")
f=s(T+'/f'); a=s(T+'/a'); i=s(T+'/a/in'); g=s(T+'/a/in/f'); top=s(T)
os.rename(T+'/f',T+'/f2'); show('renamed file',f,s(T+'/f2')); os.rename(T+'/a',T+'/b'); show('renamed folder',a,s(T+'/b')); show('folder inside it',i,s(T+'/b/in')); show('file inside it',g,s(T+'/b/in/f')); show('folder it lies in',top,s(T))
time.sleep(1.2); b=s(T+'/b'); open(T+'/b/new','w').write('x'); show('folder a file was made in',b,s(T+'/b'))
