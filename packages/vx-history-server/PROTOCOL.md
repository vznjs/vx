# vx-history protocol, v1

An HTTP API for the task timings a scheduler asks for, and the flaky
record a retry asks for. It is a history,
not a log: a server keeps one row per task and ref, and folds each
report into it. `@vzn/vx-history-server` speaks it on Bun, on Cloudflare
Workers and as a Docker image; any server that does can take its place.

| Route                     | What it does                                  |
| ------------------------- | --------------------------------------------- |
| `POST /v1/timings/upload` | a run's timings and outcomes, once at its end |
| `POST /v1/timings/query`  | each task's numbers and the flaky ones        |
| `GET /v1/capabilities`    | the server's limits                           |

## Repositories and tokens

A row is keyed by the issuer (the CI issuer's URL, no trailing slash),
the repository (`org/name` there, lowercased), the ref
(`refs/heads/main`) and the task's definition hash, each stored plainly.

A request's `Authorization: Bearer <token>` is a CI job's OIDC token,
checked as `@vzn/vx-devtools` checks it (the same `ALLOW` as
vx-cache-server's): a repository, or a workflow, `ALLOW` does not name
is `403`. A token writes its own ref (`refs/heads/<branch>`; a
`pull_request` run its merge ref, `refs/pull/<n>/merge`, never its
`head_ref`; a `merge_group` run,
`refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>`, its base branch); a
GitHub run of any event but `push`, `pull_request`,
`pull_request_review`, `pull_request_review_comment`, `merge_group`,
`schedule`, `workflow_dispatch`, `release`, `create`, `deployment` and
`deployment_status` reads only, and so does a GitLab run whose `source_project_path` or `job_project_path`
names another project, or a merge request pipeline naming no source project
(GitLab before 19.5). A query names its
repository; a token of another is `403`. A server whose `READ_ACCESS`
is `public` takes a query with no token for a repository `ALLOW` names;
an upload with none is `403`.

## Upload

`POST /v1/timings/upload` (a token that writes) with
`{ "timings": [{ "hash", "durationMs", "cores"?, "rssBytes"? }] }`, up to
10 000, each task once: `204`. `hash` names the task's definition, a
string the server never reads of 1 to 512 ASCII characters, none a
space, control, `"` or `\`: each is one byte in JSON, which the body
limits count on. Each folds into its row of the token's repository and ref:

- `durationMs` and `cores`: `old × 0.7 + new × 0.3`. A median needs the
  samples and a mean never forgets; this follows a task that got slower
  within about three runs, and one outlier moves it 30%.
- `rssBytes`: `max(new, old × 0.9)`. A reservation needs the peak; the
  decay lets a task that shrank come down.
- `slowMs`, from `durationMs`: `max(new, old × 0.9)`. A deadline needs how
  slow a task gets, which the mean hides: a slow run counts at once,
  where the mean takes three runs to reach it.
- `runs`: how many reports moved the row.

A report that would not move the row (`durationMs` and `cores` within
5%, `rssBytes` between the peak and its 0.9, `durationMs` no lower than
`slowMs` × 0.9) is not written, unless the row is a day old: each write
costs, and the fold would move it under 1.5%. Nor is one
that lands in the millisecond its row was last written: a write retried
after it landed counts once.

The first report sets the row; one without `cores` or `rssBytes` keeps
the row's. A row not reported for `TIMING_DAYS` (30) is deleted.

### Outcomes

An upload may also carry `"outcomes": [{ "hash", "key", "outcome" }]`,
up to 10 000, each task and key once: every cached task the run ran.
`hash` is the task's definition, `key` its cache key (each as `hash`
above), `outcome` one of:

- `pass`, `fail`: how it ended.
- `flaky`: it passed on a retry, so the run saw it flake.

The server keeps, per repository (not per ref: a key is the same inputs
on every branch), only the task and keys that failed, each marked
failed, recovered or flaky. A pass of a failed key makes it recovered, as
after an outage. A failure of a recovered key, or a run's `flaky`, makes
it flaky. Any other pass is stored nowhere. A task is **flaky** when one of its keys
is. A key with nothing for `TIMING_DAYS` is deleted.

## Query

One request a run: `POST /v1/timings/query` with
`{ "issuer", "repository", "refs": ["refs/heads/feature", "refs/heads/main"], "hashes": [ … ] }`,
1 to 8 refs of up to 512 characters each and up to 10 000 hashes: each hash's row in the first ref
named that holds one. A hash none holds is absent. The numbers are the
scheduler's as they are, and `flaky` lists the hashes asked that are
flaky, by any ref:

```json
{
  "timings": {
    "3b0d…": { "durationMs": 4200, "cores": 1.8, "rssBytes": 310000000, "slowMs": 5100, "runs": 12 }
  },
  "flaky": ["3b0d…"]
}
```

## Limits and errors

`GET /v1/capabilities`: `{ "maxUploadTimings": 10000, "maxQueryHashes": 10000, "maxQueryRefs": 8 }`.
It takes a token as a query does; with `READ_ACCESS=public`, none.

Every `/v1/timings` answer, a refusal too, names them as
`vx-max-upload-timings`, `vx-max-query-hashes` and `vx-max-query-refs`,
so a client need not ask them apart: vx sends a run's query and upload
whole, and one refused for its size again in parts of the limit its
refusal names.
A server takes both at their limits, each hash and key 512 characters
and every ref 512: an upload body up to 17 960 100 bytes, a query's up
to 6 010 000. Past that, `413`.

Every refusal is `{ code, message }`, the message saying what to fix. A
JSON body without `Content-Type: application/json` is `400`, an unknown
route `404`, a route's wrong method `405` with `Allow`, a query
parameter `400`, a failure the server did not expect `500`, its
`message` what failed. `HEAD /v1/capabilities` answers as `GET`, with
no body.
