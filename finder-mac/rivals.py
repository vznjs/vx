#!/usr/bin/env python3
"""One workspace shape for vx, turbo and nx. rivals.py DIR TOOL PROJECTS FILES [inputs all|src] : makes DIR (git repo, committed). Tools installed in /home/user/rv/tools (npm install --ignore-scripts nx turbo).
Import mk(), cmd(), ENV for the measurements."""
import os,sys,json,subprocess
V=os.environ.get('VXREPO','/home/user/vx'); T=os.environ.get('RVTOOLS','/home/user/rv/tools')
def env(D): return dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',XDG_CACHE_HOME=D+'.c',TURBO_TELEMETRY_DISABLED='1',DO_NOT_TRACK='1',NX_NO_CLOUD='true',NX_TUI='false',NX_INTERACTIVE='false',NO_COLOR='1')
def sh(D,c,**k): return subprocess.run(c,shell=True,cwd=D,env=env(D),stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,**k)
def cmd(tool,task='build'):
    return {'vx':f'bun {V}/packages/vx/src/bin.ts run {task} --all','turbo':f'node_modules/.bin/turbo run {task} --ui=stream --output-logs=errors-only','nx':f'node_modules/.bin/nx run-many -t {task} --outputStyle=static'}[tool]
def watch(tool,task='build'):
    return {'vx':f'bun {V}/packages/vx/src/bin.ts watch {task} --all','turbo':f'node_modules/.bin/turbo watch {task} --ui=stream','nx':f'node_modules/.bin/nx watch --all -- node_modules/.bin/nx run-many -t {task} -p \\$NX_PROJECT_NAME --outputStyle=static'}[tool]
def mk(D,tool,n,files,inputs='src',command='mkdir -p dist; cat src/* > dist/o',ignore='node_modules\ndist\n.turbo\n.nx\n.vx/cache\n',cache=True,outputs=True,extra=None):
    os.makedirs(D+'/packages'); w=lambda p,t:(os.makedirs(os.path.dirname(D+'/'+p) or D,exist_ok=True),open(D+'/'+p,'w').write(t))
    w('package.json',json.dumps({'name':'r','private':True,'packageManager':'npm@10.9.9','workspaces':['packages/*']})); w('.gitignore',ignore)
    names=[f'p{i}' for i in range(n)]
    lock={'name':'r','lockfileVersion':3,'requires':True,'packages':{'':{'name':'r','workspaces':['packages/*']}}}
    for x in names: lock['packages'][f'packages/{x}']={'name':x,'version':'1.0.0'}; lock['packages'][f'node_modules/{x}']={'resolved':f'packages/{x}','link':True}
    w('package-lock.json',json.dumps(lock,indent=1))
    if tool=='vx': os.makedirs(D+'/node_modules/@vzn'); os.symlink(V+'/packages/vx',D+'/node_modules/@vzn/vx'); w('.vx/workspace.ts',"import { defineWorkspace } from '@vzn/vx/config'\nexport default defineWorkspace({})\n")
    else: os.symlink(T+'/node_modules',D+'/node_modules')
    glob='**' if inputs=='all' else 'src/**'
    if tool=='turbo': w('turbo.json',json.dumps({'tasks':{'build':{**({'inputs':[glob]} if inputs!='all' else {}),**({'outputs':['dist/**']} if outputs else {}),**({} if cache else {'cache':False})}}}))
    if tool=='nx': w('nx.json',json.dumps({'neverConnectToCloud':True,'analytics':False}))
    for x in names:
        p={'name':x,'version':'1.0.0'}
        if tool=='turbo': p['scripts']={'build':command}
        w(f'packages/{x}/package.json',json.dumps(p))
        if tool=='nx': w(f'packages/{x}/project.json',json.dumps({'name':x,'targets':{'build':{'executor':'nx:run-commands','options':{'command':command,'cwd':'packages/'+x},'cache':cache,'inputs':['{projectRoot}/'+('**/*' if inputs=='all' else 'src/**/*')],**({'outputs':['{projectRoot}/dist']} if outputs else {})}}}))
        if tool=='vx': w(f'packages/{x}/vx.config.ts',"import { defineProject } from '@vzn/vx/config'\nexport default defineProject({ tasks: { build: { exec: { command: "+json.dumps(command)+" }"+(f", inputs: {{ files: ['{glob}'] }}" if cache else '')+(", outputs: { files: ['dist/**'] }" if outputs else '')+(', cache: true' if cache else '')+" } } })\n")
        for k in range(files): w(f'packages/{x}/src/{k//50}/{k}' if files>50 else f'packages/{x}/src/{k}',f'{x} {k}')
    if extra: extra(D)
    if files>50:
        pass
    sh(D,'git init -qb main; git config user.name x; git config user.email a@b.c')
    if tool=='vx': r=sh(D,f'bun {V}/packages/vx/src/bin.ts lock'); assert r.returncode==0,r.stdout[-900:]
    sh(D,'git add -A; git commit -qm i')
if __name__=='__main__': mk(sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4]),sys.argv[5] if len(sys.argv)>5 else 'src')
