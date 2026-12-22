#!/bin/bash
# links-in-grants.sh : reads and writes through links that are part of the repo: caught, and the fix line right, wherever they point.
[ -n "$1" ] && export VXSRC=$1; . "$(dirname "$0")/mk.sh"; mkdir -p b/lib a/src a/real shared; echo '{"name":"b"}' >b/package.json; echo t >b/lib/t; echo v >a/victim; echo s >shared/s; echo r >a/real/r; echo i >a/src/i
cd a; ln -s victim lf; ln -s real ld; ln -s ../shared sh; ln -s ../b/lib bl; ln -s ../shared/s sf; ln -s /etc/hostname eh; ln -s sh/s chain; mkdir -p node_modules; ln -s ../../b node_modules/b; ln -s gone dang; ln -s dist2 dist; mkdir dist2; touch dist2/k; cd ..
python3 - <<'P'
import json
R={'read':['src/','lf']};T={}
def t(n,c,r,w=()):T[n]={'exec':{'command':c,'sandbox':{'allow':{'read':list(r),'write':['o/',*w]}}}}
for n,p in dict(lf='lf',ld='ld/r',sh='sh/s',bl='bl/t',sf='sf',chain='chain',nm='node_modules/b/lib/t').items():
  t('r_no_'+n,'cat src/i; cat '+p+' || echo MISS',['src/']);t('r_link_'+n,'cat '+p,['src/',p.split('/')[0]+('/' if '/' in p else '') if n!='nm' else 'node_modules/b/']);t('w_no_'+n,'echo x > '+p+' || echo REF',['.','../shared/','../b/'])
  t('w_link_'+n,'echo x > '+p,['.','../shared/','../b/'],[p.split('/')[0]+('/' if '/' in p else '') if n!='nm' else 'node_modules/b/'])
t('w_dang','echo x >dang',['.'],['dang']);t('w_dist','echo x >dist/f',['.'],['dist/']);t('w_dist2','rm -rf dist/*; echo x >dist/f',['.'],['dist2/']);t('replace','rm lf; echo n >lf',['.'],['lf'])
open('a/vx.config.mjs','w').write('export default '+json.dumps({'tasks':T}));open('keys','w').write(' '.join(T))
P
printf '/node_modules\n.vx/cache\nkeys\nres\n' >.gitignore; vx lock 2>&1 | tail -5 | cut -c1-200; git init -q 2>/dev/null; git add -Af a b shared; git add -A; git -c user.name=t -c user.email=t@t commit -qm i
one(){ vx run a#$1 --output-logs full >/dev/null 2>&1; }
for k in $(cat keys); do vx run a#$k --output-logs full >res 2>&1; e=$?; echo "$k exit $e | $(git status --short | tr '\n' ' ') | $(sed -n '/ \$ /,/^  Summary/p' res | \grep -vE ' \$ |Summary|└|OUTPUT|^ *$|VIOLATIONS' | cut -c1-140 | head -4 | tr '\n' '~')"; git checkout -q .; git clean -qfd; done
