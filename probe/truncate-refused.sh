#!/bin/bash
# truncate-refused.sh CHECKOUT: a sandboxed task cuts one of its own source files with truncate(2) and hides the refusal: vx must fail it
VX=${1:?}; W=$(mktemp -d /var/tmp/trXXXXXX); cd $W; git init -q; mkdir -p .vx packages/a/src packages/b node_modules/@vzn; ln -s $VX/packages/vx node_modules/@vzn/vx; ln -s $VX/packages/vx-sandbox node_modules/@vzn/vx-sandbox
echo "import { sandbox } from '@vzn/vx-sandbox'; export default { plugins: [sandbox()] }" > .vx/workspace.ts; echo node_modules > .gitignore
echo '{"name":"r","private":true}' > package.json; echo '{"name":"a"}' > packages/a/package.json; echo '{"name":"b"}' > packages/b/package.json; echo hello > packages/b/data.txt; echo x > packages/a/src/i
printf 'import os,sys\ntry: os.truncate("src/i", 0)\nexcept OSError as e: print(e)\n' > packages/a/src/cut.py
for op in trunc unlink; do
[ $op = trunc ] && C='python3 src/cut.py' || C='rm -f src/i; true'
cat > packages/a/vx.config.ts <<T
export default { name: 'a', tasks: { t: { exec: { command: '$C', sandbox: { allow: { read: ['src'] } } }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }
T
git add -A; git commit -qm i; bun $VX/packages/vx/src/bin.ts lock > lk 2>&1 || cat lk
echo "== $op"; bun $VX/packages/vx/src/bin.ts run t --all --output-logs full 2>&1 | grep -vE "^$|projects|time|info"; cat packages/a/src/i; done
cd /; rm -rf "${W:?}"
