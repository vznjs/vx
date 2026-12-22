#!/usr/bin/env bash
# The published servers, started as the docs' Compose section says, used by the released vx with this job's own CI token.
set -uo pipefail
D=$RUNNER_TEMP/srv; mkdir -p "$D"; cd "$D"; DOC=$GITHUB_WORKSPACE/private/vx-docs/src/content/docs/docs/servers/index.mdx
awk '/^```yaml title="compose.yaml"/{p=1;next} /^```/{p=0} p' "$DOC" > compose.yaml
awk '/^```ini title=".env"/{p=1;next} /^```/{p=0} p' "$DOC" > .env
python3 - <<'P'
import re
s=open('compose.yaml').read()
s=re.sub(r'environment: \[(.*)\]',lambda m:'environment: ['+', '.join("'%s'"%x for x in m[1].split(', '))+']',s)
open('compose.yaml','w').write(s)
P
W=$GITHUB_REPOSITORY:probe-real.yml
sed -i -e "s#acme/app:ci.yml#$W#g; s#acme/app:vx-worker.yml#$W#g" -e 's#https://dte.example.com#http://localhost:8080#; s#https://cache.example.com#http://localhost:8081#; s#https://history.example.com#http://localhost:8082#' \
 -e "s#^S3_ENDPOINT=.*#S3_ENDPOINT=http://172.17.0.1:9000#; s#^S3_ACCESS_KEY_ID=.*#S3_ACCESS_KEY_ID=minioadmin#; s#^S3_SECRET_ACCESS_KEY=.*#S3_SECRET_ACCESS_KEY=minioadmin#" .env
cat .env
docker run -d --name s3 -p 9000:9090 -e COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=vx-cache -e initialBuckets=vx-cache adobe/s3mock; sleep 8; curl -s http://localhost:9000/
echo "### up"; docker compose up -d --quiet-pull 2>&1 | tail -8; sleep 12
docker compose ps; docker compose logs 2>&1 | tail -20
for p in 8080 8081 8082; do echo "-- $p"; curl -s -m5 http://localhost:$p/v1/capabilities; echo; done
curl -s http://localhost:8080/v1/sessions/$(uuidgen)/socket; echo
for i in vx-dte-server vx-cache-server vx-history-server; do docker image inspect ghcr.io/vznjs/$i --format '{{.RepoTags}} {{.Created}} {{json .Config.User}} {{json .Config.Labels}}'; docker run --rm ghcr.io/vznjs/$i --help 2>&1 | head -30; docker run --rm ghcr.io/vznjs/$i --version 2>&1 | head -3; echo "bare:"; timeout 10 docker run --rm ghcr.io/vznjs/$i 2>&1 | head -4; done
echo "### workspace"; R=$RUNNER_TEMP/ws; mkdir -p "$R"/packages/{ui,web}/src "$R/.vx"; cd "$R"
echo '{"name":"root","private":true,"workspaces":["packages/*"]}' > package.json
echo '{"name":"@demo/ui","version":"1.0.0"}' > packages/ui/package.json; echo '{"name":"@demo/web","version":"1.0.0","dependencies":{"@demo/ui":"1.0.0"}}' > packages/web/package.json
echo a > packages/ui/src/a; echo b > packages/web/src/b; printf 'node_modules\ndist\n' > .gitignore
npm add -D @vzn/vx @vzn/vx-cache @vzn/vx-ci @vzn/vx-lockfile @vzn/vx-history 2>&1 | tail -2
for p in ui web; do cat > packages/$p/vx.config.ts <<X
import { defineProject } from '@vzn/vx/config'
export default defineProject({ tasks: { build: { dependsOn: ['^build'], exec: { command: 'sleep 2; mkdir -p dist; cat src/* > dist/out' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } })
X
done
cat > .vx/workspace.ts <<X
import { defineWorkspace } from '@vzn/vx/config'
import { github } from '@vzn/vx-ci'
import { npm } from '@vzn/vx-lockfile'
import { vxCache } from '@vzn/vx-cache'
import { vxHistory } from '@vzn/vx-history'
const ci = { issuer: 'https://token.actions.githubusercontent.com', repository: '$GITHUB_REPOSITORY' }
export default defineWorkspace({ plugins: [npm(), github(), vxCache({ url: 'http://localhost:8081', ...ci }), vxHistory({ url: 'http://localhost:8082', ...ci })] })
X
git init -q; git add -A; git -c user.name=p -c user.email=p@example.com commit -qm x
npx vx --version; npx vx lock
wipe() { rm -rf .vx/cache packages/*/dist ~/.cache/vx; }
echo "### run 1"; npx vx run build --all; echo "exit $?"; wipe
echo "### run 2: a fresh machine"; npx vx run build --all; echo "exit $?"; cat packages/web/dist/out
echo "### history"; docker compose -f "$D/compose.yaml" --env-file "$D/.env" cp history:/data /tmp/h 2>&1; sqlite3 /tmp/h/vx-history.sqlite .dump 2>/dev/null | cut -c1-250 | head -20
echo "### all three replaced"; (cd "$D"; docker compose down 2>&1 | tail -3; docker compose up -d 2>&1 | tail -3; sleep 5); wipe; echo c >> packages/web/src/b; npx vx run build --all --dry; npx vx run build --all; echo "exit $?"
echo "### server away"; (cd "$D"; docker compose stop cache history 2>&1 | tail -2); wipe; npx vx run build --all; echo "exit $?"
(cd "$D"; docker compose start cache history; sleep 40; docker compose ps; docker compose logs --tail 30)
echo "### bun servers as the docs say"; cd "$D"; set -a; . ./.env; set +a
ALLOW=$CACHE_ALLOW AUDIENCE=$CACHE_AUDIENCE S3_ENDPOINT=http://localhost:9000 timeout 20 bunx @vzn/vx-cache-server --port 9081 & ALLOW=$HISTORY_ALLOW AUDIENCE=http://localhost:9082 timeout 20 bunx @vzn/vx-history-server --db vx-history.sqlite --port 9082 & ALLOW=$DTE_ALLOW AUDIENCE=http://localhost:9080 timeout 20 bunx @vzn/vx-dte-server --port 9080 &
sleep 14; for p in 9080 9081 9082; do curl -s -m5 http://localhost:$p/v1/capabilities; echo; done; wait
true
