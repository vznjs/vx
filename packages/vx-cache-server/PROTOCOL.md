# vx-cache protocol, v1

An HTTP API for task artifacts. `@vzn/vx-cache-server` speaks it on Bun
and on Cloudflare Workers; any server that does can take its place.
Every route sits under `/v1`: a later version gets its own prefix, and a
server may serve both.

Turbo's routes (`/v8/artifacts`), under `/v1`:

| Route                       | What it does                             |
| --------------------------- | ---------------------------------------- |
| `GET /v1/artifacts/<hash>`  | one artifact's bytes                     |
| `HEAD /v1/artifacts/<hash>` | whether it is held, and its size         |
| `PUT /v1/artifacts/<hash>`  | one artifact's bytes                     |
| `POST /v1/artifacts`        | which of many hashes are held, and sizes |
| `GET /v1/capabilities`      | the server's limits                      |

Where it differs from Turbo: a read names its scopes (§ Keys), since an
artifact lives in its branch's scope; every request names its issuer
and repository by their hashes (§ Repository), so `teamId` and `slug`
are refused; there is no events route.

## Opaque strings

The server never reads a hash or an artifact's bytes. It only stores
them and compares hashes for equality, so a client may send them
encrypted (a keyed hash for names, a cipher for bytes). A scope is its
ref, percent-encoded (§ Keys), and the server encodes the token's ref
the same way to find where a write goes.

## Repository

Every request names its repository: `vx-issuer`, the hash (§ Keys) of
the CI issuer's URL as its tokens name it, no trailing slash
(`https://token.actions.githubusercontent.com`), and `vx-repository`,
the hash of its `org/name` there, lowercased. One missing or not a hash
is `400`. A token of another repository than the one named is `403`.

A server whose `READ_ACCESS` is `public` takes a request with no token
too: it reads a repository its rules name (another is `403`) and writes
nothing (`403`, `this request reads only`). Any other server answers a
request with no token `401`.

## Tokens

A request's `Authorization: Bearer <token>` is a CI job's OIDC token
(GitHub Actions, GitLab CI): there is no other. Its signature,
`RS256`, `exp` and `aud` (the server's own origin) are checked, and the token
alone decides what it reads and where it writes, by the server's
`ALLOW` (`issuer:owner/repo:workflow` entries):

- Its issuer and repository name (`repository` on GitHub, `project_path`
  on GitLab, `org/name`, any case) are the repository it reads and writes; one `ALLOW`
  does not name is `403`, and so is a job of a workflow it does not name
  (`job_workflow_ref`, GitLab's `ci_config_ref_uri`). A repository's artifacts are never another's.
- It writes its own ref's scope: on GitHub a `pull_request` run its merge
  ref (`refs/pull/<n>/merge`), never its `head_ref`, which a fork names
  and no claim tells from the repository's own; a merge queue's (`merge_group`) run
  (`refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>`, that exact form)
  its base branch (`refs/heads/<base>`), which its code is about to
  become, else its `ref`; on GitLab its `ref_path`.
- A GitHub run of any event but `push`, `pull_request`,
  `pull_request_review`, `pull_request_review_comment`, `merge_group`,
  `schedule`, `workflow_dispatch`, `release`, `create`, `deployment` and
  `deployment_status` writes nothing (a write is
  `403`): its `ref` is the default branch while it may run a pull
  request's code (`pull_request_target`, `issue_comment`, `workflow_run`,
  `check_run`, `repository_dispatch`). Nor does a GitLab run whose `source_project_path`
  or `job_project_path` names another project, whatever its
  `pipeline_source`: a fork's merge request, and a child pipeline of one,
  runs in the parent project with the fork's branch as its `ref_path`. A
  `merge_request_event` pipeline must name its source project (GitLab 19.5+).
- A ref over 512 characters percent-encoded writes nothing (a write is
  `403`): no read could name its scope (§ Keys).

A bad token is `401`. A server with `ALLOW` empty does not start; a
Worker, which cannot refuse to, refuses every request: `401`,
`ALLOW is empty: set it to the CI workflows this server serves`. A server that
cannot fetch the issuer's keys, or reads a broken key set (none, or two
keys for one `kid`), answers `502`: the token is not refused,
so a client keeps the remote for its next request.

## Keys

