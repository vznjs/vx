---
title: 'Host every vx server yourself'
date: 2026-12-16T18:50:00Z
authors:
  - vzn
tags:
  - servers
  - ci
excerpt: 'A shared cache, shared task times and Distributed task execution come from three small servers you run. One compose file starts all three, and none of them stores a password.'
---

vx needs no server. Three small servers add what one machine cannot,
and you run all three. One command starts them:

```sh
docker compose up -d
```

```ansi title="docker compose logs"
[38;2;34;197;94m✓[0m [1mvx-dte-server[0m  listening on [38;2;6;182;212mhttp://0.0.0.0:8080[0m
[38;2;34;197;94m✓[0m [1mvx-cache-server[0m  listening on [38;2;6;182;212mhttp://0.0.0.0:8080/[0m
[38;2;34;197;94m✓[0m [1mvx-history-server[0m  listening on [38;2;6;182;212mhttp://0.0.0.0:8080/[0m
```

Each server prints one green line when it is up. The full file is on
[Servers](../../docs/servers/#run-all-three-with-docker-compose).

## Three servers, three plugins

```mermaid
flowchart LR
  CI[your CI jobs] --> C[cache server]
  CI --> H[history server]
  CI --> R[relay]
  C --> B[(your bucket)]
  H --> D[(SQLite)]
```

| Server | You get | Plugin |
| --- | --- | --- |
| [cache server](../../docs/servers/cache/) | every CI machine reuses what another built | `vxCache()` |
| [history server](../../docs/servers/history/) | a fresh runner starts the longest tasks first | `vxHistory()` |
| [relay](../../docs/servers/dte/) | [Distributed task execution](../../docs/distributed-task-execution/) | `dte()` |

Skip the ones you do not need. vx still runs and caches on each machine.

## Each one runs where you already run things

| Server | Cloudflare Workers | Bun | Docker |
| --- | --- | --- | --- |
| cache server | results in R2 | any S3 bucket | any S3 bucket |
| history server | timings in D1 | a SQLite file | a SQLite file |
| relay | stores nothing | stores nothing | stores nothing |

The cache server keeps no database: one bucket holds every result.
The relay stores nothing at all, so a restart loses no run.

## No password, anywhere

Every server reads one setting, `ALLOW`: the CI workflows it serves.

```sh
ALLOW='https://token.actions.githubusercontent.com:acme/app:ci.yml'
```

A CI job proves who it is with its OIDC token, a short-lived pass that
names the repo, workflow and branch. GitHub Actions and GitLab hand
one to every job.

A pull request writes only its own branch. It can read what `main`
built, but never write where `main` reads. See
[Branch caches a server enforces](../branch-caches-a-server-enforces/).

## Your bytes stay yours

Results go to a bucket you own. A run and its workers encrypt every
message, so the relay passes what it cannot read.

See [A DTE relay that stores nothing](../relay-stores-nothing/) and
[Remote cache](../../docs/remote-cache/).

Start from [Servers](../../docs/servers/). More at
[vznjs.github.io/vx](https://vznjs.github.io/vx/).
