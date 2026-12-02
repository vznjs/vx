# vx-history-server as a container, built from the repo root:
#   docker build -f packages/vx-history-server/Dockerfile -t vx-history-server .
#   docker run -p 8080:8080 -v vx-history:/data -e ALLOW='https://token.actions.githubusercontent.com:acme/app:ci.yml' \
#     -e AUDIENCE=https://history.example.com vx-history-server
# One bundled file: the server and the CI token check it shares with
# vx's other servers (@vzn/vx-devtools), with jose.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /repo
COPY packages/vx-devtools/package.json packages/vx-devtools/
# jose as @vzn/vx-devtools pins it: the image names no version of its own.
RUN cd packages/vx-devtools && bun install --production --ignore-scripts
COPY packages/vx-devtools/src packages/vx-devtools/src/
COPY packages/vx-history-server/src packages/vx-history-server/src/
RUN mkdir -p node_modules/@vzn && ln -s ../../packages/vx-devtools node_modules/@vzn/vx-devtools \
 && bun build packages/vx-history-server/src/bun.ts --target=bun --outfile=/out/vx-history-server.js

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
COPY --from=build /out/vx-history-server.js /app/
RUN mkdir /data && chown bun /data
USER bun
VOLUME /data
EXPOSE 8080
# Up once it answers HTTP: a 401 or 404 is a live server; no answer, or a
# 5xx, is not. A server that refused at boot never reports healthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/v1/capabilities').catch(() => null); process.exit(r !== null && r.status < 500 ? 0 : 1)"]
ENTRYPOINT ["bun", "--no-env-file", "--no-install", "/app/vx-history-server.js", "--db", "/data/vx-history.sqlite"]
