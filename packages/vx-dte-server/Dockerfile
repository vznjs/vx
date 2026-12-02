# The reference relay as a container, built from the repo root:
#   docker build -f packages/vx-dte-server/Dockerfile -t vx-dte-server .
# One bundled file: the relay and the CI token check it shares with vx's
# other servers (@vzn/vx-devtools), with jose.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /repo
COPY packages/vx-devtools/package.json packages/vx-devtools/
# jose as @vzn/vx-devtools pins it: the image names no version of its own.
RUN cd packages/vx-devtools && bun install --production --ignore-scripts
COPY packages/vx-devtools/src packages/vx-devtools/src/
COPY packages/vx-dte-server/src packages/vx-dte-server/src/
RUN mkdir -p node_modules/@vzn && ln -s ../../packages/vx-devtools node_modules/@vzn/vx-devtools \
 && bun build packages/vx-dte-server/src/bun.ts --target=bun --outfile=/out/vx-dte-server.js

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
COPY --from=build /out/vx-dte-server.js /app/
USER bun
EXPOSE 8080
# Up once it answers HTTP: a 401 or 404 is a live server; no answer, or a
# 5xx, is not. A server that refused at boot never reports healthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/v1/capabilities').catch(() => null); process.exit(r !== null && r.status < 500 ? 0 : 1)"]
ENTRYPOINT ["bun", "--no-env-file", "--no-install", "/app/vx-dte-server.js"]
