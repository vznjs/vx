# What a user meets who installs vx from npm in the plain Node.js Alpine image (no Bun there), then with Bun added.
set -x; cat /etc/alpine-release; node -v; apk add --no-cache git >/dev/null; ls -l /bin/sh; ulimit -n; ulimit -Hn
mkdir /w && cd /w && git init -q; echo '{"name":"r","private":true,"workspaces":["packages/*"]}' > package.json
mkdir -p packages/a/src; echo '{"name":"a","version":"1.0.0"}' > packages/a/package.json; echo x > packages/a/src/i; echo 'node_modules
dist' > .gitignore
npm install -D @vzn/vx 2>&1 | tail -15
mkdir -p .vx; echo 'export default {}' > .vx/workspace.ts
echo "export default { name: 'a', tasks: { build: { exec: { command: 'mkdir -p dist && cp src/i dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }" > packages/a/vx.config.ts
npx vx --version; echo "exit $?"; npx vx lock; echo "exit $?"; ls node_modules/@vzn node_modules/.bin
npm install -g bun@1.4.5 2>&1 | tail -3; bun --version
npx vx --version; echo "exit $?"; npx vx lock; npx vx run build --all; echo "exit $?"; rm -rf packages/a/dist; npx vx run build --all; echo "exit $?"; cat packages/a/dist/o; npx vx info 2>&1 | head -40
