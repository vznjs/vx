import glob
r={}
for k in('plain','box'):
  for f in glob.glob(k+'/log/[0-9]*'):
    if '/o' in f:continue
    for l in open(f):n,s=l.rstrip('\n').split(' ',1);r.setdefault(n,{})[k]=s
d=[(n,v) for n,v in sorted(r.items()) if v.get('plain')!=v.get('box')]
print(len(r),'tests',len(d),'differ')
for n,v in d:print(n.split('/',1)[1],v)
