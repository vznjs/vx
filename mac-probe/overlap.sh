cd "$(dirname "$0")"
for c in a b c; do mkdir -p /tmp/o/$c; printf "await Bun.sleep(5)\nconsole.log('log')\nexport default { tasks: { t: { exec: { command: 'true' } } } }\n" >/tmp/o/$c/vx.config.mjs; done
cat > /tmp/o/d.ts <<X
import { loadProjectConfigs } from '$GITHUB_WORKSPACE/packages/vx/src/workspace/project-loader.ts'
const r = await Promise.allSettled(['a','b','c'].map(c=>loadProjectConfigs(['/tmp/o/'+c+'/vx.config.mjs'])))
console.log(r.map(x=>x.status==='rejected'?'REJECTED '+String(x.reason).slice(0,600):'ok').join(' | '))
X
for i in 1 2 3 4 5 6 7 8; do bun /tmp/o/d.ts 2>/dev/null; done
bun overlap-e.ts 2>/dev/null