An artifact lives in one scope, and a key names both: `{ scope, hash }`.
`scope` is a ref, percent-encoded as JavaScript's `encodeURIComponent`
does (`refs/heads/main` is `refs%2Fheads%2Fmain`), at most 512
characters. Any other spelling (a plain ref, another encoding of it, a
name not under `refs/`) is `400`, so one ref is one scope.
`GET` and `HEAD` name their scopes in `vx-scope`, in the order to read
them (`<scope>, <scope>`), up to `maxCheckHashes`; a check names its
scopes in its body.
`hash` is 1 to 128 hex digits. A read is exact: the server answers the scopes named and no
other, the first that holds the hash, so a client that wants its
branch's work and then main's names both. Every read names a scope.

An artifact is immutable. A server may expire one at any time: a
download after a check that held it may miss, which a client reads as a
miss.

`GET /v1/artifacts/<hash>` (as Turbo's `GET /v8/artifacts/<hash>`) with
`vx-scope: <scope>, …`: `200` with the bytes of the first scope that
holds them (`application/octet-stream`; from the first scope named,
`Cache-Control: private, max-age=31536000, immutable`: the bytes under a
key never change; from a later one, `private, no-cache`: an earlier
scope may come to hold the hash), or `404`. `HEAD` is the same with no bytes, and names
the size as `Content-Length`. Both name it as `vx-size: <bytes>` too: a
download may come chunked with no `Content-Length` (Bun.serve sends any
streamed answer so), so a body cut short can end as cleanly as a whole
one. A client holds the body to `vx-size` and reads one that ends short
as a transfer that failed (a miss, the stored bytes unblamed); bytes of
the right length it checks themselves (vx refuses an artifact whose zstd
frame, tar end or recorded key is missing) and reads one that fails as a
miss.

A `PUT` may name how long its task ran as `vx-duration-ms: <ms>`, a whole
number. The server keeps it with the artifact: a `GET` and a `HEAD` name it
back in the same header, a check as `durationMs`. vx runs a task whose
download would take longer.

`POST /v1/artifacts` (Turbo's batch query) with `{ "hashes": [<hash>,
…], "scopes": [<scope>, …] }`, the scopes in the order to read them, up
to `maxCheckHashes` lookups (hashes × scopes): `{ "<hash>": { "size":
<bytes>, "scope": <scope>, "durationMs"?: <ms> } | null, … }`, one per hash, naming the first
scope asked that holds it, which its download names. Each lookup is
exact, and its time does not grow with what a scope holds. Every
`/v1/artifacts` answer, a refusal too, names the server's limits, which
a client chunks its checks by, sending the chunks at once:

```
vx-max-check-hashes: 500
vx-max-upload-bytes: 100000000
```

`PUT /v1/artifacts/<hash>` (a token that writes, as Turbo's
`PUT /v8/artifacts/<hash>`), with `Content-Length`: the body is the
artifact's bytes, stored in the token's scope. One the scope already
holds keeps its bytes, answered before they are read. `204`, with `vx-held: 1`
when it kept the copy it had: a client whose build differs knows its own
is not there. Past `maxUploadBytes`, `413`. A client may `check` first to skip what is
held.

Downloads and uploads go one artifact at a time, many at once: there is
no batch of either (2026-10-25: "use the put and get"). A batch's
bytes pass through the server's code, which on Workers costs CPU by the
byte (a 40 MB one ran out of it), and its artifacts arrive one after
another; a `GET`'s and a `PUT`'s bytes pass untouched, in parallel.

## Limits

An operator sets each; `GET /v1/capabilities` names them:

```json
{ "maxCheckHashes": 500, "maxUploadBytes": 100000000 }
```

A client keeps to the limits the server names. It need not ask them
apart: every `/v1/artifacts` answer names them, so a client may send its
first check whole and, refused for its size (`400` past
`maxCheckHashes`, `413` past the bytes they take), send it again in
chunks of the limits its refusal names. vx does: a run the local cache
answers asks the server nothing.

## Errors

Every refusal is `{ code, message }`, `application/json`, its `message`
saying what to fix:

```json
{ "code": "forbidden", "message": "this request reads only" }
```

A JSON body without `Content-Type: application/json` is `400`; an unknown
route `404`; a route's wrong method `405` with `Allow`; `HEAD` on a `GET` route answers as `GET`, with no body; a bucket that
cannot be read or written `502` (an upload whose client left before
its body ended is `400`, and logs nothing), and a failure the server
did not expect `500`, each `message` what failed. Turbo's `teamId`
and `slug` query parameters are `400`: the token names the repository.
