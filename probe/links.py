import subprocess,re,sys,concurrent.futures as F
def one(u):
    b,_,frag=u.partition('#')
    r=subprocess.run(['curl','-sSL','--max-time','40','--retry','2','-A','Mozilla/5.0','-w','\n%{http_code} %{url_effective}',b],capture_output=True,text=True,errors='replace')
    body,_,last=r.stdout.rpartition('\n'); code=last.split(' ')[0]; eff=last.split(' ')[-1]
    ok=code.startswith('2'); note=''
    if ok and frag and 'github.com' not in b:
        if not re.search(r'(id|name)=["\']?'+re.escape(frag)+r'["\' >]',body): note='NO ANCHOR'
    if ok and frag and re.search(r'github.com/.*/blob/',b):
        m=re.match(r'L(\d+)',frag); note='' if m else '?'
    if eff.rstrip('/')!=b.rstrip('/'): note+=' -> '+eff
    return u,code,note
with F.ThreadPoolExecutor(6) as p:
    n=0
    for u,c,note in p.map(one,open(sys.argv[1]).read().split()):
        n+=1
        if not c.startswith('2') or note: print(c,u,note,flush=True)
print('checked',n)
