# Caching

`@vzn/vx`'s cache is content-addressed, opt-in per task, and shaped to
cascade through the dependency graph the same way Turborepo's does.
This page explains _what's in the cache key_, _what triggers
invalidation_, _what's actually stored_, and _why_.

## Why caching is opt-in

A task is cached iff its `TaskConfig` sets `cache: true`, with
`outputs.files` and the task's `inputs.files`. Omit `cache` and
the task always runs; no read, no write. `inputs` stands alone: a task
is keyed on it whether it caches or not, and its dependents fold that
key.

The reasoning:

- **Defaulting caching ON with implicit globs leads to silently stale
  builds.** The first time a user forgets to revisit their config to
  add an input, the cache returns a hit for an out-of-date snapshot.
  Stale hits are the worst failure mode of a task runner — they erode
  trust in the cache itself.
- **Forcing declaration makes "what does this task read?" and "what
  does it produce?" conscious choices.** The user pays a one-time
  cost (write the globs) for a permanent gain (the cache key actually
  reflects reality).
- **The cost of a forgotten cache miss is small.** A task re-runs.
  The cost of a stale cache hit is large. Asymmetric risk justifies
  asymmetric defaults.

Turbo defaults caching ON for `outputs: []` tasks; Nx requires you to
opt _out_ via `cache: false`. We chose the strictest of the three.

## Cache key derivation

Core keys no package file: no `package.json`, lockfile or install
setting is a part of its own. A `package.json` keys a task as an input
it lists (step 11), a lockfile as a plugin's key
material (step 9), as `@vzn/vx-lockfile`'s `bun()`, `pnpm()`, `npm()` and
`yarn()` add them. Without a lockfile plugin an install moves no key, so
a JS workspace declares one (`vx init` and `@vzn/vx-migrate` write it).

The cache key for one task is a **16-hex xxHash3 digest**, seed-chained
over (in order):

1. **`CACHE_VERSION`** — the key-derivation sentinel
   (currently `'vx-cache-v58'`, in `src/cache/key-fold.ts`). Bumped when
   the key derivation or the artifact container changes, or stored bytes
   are wrong under an unchanged key. See
   [§ Bumping CACHE_VERSION](#bumping-cache_version). The **vx version**
   is folded with it, in the same seed: a release may run one command
   differently under an unchanged key (a shell's start, the env a task
   is given), so what one vx saved another never reads, and every
   upgrade misses once.
2. **`taskId`** — `${projectName}#${taskName}`. Two tasks with
   identical everything else still produce distinct keys — protects
   against e.g. `pkg-a#build` accidentally cache-hitting on a
   `pkg-b#build` entry.
3. **Task config hash** — `xxh3(JSON.stringify(hashableConfig(node.config)))`
   of the _evaluated_ task config. The projection drops only
   `exec.remote` and `exec.worker`, because they say WHERE a task runs
   and not what it does (§ What's NOT in the key). Its keys are sorted all the
   way down, so the order a config or a plugin spells them in moves no
   key; `vx lock` writes them sorted, so a run only checks. So are the
   lists that are sets: env names, input and output globs (a `!`
   subtracts in any order), `dependsOn` and the sandbox's grants, so
   reordering one replays.
   Captures:
   - `exec` block (command, env declarations, timeout, persistent,
     sandbox). Turning `exec.sandbox` on or off, or widening a grant
     (a `fix:` line applied), re-keys the task: an entry saved under one
     sandbox is never replayed under another.
   - `dependsOn` and `inputs.tasks` declarations.
   - `outputs.files`, `inputs.files`, `inputs.env`,
     `inputs.runtime` / `workspaceRuntime` declarations (the
     strings themselves; their resolved file content / env values /
     command output contribute separately).
   - `outputs.clean` as the task runs it: a task without its own takes
     the workspace's (after the `config` stage), and a workspace `false`
     folds as the task's own `false` would; `true` or unset folds
     nothing, so those keys never moved. Unfolded, the entry an unclean
     run saved, leftovers included, was hit after the clean was back on.
   - `inputs.stability.strategy` as the task runs it:
     `VX_INPUTS_STABILITY_STRATEGY`, else the task's own, else the
     workspace's, folded as the task's own would be when it differs from
     what the task declares (`'immutable'` when it declares none). Unset
     or `'immutable'` folds nothing. It decides which saves are kept:
     unfolded, an entry `'unchecked'` kept was hit after the check was
     back on, and a formatter it covered never ran. The severity is not
     folded: it fails the task, it keeps no other save.
   - `description` (because it's part of the resolved object — even
     though it has no behavioural effect; a description change isn't a
     correctness change but the cost of a re-run is low).
   - **Imported / computed values** — anything a preset or
     `process.env`-read at config-load time injected. Bun's native
     `await import()` evaluates the module and bakes those values into
     the object before we serialize.
4. **`forwardArgs`** — CLI args passed after `--`. Folded into the
   key so `vx run test -- --watch` doesn't cache-hit a previous
   `vx run test`. Scoped to the user-requested tasks only — dependsOn-
   pulled deps don't see them (their cache identity stays clean) — and
   to a command: a requested default `build` runs none and folds none.
5. **`inputs.env` resolved values** — `[name, value]` pairs
   read from host `process.env` at hash time (delimited `name\0value`
   so boundaries are unambiguous). Listed names get their current
   values, and a `*` pattern each name it matches in the run's
   environment, sorted; an unset name folds its bare name, with no `\0`, so unset
   and set-to-empty are two keys (the child tells them apart:
   `passThrough` leaves an unset name out). A name holding a NUL or
   another control character is refused at load, and a value holding
   U+FFFD at hash time (a value that is not UTF-8 reads as it, so two
   such values would key alike).
6. **`inputs.runtime` resolved output** — `[command, output]`
   pairs, where `output` is the trimmed stdout of each command run via
   `sh -c` in the **project dir** at hash time; a command with stderr
   (or a NUL in stdout) folds `\0<stdout length>\0<stdout><stderr>`,
   so bytes moved between the streams move the key.
   The runtime-output analog of step 5: the command _strings_ are in
   the resolved config (step 3), their _output_ is resolved live every
   run. Folded with the command count + each `command\0output` pair.
7. **`inputs.workspaceRuntime` resolved output** — same as step
   6 but commands run at the **workspace root**, and the pairs fold
   into a **distinct namespace** (`ws-runtime-values:`) so an identical
   `(command, output)` never aliases the project-cwd `runtime` values.
8. **Filtered upstream task cache hashes** — every upstream task's
   own cache key, filtered by `inputs.tasks` (default: all of
   them). Sorted by hash before folding so the ordering of `dependsOn`
   doesn't change the key. This is the cascade mechanism: if anything
   beneath you changes, your hash changes too. The set is `dependsOn`'s,
   never the run's selection: a dependency `--exclude-dependencies`
   keeps from running is still folded, with the key a full run would
   derive for it (nx#35234), so the flag moves no key. Its outputs are
   whatever is on disk, which nothing proves current, so a task whose
   key folds one, and everything built on it, may hit but does not
   save (`orchestrator/excluded-keys.ts`); a task with
   `inputs.tasks: []` folds none and saves as usual.
   A group (no `exec`, no `inputs`) has no key of its own: it stands for
   its definition (its resolved config, a `description` too) and its
   upstream keys, so an edit to a group moves its dependants' keys.
9. **Plugin key material** — the `{ name: value }` pairs a plugin's
   `key(task, ctx)` stage returned for this task, stored on the node as
   sorted `plugin/name` pairs and folded after the upstream keys and BEFORE the input files,
   ONLY when non-empty — so a workspace with no `key` plugin derives
   byte-identical keys to one before the stage existed (no
   `CACHE_VERSION` bump when it shipped). `vx why` names a changed pair
   as `plugin <plugin>/<name>`. Two plugins of one package (a plugin's
   name is its package's) that return one name are told apart as
   `<name>`, `<name>#2`, … in value order, so declaration order still
   keys nothing (item 1028).

   A plugin that reads a root file claims it (`VxPlugin.fingerprint`).
   `@vzn/vx-lockfile`'s `pnpm()` folds the project's own resolved
   dependency closure from `pnpm-lock.yaml` and the root package's, so
   `pnpm update foo` re-keys only the projects that depend on `foo` —
   every project when the root does, since the root's tools run from the
   root `node_modules/.bin` on every task's PATH; `bun()`, `npm()` and
   `yarn()` are the same for their lockfiles (`npm()` reads
   `npm-shrinkwrap.json` over `package-lock.json`, as npm does; `bun()`
   refuses a `bun.lockb` with no `bun.lock`, which it cannot read), and
   this repo declares `bun()`. `yarn()` also folds the root
   `package.json`'s `resolutions` and dependency ranges, which `yarn.lock`
   does not record. No package manager setting is in a key: a plugin may
   read one to read its lockfile right (pnpm's `nodeLinker`, Yarn's
   catalogs), and never claims it. The key folds the lockfile,
   never `node_modules`, so a run after a `git pull` that brought a
   lockfile change, with no install, would save a build made against the
   old packages under the new lockfile's key; each plugin refuses such a
   run, naming the package and the install that fixes it (`bun install`),
   by the record the manager leaves of its install (`@vzn/vx-lockfile`'s
   README, "The installed tree").

   The run reads each claimed root file once, before any task. A task
   in the root project may rewrite one — `pnpm install` without
   `--frozen-lockfile` updates the lockfile and the installed tree — and
   every key taken before it names the old one. So a task that may
   (unsandboxed in the root project, or granted a write over one) tells
   the run when its command ran, the run re-checks the claimed files
   then (one `stat` each, following a symlink as both reads do — an
   `lstat` missed a lockfile rewritten through a link, item 760 — the
   bytes compared for any written since the read), and once one moved
   nothing keyed on the old bytes is probed or saved for the rest of the
   run, with one status line naming the file. Every reader after such a
   task is keyed late, not up front. Without it the run after a lockfile
   rewrite restored a build made against the old install, and a save
   filed a build against the new install under the old lockfile's key,
   replayed whenever the tree went back (item 750,
   [`modules/orchestrator.md`](./modules/orchestrator.md#srcorchestratorfingerprint-watchts--has-a-task-rewritten-the-lockfile)).
   With nothing claimed, no root file is read or watched.

10. **Task platform** — the platform core placed a task naming
    `exec.platforms` on (`platform:linux-x64`), folded ONLY for such a
    task, so each platform it runs on keeps its own entry and a task
    naming none keys as before. `vx why` names it as `platform`.
11. **Input files' content hashes** — `inputs.files` resolved to
    a concrete list of project-relative paths (gitignore-aware,
    declared-outputs-excluded, nested-projects-excluded), each file
    contributing its **git blob OID** (v20). On a clean tree the OID
    comes straight from the index — the run's up-front enumeration is
    three concurrent spawns, `git ls-files -s -v -z` (every tracked
    path, its OID and its cache-state flag),
    `git status --porcelain -z -uall --ignored=matching --no-renames`
    (dirty tracked paths, the untracked files and the ignored ones) and
    `git var -l` (the clean-filter gate's config) — so deriving these hashes
    costs zero file reads and zero per-file stats. Each trusted OID's
    blob must be the size the index recorded for the file: `git
add` under a clean filter (`core.autocrlf=true`, a `text` rule)
    stores the LF blob of a CRLF file, and once the filter is gone git
    holds that stat-clean entry clean without re-reading it, so status
    and the filter gate (today's config) both let the LF blob key the
    CRLF bytes. Which paths an index distrusts is a function of its
    entries, so the verdict is kept in `blob_verdicts` by a hash of
    the index file and the pathspecs: a warm run reads the file and
    one row (the `--debug` listing and a lookup per entry cost 550 ms
    at 100,000 files). The key stands only for an index written before
    the run began and still in place after its listing, so a `git add`
    between the two cannot pair one index's verdict with the other's
    entries; any other run checks every blob. That check's own listing
    reads the index again: one written since the enumeration's stamp
    (an add rewrote a resized entry to one whose size fits) trusts no
    OID, as the enumeration does. A changed index has its recorded
    sizes read from its own bytes (a v2 or v3 index, git's default;
    `git ls-files -s -v -z --debug` for a v4, split or sparse one or a
    path not UTF-8: that listing's text parse cost ~45 ms of a cold
    9,603-task run's main thread before its first task), takes each
    still-trusted blob's size from `blob_sizes` (fixed for its OID),
    and asks `git cat-file --batch-check` for the ones not yet known,
    one per core (256 OIDs or more each), beside the listing rather
    than after it (one took 30 ms over 2,505 loose objects, four 14).
    A whole-tree run starts the check as its cache opens, beside the
    config load and graph build. The sizes it learns are
    stored while the tasks run, not before the first one (40,030 cost
    217 ms there at 9,603 tasks), in OID order by a native string sort
    (a JS comparator was 32 ms before the first task, 2026-11-07), and a
    cold cache skips the lookup.
    The check is by size,
    so a filter that keeps the size (a `filter` driver such as
    `tr a-z A-Z`), removed after an add, still leaves a blob that
    stands for other bytes: probed, the run hit the build of the
    filtered bytes. Only a read of every trusted file would catch it,
    the cost the index OIDs exist to avoid. After changing a filter,
    `git add --renormalize .` makes the index describe the worktree
    again. A
    re-listing mid-run, or a nested repository's project, spawns
    `git ls-files -s --others --exclude-standard -z .` in the project
    dir instead, and its OIDs are not trusted: those files hash by
    content. `--no-renames`, because status pairs a deleted file with a
    similar unmerged path (a conflict mid-resolve) as its rename source
    and prints only `UU <path>`: the deletion went unsaid, the file kept
    its index OID, and the run hit the output built with it.

    Ref storage is not a key input: every ref vx reads comes from a git
    command, so a repository in reftable storage (git 2.45) keys every
    task as its files-backend twin. A sha256 repository keys from its
    64-hex index OIDs, and a dirty file is hashed in-process as sha256,
    so Git 3's defaults (reftable and sha256 together) run, hit and
    select `--affected` as a sha1 repository does
    (`tests/git-reftable.unsafe.test.ts`).

    A **submodule or an embedded repository** is enumerated by its own
    git: the workspace repository lists the nested one as a single entry
    (a gitlink, or `dir/` when untracked) and none of its files, so vx
    replaces that entry with the files `git ls-files` lists inside it
    (one spawn per nested repository per run, nested ones recursively),
    and those files hash by content rather than by index OID. That holds
    for a nested repository inside a project (`vendor/lib` under a
    `**` glob — until 2026-09-27 its files never reached the key, and an
    edit there was a hit on the old output), for a project inside one,
    and for a `workspaceFiles` glob. A gitlink whose directory has no
    `.git` (a submodule never initialised, or one whose `.git` was
    removed to vendor its files, the gitlink left in the index) has no
    repository to ask and `git status` says nothing of it: its files
    are listed by a walk and hash by content, so an empty one
    folds nothing. `--affected` follows the
    same shape — git reports the nested repository as one changed path,
    every project under it is selected, and in the project holding it
    the tasks whose globs reach into it. Outside every project, a task
    is selected when its `workspaceFiles` reach into it; a `!` that
    takes it all back (`!vendor/lib/**`) selects none.

    A task with **no `cache: true`** derives a key too, from its
    `inputs` — its dependents fold it (step 8), as Turbo and Nx hash
    every task. That key is for its dependents only: the task always
    runs, and no cache, local or remote, is asked about or handed
    anything under it; its log goes to the run's own store
    (`run/<id>/<task>/log`). A lookup follows `cache`, never a key
    (`tests/uncached-no-lookup.test.ts`). One that also declares no
    `inputs` is **keyless**: no
    key can stand for what it read, so a key that folds it is this
    run's alone, and every task behind it misses and saves nothing.
    A task reading `**` with no `cache` folds its own outputs too,
    since it declared none: its key moves whenever it writes a file
    git does not ignore, so a cached dependent misses once more after
    the upstream's first run. Ignore the outputs in git, narrow its
    `inputs`, or declare the block (`tests/uncached-upstream-key.test.ts`).

    Declaring no outputs, such a task may also have **written** anywhere
    in its project, so what the run learned about that project at its
    start — the git listing and the index OIDs — is dropped once its command exits, pass or fail, and a later key
    re-lists and hashes by content. For the same reason a task after it
    in the same project (`dependsOn`, even with `tasks: []`) is never
    keyed up front by the local short-circuit or the remote prefetch.
    Without both, an uncached `gen` that copies a seed into a `build`'s
    declared `config.json` replayed seed B's build under seed A
    (turborepo#13788, item 743). A sandbox narrows the reach to its
    write grants: none reaches nothing, and a grant elsewhere in the
    workspace reaches every project, as does a declared
    `outputs.workspaceFiles`: no save marks what it wrote, and a reader
    in the project it lands in was keyed on the run-start bytes, so its
    save was withheld every run (`tests/uncached-workspace-output-key.test.ts`).
    An undeclared unsandboxed write into another project crosses a
    project boundary and is not tracked, as for a cached task's
    undeclared write (`tests/undeclared-writes.test.ts`).

    A task **with** `cache: true` may still rewrite its own inputs in
    place — a formatter declaring `outputs: []` — and a same-project
    reader after it whose key does not fold its key (`tasks: []`, or a
    filter that leaves it out, on every path) is not keyed up front
    either: its key would be taken over the bytes before the rewrite, and
    seeds A,B,B,A replayed B on the fourth run (item 750). A reader that
    folds the rewriter's key keeps its up-front probe — that key names
    the rewriter's inputs, which are what it may rewrite. A cached task
    writing a file that is neither a declared output nor its own input
    is out of contract: a hit restores only what it declared.

    A file whose name is **not valid UTF-8** (Linux allows any byte
    but `/` and NUL) cannot be opened from a string, so it cannot be
    hashed: a task whose globs select one is refused by name, and so
    is a task whose declared outputs hold one, rather than the file
    dropping out of the key or the artifact without a word
    (turborepo#9345); one found by the clean before a run or a
    restore is refused as one vx cannot clear. The task reads
    `failed (cache save failed)` (its command exited 0, with its real
    time) or `failed (output clean failed)` (its command did not run),
    never an exit the command did not return. Rename it, or exclude
    it with a negated glob.

    Your globs are a **filter over the set git reports**, so a broad
    glob never reaches a gitignored file, but one a dependency declares
    in its outputs while `inputs.tasks` leaves that dependency out: the key
    stands on its bytes alone (`orchestrator/unkeyed-outputs.ts`,
    `tests/unkeyed-output-ignored.test.ts`). An entry that names one
    outright does: a literal (`.env.local`, `gen`), or a glob whose fixed
    prefix git ignores (`dist/**`, or a `gen` whose every file it
    ignores, where it lists nothing), walked on disk under that prefix
    only (2026-10-16). Each entry answers for itself: in
    `['**', 'gen/*.ts']` the second one takes `gen/a.ts`, and `**` takes
    nothing git ignores there. Such a file is hashed from disk with the
    blob formula an untracked file gets, and is never stored or
    restored. `--affected` reflects only what git sees, so an edit to
    one never selects a task on its own (as in Nx); `vx watch` re-runs
    it on an edit there.
    A glob whose last segment matches an ignored file directly
    (`.env*` over an ignored `.env.local`, `config/*.json`) still leaves
    it out, but `vx lock` and the miss name it: `inputs leave out git-ignored
.env.local (matched by .env*)`, with the literal that folds it,
    escaped where the name has glob characters (`'cfg\[1\].local'`).
    Where git ignores the glob's folder whole (`cfg.local/*.json`), the
    run keys its files as above, so nothing is named (2026-12-03). A
    `**` glob names nothing: no file name is special to vx.
    A file a runtime probe of the
    task prints the path of (turbo()'s `.env` probe) is keyed, so the
    note does not name it. `vx lock` asks the probes at once and waits 5 s; one
    that fails or is slower costs only that note, and no probe output is
    locked.
    A **glob** matching nothing stays silent while another glob of the
    task matches a file, and so does a literal naming a path that does
    not exist, until it does. When no glob matches (a literal does not
    count) or the inputs resolve to nothing, the miss warns
    `inputs matched no files (nope/**)` (see below). An ignored
    directory named outright folds every file under it; an empty one
    folds nothing.

    A task glob is a **standard glob**: `[ab]` is a character class, as
    in `Bun.Glob`, Turbo and Nx, and a route directory is escaped:
    `app/\[id\]/**` folds `app/[id]`. Bare, `app/[id]/**` is the class
    and folds `app/i/…` and `app/d/…`, never the route; `vx lock`
    refuses it when `app/[id]` exists. When an input or output glob
    matches no files and, read as a literal path, names one that exists,
    the "matched no files" warning says so and gives the escaped spelling.

    An index OID is only trusted where git stores the worktree bytes
    **verbatim**, so the enumeration prunes it three ways:
    `git status --porcelain` drops paths whose working tree diverges;
    the `-v` flag on the same `ls-files` spawn drops `skip-worktree` /
    `assume-unchanged` entries, whose OID says nothing about what is
    (or isn't) on disk; and, once those spawns return, a clean-filter
    gate (a `git check-attr` spawn only when the gate needs one) drops paths where `ident`,
    a `filter` driver, `working-tree-encoding`
    or `core.autocrlf` can rewrite bytes between index and worktree.
    A `text` / `eol` path keeps its OID while its blob is the size of
    its file (the check above): the conversion only removes a CR.
    The gate costs nothing in a repo with no such attribute
    and no `core.autocrlf` — see "Clean filters" below. And when the
    repository's config weakens the stat `git status` judges by —
    `core.trustctime=false`, or `core.checkStat=minimal` (whole-second
    mtime and size) — no index OID is trusted at all: a same-size
    rewrite that keeps its mtime (`cp -p`, `tar -x`) reads clean to
    git, and until 2026-09-27 kept the old bytes' key. Every file
    is then hashed through the memo below, which keys on ctime and
    inode. `core.ignorecase=true` on a disk that does not fold case (a
    `.git` copied from macOS to Linux) made `git status` take a new
    `a.txt` for the tracked `A.txt`, so it entered no key; under that
    setting vx looks up `HEAD` as `head` once, and on a disk that tells
    them apart asks git again with `-c core.ignorecase=false`, as every
    later listing under the workspace does (`--affected`, watch's
    inventory, `vx lock`'s discovery and ignore checks). vx
    trusts what `git status` calls clean, so a `core.fsmonitor` that
    misses an event (a dead daemon, a network share) keeps an edited
    file's old key: a stale hit.

    Even with ctime trusted, git reads it to the second, and its racy
    rule looks at mtime alone. So a same-size rewrite that keeps an
    older mtime, made in the second the index recorded the file, also
    reads clean. So an entry whose recorded ctime, not its mtime,
    reaches the second its index was written is hashed instead
    (2026-11-04). The stamps are git's own, from the index,
    read with the blob-size check below and kept in its verdict, so a
    warm run reads one row and does no extra work.

    Every pruned path, plus untracked files, falls back to an
    in-process `HASH("blob " + len + "\0" + content)` over the
    **worktree bytes** (sha1, or sha256 in `--object-format=sha256`
    repos), memoized in `file_hashes` on `(mtime, size, ctime, ino)`.
    A file changed within `FILE_HASH_RACY_MS` (50 ms) of its stat is
    hashed but not memoised; a ctime with no sub-second part, as a
    file system that keeps whole seconds writes it (ext3, HFS+,
    FAT/exFAT, some NFS), widens that window by a second, and an even
    second by two, since FAT32 keeps even seconds; a rewrite later in
    the same stamp keeps it (`racyWindowMs`; until 2026-09-27, such a rewrite of the same size was a hit on the first bytes'
    output). Every such window compares a file's stamp, on its file
    system's clock, with a moment vx read from its own, so a run first
    measures how far the file system runs behind (one file written and
    removed in the cache dir) and widens every window by a lag past the
    kernel's tick (20 ms): a WSL2 VM drifted from the Windows host that
    stamps `/mnt/c`, a Docker Desktop bind mount or an NFS server dated an
    edit made while a command ran before the command, and the entry
    filed the edit's output under the old bytes' key (until 2026-10-16).
    That is the same value the index holds whenever no filter applies,
    so a file's contribution doesn't flip across dirty↔clean
    transitions. Folded as `(relPath, identity)` pairs, sorted for
    stability across OSes and walk orders. The identity is the OID
    prefixed by the file's git mode unless that mode is a plain
    file's: `100755:<oid>` for an executable, `120000:<oid>` for a
    symlink, the bare OID for 100644. The index gives the mode for a
    clean file, and the stat gives it for any other file (owner
    execute bit). A blob OID holds no mode, so until item 887 a
    `chmod +x`, or a symlink swapped for a file holding its target
    string, kept the key that `git status` and `--affected` saw move.
    Under `core.fileMode=false` (WSL's DrvFs) git reports no chmod, so
    there a clean file's mode comes from an lstat too, and its OID
    from the index (item 1076). The same holds under
    `core.symlinks=false`, where git checks a link out as a plain file
    holding its target: it folds as that file. By the index mode it
    folded as a link once its entry was trusted, so a commit moved the key.
    `--affected` diffs with
    `core.fileMode=true` (likewise `core.trustctime=true` and
    `core.checkStat=default` under a weakened stat), so it selects what
    the key sees. Each of these settings is read as git
    reads a boolean: `false`, `no`, `off`, the empty value or a zero
    integer (`0`, `00`) is false, and a bare key is true.

    A **symlink** folds as git folds it, the blob of its target
    _string_ (its mode-120000 index OID), and then the content behind
    it, as Nx reads a linked file where it points: a file's identity, or
    for a directory every file beneath it at any depth, tracked or not
    (`.git`, `node_modules`, `.vx/cache` and `.yarn/cache` aside, as Nx's walker skips them), a link
    among them followed in turn. The target may be in the project,
    elsewhere in the workspace or outside it, but an `inputs.files` link
    is never followed into another project. When a task its key folds
    (`dependsOn`, as `inputs.tasks` selects) declares the target there in
    its `inputs.files` or `outputs` (a generator elsewhere, in `outputs.workspaceFiles`),
    the link keys its target string alone and a linked
    directory's walk skips that project: what the task reads there
    reaches its key as that task's input keys. Otherwise the run
    refuses it (`VX_E_NESTED_INPUT`), as it refuses a glob into another
    project. A project with no build of its own keys the file a link
    shows in its default `build`, whose `**` is core's (a package
    `README.md -> ../../README.md`). A directory link there may hold
    outputs of tasks its key does not fold, so it is still refused, and
    the refusal asks for a declared `build` that takes the link back and
    names its target in `inputs.workspaceFiles`. Followed, `b/src/a -> ../../a` keyed `a`'s git-ignored
    `dist`, so `a`'s restore re-keyed `b`, which was never saved
    (2026-11-24). A link in the project to an output of the task, or of
    a task there its key folds (`www -> dist`), keys its target string
    alone too: the build writes it, and the key already holds that task.
    So does a link the outputs are spelled through (`dist -> build` under
    `outputs: ['dist/**']`): followed, each build re-keyed its own task,
    which was saved only once its output stood (2026-12-12).
    A directory those outputs fill only in part keys its other files, and
    keys as unbuilt while it holds none. Outputs at the root
    (`workspaceFiles`) count the same. An `inputs.workspaceFiles` link has no boundary and
    is followed anywhere, a root task's included (a root `README.md` linked
    into a member). Retargeting a link
    changes the key, to equal bytes too; an edit behind it changes the
    key. A dangling link, or a loop of links, keys its target string
    alone. `--affected` selects a link whose target changed (a file
    the diff names, or one under a linked directory) as a changed path of
    its project, and a target git cannot diff (outside the workspace,
    git-ignored) on every run, but a link only its target moved is no input
    of a task whose own outputs hold it (`dist -> build` under `dist/**`):
    its key reads the target string alone; `vx watch` arms each link's target and
    names the link when it changes (`linked-inputs.ts`). Nx does not
    enter a linked directory; vx does, since the task reads it. A glob
    whose static directory passes through a link (`lib/**` over
    `lib -> ../shared`) takes the link as an input: git lists a linked
    directory as the link alone, so the glob matched nothing and an
    edit behind it was a hit (2026-10-25); each brace alternative counts
    alone (`{lib,src}/**`). A plain file there (`lib` beside `lib/**`)
    is no input: only a link to a directory is. A link to a directory below
    a glob's fixed prefix (`src/**/*.ts` over `src/v -> ../shared`,
    `**/*.ts` over `lib -> ../shared`) is an input the same way whenever
    the glob could match a path under it: its name alone matched no
    pattern, and an edit behind it was a hit (2026-10-28). So is one
    in a gitignored directory an entry names (`gen/**/*.ts` over
    `gen/v -> ../shared`), which the walk on disk meets the same way.
    A `!` entry applies to the paths beneath such a link, as beneath a
    real directory, never to its name: `!src/**/*.skip` keeps
    `src/l.skip -> ../top`, as it keeps every file of a real
    `src/d.skip/`, and only a negation that takes back the whole tree
    (`!src/l.skip`, `!src/l.skip/**`) leaves the link out. Asked of the
    name, the negation dropped every file behind it, and an edit there
    was a hit (2026-11-10).

The composition is seed-chained (`xxh3(part, prevDigest)`) with a
label prefix per field, so two different field layouts can't collide.
Bun's xxHash3 reads only the low 32 bits of a seed, so `xxh3` feeds the
seed forward (`xxHash3(part, seed) ^ seed`) and the chain carries all 64
bits of state from step to step (item 682; `tests/hash-chain.test.ts`).
xxHash3 is non-cryptographic by design — cache keys need uniqueness
across honest inputs, not adversarial collision resistance.

## Cache lookup → restore

On a hit:

1. `cache.get(hash)` is **pure SQL**: the `entries` row carries the
   metadata and the captured stdout; the `output_files` rows carry the
   output fingerprints. The tar artifact is not touched by the probe
   (its existence is verified with one stat), so hit cost doesn't
   scale with artifact size.
2. If the on-disk output tree already matches the cached snapshot
   (size + mode against `output_files`, a **millisecond**-mtime check
   against this machine's stamp), extraction is skipped entirely — the outcome
   reports **up-to-date** (`restored: false`). Mode and millisecond
   mtime ride the artifact's own `.vx-meta.json` sidecar — recorded from
   a stat while packing — so the index rows carry the identical values
   whether the entry was saved locally or ingested from a remote. The
   check also requires the file's inode, ctime and mtime to equal the
   ones this machine recorded after the save or restore that last wrote
   it (`recordOutputStamps`, `output_stamps`): a restore dates the files
   it writes now (step 3), so the stamp, not the row, holds their mtime. Size,
   mode and mtime alone cannot tell two entries apart when their
   outputs carry one fixed mtime (`tar -x`, `cp -p`, `SOURCE_DATE_EPOCH`)
   and one size: a v1 → v2 → v1 round trip reported up-to-date with v2's
   bytes on disk (item 886). No task can set a ctime, and a forged mtime
   (`touch -r`) moves the ctime too. The inode proves less than it
   seems: a restore unlinks the file and renames a new one in, and ext4
   hands the new one the freed inode (measured, item 941), so ctime is
   the guard. A row with no stamp (an ingest from a remote, or a file
   that had changed when the stamp was taken) is never current: the hit
   restores and stamps. The stamp's stat does not follow a link: a link
   another process swapped into a file's place just before the stamp
   looked like its target (same size, mode and restore date) and was
   called current on every later hit (11-18). A file whose ctime has no sub-second part (a
   file system that keeps whole seconds: ext3, HFS+, FAT, some NFS) is
   not stamped while that second, widened as the racy windows are, is
   current: a same-size hand edit later in the second of vx's own write
   kept every field and read up-to-date over the wrong bytes on every
   later run. The next hit finds the bytes equal and stamps then. Until
   then the run that wrote it goes by the bytes' hash, so a dependant
   started in that second is saved; an output edited, or a folder of it
   swapped, and put back within that second (two on FAT) is not seen. The
   residual: ctime ticks on the kernel's coarse clock (4 ms at HZ=250),
   so a same-size rewrite inside the tick of vx's own write, in place or
   as a new file that took the same inode, still matches.
3. Otherwise the `outputs/<rel>` (+ `workspace-outputs/<rel>`) entries
   are extracted from the artifact (its bytes inline in the index, read
   in one snapshot with the entry's rows, or
   `<cacheDir>/<hash>.tar.zst`) **in place**: every entry is staged in
   the workspace's `.vx/tmp/` (never an output folder), and only once the
   whole archive has staged is each renamed over the file it replaces.
   A folder missing on the way (a cleaned `dist/`) is built whole there
   and renamed in once, so a reader sees it complete or not at all. It
   lands only where nothing stands: a folder made there since (a sibling
   task's `mkdir -p dist` in the same run) is filled in place, never
   replaced, as a rename over an empty folder would (its writer's next
   write failed "Directory nonexistent" until 2026-11-23,
   `tests/restore-sibling-dir.test.ts`). One
   rename per file, each across directories out of one staging
   directory, doubled a 5,000-artifact restore's kernel time. An entry
   kept as plain files, and an inline one holding only the project's
   own outputs, is copied out the same way except that a file missing
   from a folder that stands is written straight to its place (the
   archive's checksum checked first, in memory): staged and renamed one
   by one, a small inline entry cost ~4× per file. A
   file that already holds the entry's bytes (compared byte for byte, up
   to 4 MiB, an empty one too) is left in place, only its mode set: an
   empty file rewritten on every hit was too young to stamp on a
   whole-second file system, so it restored on every run. Every file the restore
   writes is dated when the run took its keys, one moment for every hit (now,
   under a dependency that ran this run), so any later edit is newer: dated each at its own write, a
   dependency restored beside its dependant came out newer, and `tsc -b` or
   make rebuilt it inside the edited package's task
   (`tests/restore-order.test.ts`). Never its saved mtime, and no file's
   mtime moves back: a saved mtime predates
   outputs written since, so a make-style dependant that keeps its
   outputs (`clean: false`, a `[ out -nt in ]` check) took a restored,
   changed upstream as older than its own output, skipped the rebuild
   and saved the other upstream's bytes under the new key (until
   2026-11-08, `tests/restore-mtime.test.ts`). A
   target on another filesystem is first copied to a temp beside it,
   every such copy before any rename, so a copy that fails (a full disk
   there) changes nothing; a file
   takes the group its directory gives new files (setgid on Linux, any
   directory on macOS), ACLs are not copied. The next run removes
   the staging a killed run left. A process reading the output tree during the
   restore never finds a declared output missing or half-written (the
   tree form's copy into a folder that stands excepted, see
   [§ Storage layout](#storage-layout)), and a
   restore that fails first (a full disk, a damaged entry) leaves the
   outputs as they were. Then the declared outputs the entry does not
   hold are removed — see
   [§ Strict output ownership](#strict-output-ownership). Only a found
   output that blocks a rename (a file where the entry needs a directory,
   or the reverse) goes before. Turbo also restores in place; Nx deletes
   and copies each file, and a reader meets a missing or short file.
4. The captured output is replayed to the live terminal via the
   logger — stdout and stderr in the order the task wrote them, both in
   the frame on vx's stdout (cli.md § Output format) — so the framed
   block looks like a fresh run.
5. The task is marked `cache-hit` (or `cache-hit-remote` when the
   `LayeredCache` hydrated from the remote layer this run);
   `durationMs` is the wallclock for the restore op, not the original
   exec time.

The cached `exitCode` is preserved. A cached non-zero exit is
impossible by construction — see [§ Cache write](#cache-write) — and
"by construction" is literal: neither `save` nor `ingest` accepts an
`exitCode` at all, so the stored value is pinned to `0` rather than
supplied. The restore path still checks it, because the column outlives
this process: a row from a hand-edited or foreign `cache.db` with a
non-zero exit classifies the hit `failed` instead of restoring a broken
build's outputs under a green run.

### Local restore tier (two-tier scheduler)

`dependsOn` is an ordering gate, so a dependent normally can't even
probe the cache until its upstream finishes running. But a
**stable-key** task's key is provably independent of any upstream's
_outputs_ — its hit/miss status is knowable up front, and restoring
it needs none of its deps' output. So on local-only runs, `run()`
performs an up-front CLASSIFY (`orchestrator/local-shortcircuit.ts`):

1. Derive every stable, cacheable, local-read task's key (reusing the
   run's `hashCache` memo, or, when nothing any key folds has moved
   since a run of the same selection, reading that run's keys back
   whole: `orchestrator/run-keys.ts`) and probe local `cache.get` **once**,
   building a `preProbed` map covering stable hits AND stable misses.
2. Confirmed hits become the **restore tier**: the scheduler makes
   them ready immediately (no dep gate, and no failed-dep→skip check —
   their key is dep-success-independent) but at LOW priority, so cache
   **misses own the worker pool and restores only backfill idle
   capacity**.
3. `execute-task` consumes `preProbed`, so the up-front probes ARE the
   probes it would have done, hoisted — no double work, and every task
   still flows through `execute()` so output is unchanged.

Stability gate (shared with remote prefetch via
`stable-keys.ts:deriveStableKeys`): a task whose input globs could
match a same-project upstream's declared `outputs.files` (compared by
literal prefix, less what its own `!` inputs take back whole; one with
undeclared writes reaches every input), whose
own `outputs.files` meet another same-project task's (it would restore
into that tree beside the producer's restore), or whose
`inputs.workspaceFiles` could reach any upstream's outputs, has a
_preliminary_ key and stays exec-tier / dep-gated. An
`outputs.workspaceFiles` producer upstream also makes a dependent's key
preliminary, whatever that dependent reads, unless it writes where no task
reads: its folder (`dist/packages/ui`) holds no project, root input,
lockfile or other task's root output, lies in none, and is no link.
A root-anchored output is
boundary-ignoring by design, so it can land inside the dependent's own
project dir, where an ordinary project-relative glob reads it. Such a
dependent is therefore in NEITHER tier — it is excluded from probe
reuse as well as from the restore tier, because `execute-task` reuses a
`preProbed` hash verbatim, so probe reuse is itself a stale-hit path
when the key is preliminary. On top of that, an `outputs.workspaceFiles`
declaration keeps every task whose project directory its static prefix
can reach out of the restore tier — edge or no edge, because a
root-anchored output can land in any project's directory — and every
transitive dependant of one with it (their up-front keys fold a
preliminary key); a glob with no literal prefix reaches every project.
Before item 584 one such declaration emptied the tier graph-wide.
`vx lock` refuses a task whose input globs can match another task's
declared outputs (no opt-out), unless git ignores those outputs
whole (and the entry does not start inside them) or the producer is a
dependency its key does not fold, whose bytes it then hashes after the
producer ran, so the clauses on declared outputs fire only for such a
dependency read or a pair the check cannot decide. An output git ignores whole is no reach either:
a key reads only what git lists, so a `**/*` reader beside a gitignored
`**/dist/**` producer keys up front, the same key before and after the
build. The same holds for a `workspaceFiles` reader over another
project's ignored output. A folder an entry names where git lists nothing
is read from disk, so its key waits: `src/gen/**` over a lone
`src/gen/o.gen.js` git ignores as `*.gen.js`. The run asks git once, beside its walk and only when a reader
reaches an output: one `git check-ignore` over each such
output's directory (`dist/`, and a fresh `__vx_probe__/dist/` for a
glob that starts with `**`), and the walk's listing must hold no file
the glob matches (a tracked output, a directory a `!` rule takes back);
anything git cannot answer keeps the key late. `gen/*` ignores what
`gen` holds, not `gen`: with a `!gen/index.ts` beside it the output is
not ignored whole, and a reader's key waits for that file, in a clone's
first run too. A root glob with no
literal directory whose one wildcard part is a name of `*` and `?`
(`*.tgz`, `**/*.tsbuildinfo`) is asked as a fresh name it matches
(`__vx_probe__.tgz`, and `__vx_probe__/__vx_probe__.tgz` under `**`), and
counts as ignored whole only when the rule git names for each is that
name pattern itself (`*.tgz`, `**/*.tgz`, or `/*.tgz` for a root-only
glob): `pkg-*.tgz` or `?.tgz` ignore some names, not every one. Any other
glob with no literal directory (`*.{js,ts}`) stays undecided, an overlap. Undeclared writes, an
`outputs.workspaceFiles` producer upstream, a rewriter the key does not
fold, and runtime probes after a writer still leave a key preliminary.
With a
remote declared the short-circuit probes the local store alone, so a
local hit still restores ahead of its dependencies and no remote GET
sits on the critical path (remote prefetch asks the remote for the
rest). It never fires with local reads off or on a local cache
that holds no artifact (`Cache.holdsNothing`: every probe would miss,
and a cold 1,090-package run started its first task ~90 ms sooner
without it), and never throws —
any error degrades to the normal lazy schedule. Measured: −6.6% on a
mixed slow-upstream/warm-downstream workload; parity on all-hit warm
runs.

### Remote prefetch (async, remote-only)

When a run is backed by a remote cache — a plugin's `cache` capability
or an injected `RunOptions.remoteCache` layer — the network latency of
every remote GET
would otherwise sit on the critical path of the task that needs it.
So before execution starts, `run()` kicks off **background prefetches**:

1. Every cacheable task's key is derived once, up front, in
   topological order (reusing the run's `hashCache` memo, so
   `execute-task`'s later `computeTaskHash` for the same task hits the
   memo — no double hashing). This derivation touches **no cache layer**
   — keys only.
2. Each **stable-key** task's remote GET is fired concurrently under a
   bounded pool (`cache.concurrency.download`). A task the run reaches first
   downloads its own beside it, within the limit once you set one. The prefetch ingests a hit
   into the _local_ cache; misses/errors degrade to `false`.
3. Execution starts immediately — the prefetches race alongside it, so
   remote latency overlaps real work instead of blocking it.
   A task that waits for its download lends its place to the next ready
   one (64 at once at most) and takes a free place again after it.
   Past a limit you set, a download waits its turn. A key no remote was
   asked for yet is asked first, so a task with nothing to download builds
   at once.
4. When `execute-task` later calls `cache.get(hash)`, the `LayeredCache`
   **awaits the already-in-flight (resolved-or-pending) prefetch** for
   that key rather than starting a fresh round-trip: **at most ONE
   remote GET per key**, whether it was served by the prefetch, the
   lazy read-through, or both.

Hard invariants of the remote prefetch:

- **Remote-only.** This entire path is gated on a `LayeredCache` being
  configured. A local-only run never prefetches; its up-front keys and
  local probes are the short-circuit's (§ Local restore tier). The
  prefetch never adds an upfront _local_ `get` / `isOutputsCurrent` /
  stat pass.
- **Stable keys only.** A task with a _preliminary_ key (§ Local
  restore tier's stability gate: undeclared writes, an
  `outputs.workspaceFiles` producer upstream, or input globs that match
  the outputs of a dependency the key does not fold) is not prefetched: its key would name the wrong
  artifact, and it resolves via the lazy read-through in `execute-task`. Instability propagates: a task that folds an
  unstable upstream is itself unstable. When in doubt, skip.
- **A lookup waits on no probe.** A task that asks for its key while
  the batch probe is out GETs it at once: waiting made a remote hit two
  round-trips (`layered-cache.test.ts` › "a get() while the batch probe
  is out GETs at once…").
- **The first pool of keys, pulled at once.** The first
  `cache.concurrency.download` stable keys in graph order are pulled as
  the batch probe is sent, not after it answers: on CI the probe took
  ~490 ms and a GET ~250 ms, so a hit's dependant waited on a GET of its
  own. A local run against a fake remote at those delays went from
  ~810 ms to ~330 ms. At most that many GETs can 404
  (`remote-prefetch.test.ts` › "pulls the first pool of keys…").
- **Kept hits, trusted at once.** What a `hasMany` says a remote holds
  is kept in the index's `remote_hits` table (shared by every worktree),
  so a later process trusts it: `vx run --dry`
  followed by `vx run` probes once in each, and the run GETs the kept
  hits before its own probe answers. Only hits are kept. A plain run
  waits on the remote for nothing; an executor that plans its machines
  (`demand`, vx-dte) plans after the batch probe answers, since a key
  with no row may still be held (2026-10-23: "We wait for remote
  before we plan. We need data to plan. We don't wait for remote without
  dte"; `remote-prefetch.test.ts` › "a kept hit is pulled before the
  probe answers…"). When a remote's batch gives no answer (Vercel's on
  main f71b377: every task then counted as left to run, and 11 of 15
  workers asked were cancelled), such a run asks that remote `has` for
  each key instead (`remoteHasEach`, `concurrency` at a time); a failed
  one leaves the run with no answer, as before. Each run still asks `hasMany` for every key the local
  store lacks, in the background, and its whole answer rewrites the
  rows it asked: new hits are added, gone ones dropped. A GET every
  remote answers with nothing drops the row too, and the task runs
  (`orchestrator-remote.test.ts` › "plan then run…", "a kept hit the
  server dropped…").
- **At most once.** The `LayeredCache` keeps an in-flight map keyed by
  hash; `prefetch` and `get` share it, and a settled `false` (remote
  miss) prevents a second lazy probe of the same dead key.
- **Provenance preserved.** A hash pulled from remote — even when a
  later `get` finds it as a now-local hit — still reports
  `source: 'remote'`, so the outcome is `cache-hit-remote`.
- **A remote-read-off policy** (`--no-cache`, `--force`, or
  `--cache-policy=remote:`) fires no prefetch. With remote writes on
  (`--force`), the same up-front keys go to one `hasMany` per remote
  the run writes but does not read and that can batch, in the
  background: no task waits for it, only each upload does. An upload
  of a key that remote holds is skipped (an entry is immutable) and is
  counted nowhere. A key the probe did not cover, or a remote with no
  `hasMany`, asks `has` for that key inside its upload job; a probe
  that fails uploads, as before.
- **No `has` before a `put`.** An entry is immutable: a remote's `put`
  of a key it holds keeps the stored bytes, and a wire that would
  overwrite checks inside (`turboCache()` asks HEAD unless a 404 or a
  batch answer this run said the key is absent; `reapi()` looks the
  action up beside its upload and keeps a stored result; Nx servers
  answer 409). A `put` told `replace` (the stored bytes did not read
  back) writes over them, or, on a wire that cannot, returns `false`
  (`vxCache()` sends nothing, as the server never replaces an artifact
  it holds, and says so once; `nxCache()` meets the 409). `ctx.cache.put` and a run's own entries send
  the `put` alone.
- **`--dry` batches too.** The plan derives every key first, then asks
  each remote with `hasMany` once, and keeps the hits for the run that
  follows; a remote without it is asked `has` per key.
- **Never fail.** Every remote path (get / put / ingest / prefetch)
  catches all errors and degrades to a cache miss. A remote 500, a
  network drop, a corrupt artifact, or a failed integrity check can
  never fail a run. A key whose remote bytes do not read back (a
  `CorruptArtifactError`, core's or a layer's own digest or signature
  check) is uploaded again after the task re-runs, held or not, with
  `replace`, so the remote heals. A remote that cannot replace it
  (`vxCache()`, `nxCache()`) keeps missing the key until it expires; the
  upload is not counted as landed, so no DTE worker is told it did.
- **Said once, and said whole.** The warning names the operation
  (`probe`, `download`, `upload`), the artifact and the layer's
  `endpoint`, with a URL's credentials, query and fragment dropped:
  `upload <hash> to <endpoint> failed: HTTP 413`. One failure class
  (the error's `code` when it has one, else its message with the hash
  taken out) is said once per run, and the repeats are counted at
  close: `2 more requests failed the same way: <cause>`, the cause's
  hash written `<hash>`.

### Remote uploads (background, during the run)

Writes go to the local cache synchronously; the **remote PUT waits for
the run to look at the inputs under the save once more**. The task's
outcome (and its dependents) never wait on upload latency. The look is
taken as the run goes (`SaveSettler`): a second after a save, and then
at most 1 % of the run, so a look that took 50 ms is followed by the next
5 s later. What passes is uploaded at once. What does not is looked at
again by the sweep once the graph is done (see below), which drops an
entry whose inputs moved: that one never reaches a remote, so another
machine cannot replay bytes its key does not name. The uploads are
drained before `cache.close()`. Sent after the last task, 24 builds of
15 MB over 40 MB/s held a CI job 9.4 s past it, against 2.1 s
(2027-01-01); 3,000 builds of one small file took as long either way. An
executor that asks for its task's upload (a DTE worker) sends it at once.
An entry packed with local writes off waits the same way, its bytes in a
temp file (`$TMPDIR/vx-upload-*`, removed once sent or dropped), not in
memory: sent at once, an entry the sweep then dropped stayed in the remote. Upload
failures are warned once per failure class and are otherwise ignored (the task
already succeeded; the only loss is the remote entry).

A stopped run (Ctrl-C, a cancelled CI job) uploads what finished before
the stop, for `run.pluginTimeout` (3 s) at most.

An upload is the outputs as the task wrote them; secret masking does
not reach file contents, so a task whose outputs embed a secret is one
to leave uncached ([security](./security.md)).

### Planning probes (`--dry`)

The planning path (`vx run --dry`) predicts hits without
side effects: against a remote cache they use a **lightweight
existence probe** — no artifact download, no local ingest. A predicted
`hit-remote` means the artifact exists remotely; the bytes move only
when a real run needs them. Locally the probe reads whether the entry's
row is there and stats the artifact, never the row itself: the whole
row, its stored stdout included, made a 200-task plan over 1 MB outputs
230 ms against 28 (min of 11, 2026-10-02).

## A current tree: when a warm hit restores nothing

A hit whose outputs are already on disk should cost a few stats, not an
extraction. Two checks decide, both against rows the cache recorded when
the tree last matched the entry (`output_files`, and since 2026-09-03
`output_dirs`):

1. **The set.** The files under the declared output globs must be exactly
   the entry's files — no strays, nothing missing — because a restore
   wipes and rewrites the declared outputs, and a stray left in place
   would be a stale file the hit silently kept. Until Wave 6 this was a
   glob walk on every hit (0.36 ms each; 365 ms of CPU on a warm
   1000-project run). Now every glob names the directory its matches
   live under (`outputDirPrefixes`): `<dir>/**` and a bare literal `<dir>`
   are that tree (a literal that names a file is recorded as a file,
   `mtime_ms` -2, and holds while a regular file stands there, its bytes
   being the per-file check's), any other glob the tree under its static
   prefix (`dist/*.js` is `dist`), and a root-anchored one (Turbo's
   `**/dist/**`) the whole project. The cache records every directory
   under each with its mtime after each save and restore; on the next
   hit, unchanged mtimes on all of them prove the set unchanged, since a
   file added or removed anywhere the glob could see bumps its parent
   directory, and a new directory bumps the recorded directory that
   contains it. The rows are taken per task and written together — one
   transaction at the first read, at prune, at stats or at close, since
   item 622; a thousand commits at run end were the whole snapshot stage
   before — and a reader in the same process flushes them first. A
   save's or restore's snapshot is taken once the directories are past
   the racy window: while the run goes, two seconds after the save or
   restore, held to the rows the process stamped then, so no statement
   makes a run's work depend on its length (the run-end walks of 8,002
   tasks held a cold run's exit ~40 ms), else at run end. A tree a
   dependant's glob adds to waits for the end, so its walk sees those
   files. By then a later task or another process may have written into
   them: the walk collects the files it passes and
   records nothing unless the files the globs take there are the entry's
   rows (item 1087), so a source file beside the outputs is no stray. A
   glob that leaves the project, a missing row set (a remote ingest
   records none), a moved directory, or more than 8,192 directories
   (`OUTPUT_DIRS_CAP`, recorded as one never-current row, `mtime_ms` -3,
   so the hit does not snapshot it again) keeps the walk — and a walk that
   proves the tree current records the directories so the following hit
   can skip it.
2. **The files.** Every recorded file's `(size, mode)` and the stamped
   `(mtime-ms, inode, ctime)` must match. This never left: the directory rule only replaces the
   enumeration, not the fingerprint.

The trade is the one every mtime-based skip accepts, already documented
for files: a deliberately forged directory mtime (`touch -r`) hides a
stray. Both directions are pinned in `tests/output-dirs.test.ts`.

## Cache policy (read/write axes)

Caching is controlled by a four-axis `CachePolicy` — **localRead**,
**localWrite**, **remoteRead**, **remoteWrite** — independent toggles,
each enforced inside the matching cache layer at construction time. The
local `Cache` gets a `{ read, write }` slice gating its task artifact
get/save and the file-hash memo's writes (never `recordRun` / `stats` / `prune` / ingest
/ key derivation); the `LayeredCache` additionally gates its own remote
read-through (`remoteRead`), upload (`remoteWrite`), and prefetch
(`remoteRead`). The orchestrator derives two booleans per task:

- `willRead = task is cached AND it is not remote-only AND it folds no keyless task AND (localRead || remoteRead)`
- `willWrite = task is cached AND it is not remote-only AND (localWrite || remoteWrite)`

A task reads the cache only when `willRead`, saves only when
`willWrite`, it folds no keyless task and no task it depends on is a
remote-only no-op (an `exec.remote: 'only'` task no remote executor took:
it ran nothing under the key a real run has), and cleans its declared outputs
before exec only when `willWrite`. That clear renames each file into
`.vx/cache/trash/` and unlinks it off the task's slot (an unlink frees
the file's blocks, 0.6 ms for one 220 KB output under a cold run's load;
a rename is 0.02 ms); on another file system it unlinks in place, and a
run first empties what a killed one left there. A keyless task runs a command and
declares no `inputs`: its key is unknown, so a task that folds it
(through `dependsOn`, directly or through a group) always misses, and
a cached one warns that it is not saved, naming the task with no
`inputs` its key folds. Remote-only is an `exec.remote: 'only'` task placed on a
remote executor: it never touches this machine's disk (no probe, no
restore, no output clean, no local save), and its result lives in the
remote executor's own store.

The CLI maps three flags to a policy (precedence: start all-on → apply
`--cache-policy` → `--no-cache` forces all off → `--force` forces both reads
off): `--no-cache` = everything off (no read, no write; outputs are
still cleaned: clearing belongs to running, not to the cache); `--force` = reads off / writes on (re-execute, outputs cleaned;
the local entry is replaced, a remote keeps the key it has); `--cache-policy=<spec>` = explicit per-layer control.
Off CI, unless a spec names the remote, `remoteWrite` starts off: a key
holds only declared inputs, so a laptop's undeclared tool or file could
replay on CI. See `docs/cli.md` § Cache control.

The setup we recommend for a shared remote: the write token only in the
default branch's CI (a protected environment), a read-only token on
laptops and in pull request jobs, and the branch's cache scope
(`github()` names it, a laptop derives it) so a PR's own writes, when its
token allows them, land apart. The token
is the boundary; the policy and the scope are the client's half
(`docs/security.md` § Cache poisoning).

One subtlety: when `localWrite` is off but `remoteWrite` is on
(`--cache-policy=local:,remote:rw`), there's no on-disk artifact for the
`LayeredCache` to read before uploading — so it packs the tar.zst bytes
(`Cache.packArtifactBytes`) and holds them in a temp file until the run
drains, as above.

## Cache write

A miss runs the task. If the final exit code is `0` and the task's
`willWrite` is true (it has `cache: true` AND at least one write axis
is on):

1. `outputs.files` (and `outputs.workspaceFiles`) are resolved
   against the project dir / workspace root.
2. The per-component input fingerprint is the one captured before the
   command ran: on a miss `describeTaskInputs` fills `captureInto` once
   (the same call yields the key re-checked below), so no second
   `computeTaskHash` runs. A cacheable task whose key no fold memo names
   is described at its key (`keyOrDescribe`): the description's key is
   the key, so the inputs are resolved and hashed once.
3. The artifact — one `stdout` entry (bounded: the first and last 8 Mi
   characters of the task's output, the dropped middle named where it was), the `outputs/<rel>` (+
   `workspace-outputs/<rel>`) entries, the `.vx-meta.json` sidecar and
   the `.vx-sum` checksum — is packed in-process (no staging dir, no subprocess) into a
   single `<hash>.tar.zst` and validated. One of at most 32 KiB
   compressed (`INLINE_MAX`, almost every artifact: a one-file `dist/`
   is a few hundred bytes) stays in memory; a larger one is written to a
   temp name.
4. One `BEGIN IMMEDIATE` SQLite transaction upserts a small artifact's
   bytes into `artifacts` (v33), or renames a large one into place and
   deletes the key's inline bytes, and upserts the `entries` row (taskId, command, exit code,
   duration, size, stdout, timestamps), the `output_files` fingerprint
   rows, and the entry's one `entry_inputs` row (`INSERT OR IGNORE`).
   Saves that reach this step in one event-loop turn share the
   transaction, each in a savepoint of its own: a refused write undoes
   only its own rows and artifact. A save alone in its turn (most of a
   cold run's) takes no savepoint: its refusal rolls the whole
   transaction back, which holds only its rows. A BEGIN and COMMIT per
   save were half the index time on a cold run's main thread (500 saves,
   81 of 164 ms, 2026-11-03).
   Concurrent readers see either no entry or a complete entry — never a
   partial one — and bytes and rows go live together: the rename waits
   for the write lock, so no other writer's rows land beside it, and a
   commit that fails takes the artifact back out (the key then misses).
   Until 2026-09-27 the rename came first, and a commit refused
   past the busy timeout left the new bytes beside the old rows: every
   later hit on the key failed the task as a corrupt artifact.
   A `--force` save of a key the index already holds replaces it: the
   doubted local entry is what `--force` repairs (a remote never replaces a
   key). A re-save (a `--force` run, a
   key dropped as corrupt, or two writers that both found it absent) first moves the previous
   artifact aside under
   a temp name and unlinks it after the commit: ext4 flushes the
   incoming file when a rename replaces one, 0.55 ms a save on the main
   thread against 0.04 (a forced 1,000-task run 4.01 s → 3.46 s,
   2026-10-02). A reader probing between the two renames misses.
   An inline save moves aside whatever file its key has, the same way
   (a rename that finds nothing on a first save, in place of a statement
   asking the index). As of every commit a key's bytes are in one place,
   and a reader takes the inline bytes first, so a file an older vx
   wrote beside them is never read and the sweep takes it. An inline save writes no file at all: no temp, no rename,
   and a crash leaves nothing behind (the bytes and the rows are one
   transaction in one database file).

**The key is re-checked before the save** (item 743). It was taken
before the command ran — at the task's start, or up front by the local
short-circuit — and the save files the outputs under it, so the inputs
must still be what it describes. Two checks, in order. The key
re-derived just before the command (`describeTaskInputs`, which the
executor seam needs anyway) must equal it; a key with no fold behind it
is that description's own, so the two are one derivation. Then each input file is
`lstat`ed once: a file whose ctime falls
after, or within `FILE_HASH_RACY_MS` before, the moment its digest was
learned — the enumeration's start for an index OID, the describe for a
hashed file — is hashed again and compared, and a file that is gone has
moved. A file written after the describe (just before the command)
has moved whatever it holds (a whole-second stamp counts as any moment
of its second, an even one of two, in both checks): an input changed and changed BACK while the
command ran matched its digest again, and its output, built from the
edit, was filed under the key and restored over the original (item
1015). That moment is read off the file system's clock (a one-byte write
to a file the run holds open, unlinked, in the cache dir, or in `.vx` where
that dir is on another disk, `fsClockNow`), not `Date.now()`: Linux
before 6.13 stamps from its coarse clock, a tick behind, which dated an
edit in the command's first tick before it. A coarse clock gives a write
in that moment's own tick the moment itself, whether an upstream's just
before or the command's just after: it is the upstream's when the
describe's stat of the file saw that ctime already, else the command's
(a tracked clean file, keyed by its index OID, is not stat'ed there).
The residual: an upstream's write, the describe and an edit by the
command all inside one tick, which a kernel since 6.13 stamps apart. A symlinked input is also followed again: the key folds the
content behind it, which an edit changes without touching the link, and
a different digest there has moved, as has a file there written during
the command, whatever it holds by the save (an edit put back). When one moved, the task's result stands but no entry is saved,
one status line names the file (``[vx] app#format: `packages/app/a.ts`
changed after its key was taken — …``), and the run forgets what it
knew about the project, as after an uncached task (§ Cache key
derivation, step 11). This covers a formatter rewriting its own input
(turborepo#10111) and a user's edit mid-run (turborepo#1146). When
another command that may write the file ran beside it, the line names
that task (`while lib#fmt ran`) and says to make one depend on the
other, or, for a server, to keep it from writing the file: vx cannot
tell its writes from the task's own (trpc's `typecheck` read the
`package.json` its sibling `build` rewrote). Under
`outputs.clean: false` the outputs it kept are dated to just before the
run: left newer than the edit, a tool that judges by mtime (`tsc -b`,
make) found itself up to date next run and saved the old bytes under
the edit's key. A hit restored after one of its inputs moved is dated
the same way (`tests/inputs-moved.test.ts`), and once the graph is done so
are the kept outputs of any task whose input moved since its key: a
dependant's command, even one killed mid-run, may have rebuilt them from the old bytes (`tsc -b` builds the projects it
references; `tests/upstream-input-moved.test.ts`). So are a dependant's,
when it ran over such a task and is not saved for it: `tsc -b` judges a
reference by its newest source, which the edit left older than the
dependant's dist. A run that saves nothing (`--cache-policy
local:r`, `--no-cache`, a failed command, or a check before the key's)
may never re-check its key, so its kept outputs are always dated so:
make leaves what a failing recipe wrote. So are the kept outputs a hit
put back after its dependency ran, when an input moved since the key. So are a task's that
`--fail-fast` or Ctrl-C killed, and an uncached task's declared outputs
it kept (`outputs.clean: false`): a cached dependant
folds its key. Dating only moves a file back: one the
command never rewrote keeps its older date, or an edit made before the
run would read as built in. A file
vx's own output goes to (`vx run build > build.log`, or on Linux
`| tee build.log`, with the log inside the task's inputs, or a
dependency's) moves every run: the line says so,
and the way out is to git-ignore the log or write it outside those
inputs. A
dependency's outputs are held the same way. The key folds a dependency's
input key, never its bytes. So a `git checkout` or `git stash` that puts
back a committed output of a dependency while its dependant runs, or a
sibling task or another process that rewrites an ignored `dist`, would
file bytes no key names. The save checks each dependency's outputs against
the stamps its save or restore left, and withholds the entry when one
moved: ``[vx] app#build: an output of lib#build changed while it ran (the
task itself, a checkout, a stash, another process): `packages/lib/dist/a.js`
— …``. One whose ctime alone moved (a chmod, a chown) is named so.
For a dependant with `exec.sandbox`, a file added beside them counts too,
when the dependency declares it: a dependant that reads all of `dist` read
it (a build run by hand, a bundler left open). One that another task of
the run may have written is that task's: a step after the build, or a
server that writes a page on its first visit. With no sandbox the
dependant itself may be there to write it (`tsc -b` writes the types of
the projects it references), so its entry is saved.
Every task
whose key folds the withheld one's saves nothing either (`ran over
app#build's outputs, …`), and an uncached task with dependants is held
the same way. Past 20,000 files looked at so, the rest of the run's saves
share one look at every output, soon after them and at the run's end: the
entries over one that moved are dropped there, and no other run and no
remote takes an entry before it. A dependant
that deletes or rewrites a dependency's output is withheld the same way,
on every run. With local writes off (`--cache-policy local:,remote:rw`, or
a cache dir vx cannot write) a dependency's fresh files are stamped in
memory, so an upload is held the same way, and so are an uncached
dependency's files once its command ends (a codegen the build reads).
A dependency restored from the remote is held the same way; it was
skipped before, and its output deleted mid-run was uploaded. So is a
dependency's output link, by its target's bytes: one repointed
(`ln -sfn`) while its dependant ran was skipped, and the dependant
replayed the other target's bytes. A dependency
whose outputs all went, or a literal one, after its command passed and
before its save (`outputs matched no files … not saved`, or `an output
the task wrote is gone`) has a key that
names files no longer there, so its dependants save nothing either; an
uncached one whose outputs went as its command ended, too. A
wildcard beside others that matched may match nothing by design, so one
emptied then is not told apart. Each output is `lstat`ed once
per dependant's save, and not again for a dependant whose command ended
before the last check found them held. So are the inputs of every task the key folds, dependencies of
dependencies too (`inputs.tasks` decides which): an editor's save or a
sibling task writing a dependency's source while its dependant runs
(documenso's `remix#build` rewrites `lib`'s `.po` files) let the
dependant build from bytes the folded key never saw, and once the edit
was undone every hit replayed that build. A save re-checks such a task
only when a command, restore or fetch that may write its project ran
since its inputs were last found unmoved, so a file is `lstat`ed a few
times a run, not once per task above it (that took a 9,603-task cold run
from 120 s to 288 s). One written since that task's key was taken (a
miss: its command's end; a hit: its key), a link whose target was, or a
file new to its globs since its listing (`cat ../lib/src/*`), withholds
the entry. A miss that saves nothing, such as an uncached task,
has no re-check of its own: any write to its inputs while it ran
withholds the entry, an edit put back by its end too (its command read
the edit), as does a file new to its globs (its command may have read
it). Its own identical rewrite of a file its glob covers counts as well,
unless it declares the file in its outputs or sets an `inputs.stability`
strategy other than `'immutable'` (`'mutable'`), which judges such a
write by its bytes:
``[vx] app#build: `packages/lib/src/a.ts`, an input of lib#build, changed
after that task's key was taken — …``, naming the run's task that may
have written it. A write in that moment's own tick is judged by its
bytes. A branch switched and switched back while the task ran (`git checkout`,
`git stash` and `git stash pop`) can leave every file as it was: where a folder the globs
reach changed and git moved `HEAD` or the stash since the key was taken, the
entry is withheld as for a new file. Inside a submodule its own `HEAD` counts. On an SMB share, whose client moves a
file's times once by itself about a second after its last writer, a source
saved just before the run is judged by its bytes for two seconds, and an
output by its bytes throughout. A write no window covers (a task writing into another project, an
editor) is found once the graph is done: one sweep `lstat`s every input
under a save this run made, each file once and all at once on the thread
pool (one at a time held the site's 9,603-task cold run's end ~105 ms,
now ~75), and drops each entry built
over one that moved, naming it. Its remote upload waited for this sweep, so
it is dropped too. The same sweep looks at the outputs under each save,
however deep: a bundler reads its dependency's `dist` and what that imports,
two and three packages down, where the save checked one. A task ordered
between, which rewrites those files in contract, moves nothing.

So is one a folder or link of which was swapped for another and put back:
the files keep their times, the folder's rename and the link's own date tell.

A run killed before that sweep (`kill -9`, a machine gone) leaves entries
nothing looked at a last time. They are marked in the store as they are
saved, and no other run takes a marked entry until its run has passed it. The
next run in the same checkout looks at what lies under them: what still holds
is passed, so a killed run's work is kept, and what moved is built again.
Another checkout builds its own.

A file
whose ctime alone moved during the command, its bytes and mtime as the
key found them (a chmod, a chown),
is withheld too, since an edit undone with its mtime put back looks the
same; its line says so (``… `app/src/a.txt`'s ctime moved while the task
ran, but not its bytes or mtime …``) and names the way out:
`inputs.stability: { strategy: 'mutable' }`. Another name for the file is
no write of it: one a command hard-links elsewhere, or one vx removes with
the outputs it clears, moves the ctime alone, and its folder's time stays
(`memo/written.ts`). A task
left remote (`--cache-download=none`) is held to the same checks: a moved
key still lets a local consumer fetch its outputs, but the fetch saves
no entry; an earlier vx saved them under the old key. A task
that rewrites its own input to the SAME bytes (`sed -i` always writes)
is not saved either: its write cannot be told from an edit reverted
mid-run, so it pays a re-run each time rather than risk a stale entry.
The status line names the ways out: a file the task generates
(TanStack Router's committed `routeTree.gen.ts`, rewritten by every
build) is declared as an output; for a file the key read, also
`inputs.stability: { strategy: 'mutable' }` below, the one a task that
rewrites its sources in place takes (a formatter cannot declare them as
outputs: vx deletes outputs before a run, and `vx lock` refuses an
output entry that takes back an input entry whole). That holds on CI too: a
task of the same project running alongside can change an input and put
it back. A task that rewrites its own input to identical bytes (tsdown's
`package.json`) sets `inputs.stability: { strategy: 'mutable' }`, and a write
during its command is then judged by its bytes, as an earlier write is;
different bytes still withhold the entry, and so does a write made while
another command that may write the file ran (`command-windows.ts`: one
in the same project, or one with a write grant elsewhere in the
workspace), named on the line as `while <task> ran`. `VX_INPUTS_STABILITY_STRATEGY=mutable`
makes that the default (2026-10-12); `'unchecked'` skips the
check, and `severity: 'error'` fails the task instead of warning
(`docs/schema.md`). A file ADDED under an
input glob since the listing the key filtered (`addedInput`) withholds
the save the same way, named on the same line: the listing's
directories a glob reaches are `lstat`ed, one whose ctime moved since
the listing is read, and a new name the declaration matches (or an
unlisted directory) is asked of git, which alone knows what is ignored (a new folder with a `!` rule in it
is listed, not skipped);
a literal input absent then and present now is asked too, and so is
a new link to a directory a glob may match below. A directory that
held no listed file (empty, or only ignored files), or a glob's folder
absent at the key, is seen too: each unlisted directory a glob reaches
is walked for a moved ctime (up to 1,000 directories per walk; past
that, it counts as moved), so a task that writes into an unlisted
directory a glob reaches (an excluded `!src/gen/**`, an ignored one)
asks git on each miss that saves. A folder of another project (a
`workspaceFiles` list like `packages/*/package.json`) is looked at once
for every task with the same list, and again only after a command that may
write there (`SharedLooks`), for a task's own inputs and its dependencies'
alike; what any other writer added before a save is
found at the run's end, which drops that entry. Cost: one `lstat` per input, a `readdir` per reached
directory and the walk of unlisted ones on a miss that saves, and a
`git ls-files` only when a candidate turned up; a hit runs no command
and checks nothing. The same look runs just before a miss's first
attempt: a file added while the task waited for its turn and removed
before its save was read by the command and gone from the save's look,
and the entry was filed under the key without it. Its dependants in the
run withhold theirs, as after any moved input. An uncached task takes the
same look for its cached dependants, which fold its key, and a dependant
about to run takes it for each task whose inputs its key folds: a hit,
a no-op, or one that ran. That look reads only the
listed directories that moved, one `lstat` each when none did: the full
look there cost a cold run of 400 misses 8%. So it walks no unlisted
directory, and a file that comes and goes in an empty or ignored-only
one while the task waits is still unseen without a sandbox.
The line for a file that appeared (added, or a literal input absent
before) does not say to declare it an output: vx deletes an uncommitted
output before each run, so a snapshot vitest writes on its first run
(`src/__snapshots__/*.snap`) was written anew every run and a changed
value passed. It says to commit a file the task checks against, or to
exclude a generated one from the inputs (`'!src/gen.ts'`) and then
declare it in outputs. A committed test snapshot the task rewrote
(`jest -u`; a path under `__snapshots__/` or ending `.snap`) gets the
same word, commit it, never outputs or `'mutable'`.
A sandboxed task none of whose write grants reach the file (a glob by
its whole directory) could not have written it, so its line gives no
outputs or `'mutable'` advice: it says another process changed the file
during the run (an editor, a checkout) and that the next run runs on it.
A file listed but gone before the key hashes it (an upstream that
deletes a file its dependant's globs match) is keyed as absent, not
read: the dependant failed as `internal error … ENOENT` on every run
in earlier versions. Absent stays unmoved while it stays gone. So is a
declared path under a parent that is now a file (`conf/b.txt` with
`conf` a file, a tracked directory replaced by a file): its `lstat`
answers ENOTDIR, which failed the key as an internal error until
2026-11-10.
Its dependants whose keys fold its key save nothing either,
transitively: that key does not name the bytes they built from (`[vx] app#use: ran
over app#gen's outputs, which its key no longer describes — …`). Until
2026-09-27 they saved, and once the input was put back they hit
the edit's output.
A claimed root file a task rewrote since the run read it (§ Cache key
derivation, step 9) withholds the save the same way, and no key
taken before it is probed or restored: a hit the up-front probe found
goes back to the scheduler and runs once its deps are done. Earlier,
that hit restored the old install's bytes. One rewritten by a writer
outside the run (`bun install` in another terminal) is caught at the
run's end: every entry the run saved is dropped, since any command may
have read the new install. So is a file the lockfile names but does not
pin (a patch) edited and installed during the run, and a lockfile put
back by a switch of branch and back, with an install between. A switch
and back, or a stash, while a task that declares an `inputs.runtime` or
`workspaceRuntime` command ran drops that task's entry too: the command
answers as before, and the build may have run another version.

A miss that ran here and saves **nothing** — it failed, the cache
policy writes nothing (`--cache-policy=local:r,remote:r`), it built on a
dependency `--exclude-dependencies` left out — runs the same input re-check and, when an input
moved, forgets the project as above; otherwise its declared outputs are
resolved and marked in the git snapshot exactly as a save marks them.
Before item 750 only a save marked them, so a same-run reader keyed
from the snapshot's index OID for an output (or for an input the task
rewrote) restored the bytes from before the command.

An input set that resolves to **nothing** is said on the run's
status line. `inputs matched no files (lib/**)` — the key would
not change when the source does — is said on every miss of a cacheable
task, right after `describeTaskInputs` and before the command, whether
or not it saves, and once per new key of an uncached task with inputs
run on this machine, servers aside (they decide `--affected`, watch and
`vx why` for it). It is said too when every wildcard glob matched nothing
and only literal files did (`scr/**` beside `package.json`), naming the wildcard globs.
One entry whose path is on disk only in the other Unicode form (`café`
typed composed, the file decomposed, as macOS names files) is said
alone beside inputs that matched: it keyed nothing, so an edit of that
file was a hit.

**A literal output is required, and a task writes at least one**
(`orchestrator/attempt-outputs.ts`, `missingOutputs`). Once the command
exits 0, each positive literal path of `outputs.files` and
`outputs.workspaceFiles` (`dist/index.js`, `public/uploads`) must name a
path that no `!` entry takes back; a directory satisfies itself. A
wildcard (`dist/**`, `.next/**`, `dist/index.{js,d.ts}`) may match nothing
beside one that matched: a shared list such as Turbo's
`["dist/**", ".next/**"]` fits every package. One whose brackets, read as
typed, name a path on disk (`app/[id]/out.js`) is no such list: it fails,
and the line gives `app/\[id\]/out.js`. A task whose outputs
matched nothing at all fails, naming every one (an empty `dist/` does not
satisfy `dist/**`, since the clean keeps that root). Either failure holds
cached or not, and nothing is saved, said as a warning like the run's
others (stderr, outside the task's frame, kept by `vx last`): `[vx]
app#build: outputs matched no files (dist/index.js) — the command exited 0
but never wrote it, so the task fails and nothing is cached: write it, or
fix the pattern`. The line names the likely cause when it applies: a
sandboxed task with no `exec.sandbox.allow.write`, whose writes never
reached disk, a sandboxed task with no read of its project's folder
(`tsc -b` granted only `tsconfig.json` listed no source), or, when no output's folder exists either, an output written only
sometimes (Nx and Turbo cache whichever outputs exist; a test target's
`coverage/` written only with coverage on cannot be declared here). A failed task is retried as any failure is.
A remote executor checks the outputs where they landed, by the same
rule, and names what matched nothing (`ExecuteResult.outputsMissing`;
`@vzn/vx-dte`'s workers and `@vzn/vx-reapi` do): the task fails the same
way. Outputs a
remote executor that does not, or a deferred download
(`--cache-download=none`), lands elsewhere are not checked here.
Outputs that matched nothing by the save (that executor or a deferred
fetch landed none, or the folder was deleted or emptied as the task
ended) are not saved: `the result stands, but is not saved`, so no later
hit restores nothing (`tests/execute-task.test.ts`,
`tests/deferred-output-empty.test.ts`, `tests/output-gone-before-save.test.ts`).
Nor is a run whose literal output, there when the command ended, is gone
by the save: a hit would restore the others without it.
`outputs.files: []` declares no output and checks nothing.
A wildcard whose folder is on disk only in the other Unicode form
(`café/**` typed composed over a decomposed folder) is said beside
outputs that matched: the save holds none of its files.

**A tool's own state file is the tool's.** A git-ignored file that is
neither input nor output (`tsc -b`'s `tsconfig.tsbuildinfo`) survives the
clean and no hit restores it; vx does not watch it and withholds no save
over it. Declare it in `outputs.files` to have it cleaned, saved and
restored with the outputs.

**The outputs are what exists when the task's command exits.** The run
waits for the command's own process, not for everything it started — a
backgrounded grandchild that still holds the output pipe does not hold
the run (`tests/runner.test.ts`) — and the save resolves the output
globs at once. A descendant the command detached (`setsid … &`, a
daemon) that writes after that is not in the artifact: the entry saves
what was there, often nothing (with the `outputs matched no
files` line), and the next hit's restore removes what the
descendant wrote and restores the saved entry in its place (upstream
survey, turborepo#12786). vx does not wait for it and cannot see it: a
process that left the task's session is outside the process group vx
tracks and signals ([kill-tree](./modules/exec.md#srcexeckill-treets--a-task-dies-with-everything-it-forked)). So a command
finishes writing its outputs before it exits — `wait` for what it
backgrounds, or do not detach it.

If the task exits non-zero, **nothing is cached.** This is deliberate:

- Caching a failure prevents retry flows. The next run gets the same
  failure even after the user fixes the underlying cause (the inputs
  haven't changed, so the cache key matches).
- Failures should be transient by default — flaky tests, network
  blips, transient resource exhaustion shouldn't bake into the cache.

Failed-task stdout / stderr still reach the user via the live stream
and the framed failure block replayed at run end. The `runs` table
records the failure (status + exit code) for analytics.

## Strict output ownership

Declared `outputs.files` are wiped in two distinct places:

- **Before exec on a cache miss.** A leftover `dist/old.js` from a
  prior build can't survive into a fresh build that doesn't rewrite
  it.
- **After restore on a cache hit.** The post-restore tree is the
  cached snapshot byte-for-byte: the restore renames the entry's files
  over the ones it finds, then removes what the entry does not hold.
  Each output directory with a recorded mode (`dirModes`) gets it whether
  the restore made it or found it standing with another, and a mode that
  differs makes the tree stale (2026-11-07: a branch switch A → B → A
  left B's 0755 on A's `chmod 700 dist/keys`). One with none was left
  at least 0755, so a standing one narrower than that is given 0755
  minus the umask, and is stale too (2026-11-10: B's `chmod 555 dist/s`
  stayed after a hit of A, which left it 0755).
  Hand-edits to output files don't persist through a cache replay. When
  the hit's own check walked the output globs to find the tree stale,
  the removal uses that walk's list instead of walking again.

Both use the same helpers (`cleanOutputs`, `cleanOutputPaths` in
`src/cache/inputs.ts`) with the same boundary rules, and vx's own paths stay off the wipe
whatever the glob: the project root's `.git`, `.vx` and `vx.lock.json`, and
for `outputs.workspaceFiles` every project's `vx.lock.json` (`OUTPUT_NEVER`;
a build's own `dist/.git` or `dist/sub/vx.lock.json` is an output like any other;
`.vx` holds the workspace config and the lock, which a clean deleted and a
hit restored stale while `.vx/cache` alone was listed). `node_modules` is
off it too unless a glob names it (`node_modules/**`, an install task's
legitimate output) or sits under the glob's own literal directory: a
build's own, Nitro's `.output/server/node_modules/**` under `.output/**`
or Next standalone's under `.next/standalone/**`, is saved, restored and
cleaned like the rest (until 2026-11-12 the save dropped it, and a hit
restored a server missing its imports); a project's installed one, reached
only by a wildcard (`**/*.js`), never is. A `workspaceFiles` glob owns those under its
literal directory too (`dist/apps/web/**`), unless a project lies at or
below that directory: `packages/web/**/*.js` would clean installed packages
(until v57 it owned none, and a hit restored a server without its packages).
Until 2026-09-27 `**/*.js` cleaned every
installed `.js`, and a `workspaceFiles` output glob reached even `.git`.
No clean deletes a file git tracks (2026-10-14). Under an output
glob it is still an output: the task may rewrite it (TanStack Router's
committed `routeTree.gen.ts`), the artifact saves the bytes the run left,
and a restore writes them. It is also in the task's key, even under its
own output glob and when no `inputs.files` glob reaches it (`dist/LICENSE`
under `dist/**` with inputs `src/**`; until 2026-10-28 that one was left
out, and a hit wrote the old bytes over a committed edit, as
turborepo#14831 fixed in Turbo) or a `!` entry takes it back (`**`,
`!dist/**`; until 2026-11-10 the negation dropped it too), so an edit
moves the key and the saved bytes follow from it; the task's rewrite is no input that moved mid-run.
Where no input glob names it, the key folds what the command starts from
while the bytes on disk are a task's own, and its bytes otherwise
(2026-11-23): a build that writes a timestamped `dist/index.js.map` over
the committed one moved its own next key by its bytes and never hit. The
start is the version git holds (its index OID). For a file a user had
edited before the run, and for one git checks out with other bytes than
it holds (Git LFS, `core.autocrlf true`), it is the bytes the command
found, kept as a copy (until v58 the next run started from the task's own
result, so a command that appends added to it again on every run). A
miss so keyed first writes the start back, dated before every input as
`make` judges by file times, so the entry under that key is what those
inputs make. A staged or committed edit still moves the key, and a hand
edit keys by its bytes and is never written back.
A save after the key was taken is kept too, and the result is not saved: vx
looks at these files once more as the command is about to start, since
building its sandbox takes up to half a second.
Whose bytes they are, a run or a restore notes for each such file it
wrote (`.vx/cache/committed/`: inode, ctime and a hash of the bytes, so
`git stash pop`, a `touch` or a copied checkout changes nothing). On a
disk that keeps whole seconds the bytes decide each time: a save later in
that second keeps the ctime. An
output stamp under an entry whose inputs name git's version proves it
too. The notes describe the checkout, so `vx cache clean` leaves them.
One an input glob names (`src/**` over its `routeTree.gen.ts`) keys by
its bytes.
A run that removes one (`rm dist/tracked.txt`) saves nothing: no hit
could replay the removal, since its restore leaves the file too, so the
tree a hit left (a fresh CI checkout's) held a file the run took away,
and every warm run restored again (until 2026-11-11). With the file gone
the key moves, and the next run saves as usual. The clean before the run
lists the committed files it leaves; after a passing run, one lstat each
says whether one is gone (none, and no stat, for outputs git tracks
nothing under). Under `outputs.clean: false` the first attempt cleans
nothing, so no list is taken: that opt-out keeps this gap. It cleans all
the same when what lies there is not one run's whole build: part is gone,
or a file is a later task's and no entry holds it
(`tests/kept-shared-dist.test.ts`). A task that is not cached is not judged
by an entry of when it was. Of a command that was stopped, crashed
or killed half way, only what it wrote is set aside (the same inputs go on
from a stopped one). A file the next passing command leaves out goes back:
its tool had recorded it as made. Where an input is gone, or holds what an
earlier run read, the command runs once more from clean outputs instead
(`tests/kept-shared-lost.test.ts`,
`tests/kept-stopped-recorded.test.ts`).

A vx killed while a later task writes there (`kill -9`, a second Ctrl-C)
leaves the first task's pages whole. One with more before or after its own
bytes (a banner) is cut back to them, and the later task's files go. Where a
page holds anything else, or a third task had written it, the outputs start
clean.

After a stop, a folder that moved with no new page in it lost one, and the
outputs start clean. Not where another task writes into that folder too, or
files that are not this task's lie there.

A committed file under `outputs.workspaceFiles` is keyed the same way, by
its index OID beside the task's inputs, and `--affected` selects the task
for an edit to one: left out until v57, a hit wrote the saved bytes over
a newer commit or a hand edit. Until 2026-10-14 the
clean deleted a committed file under an output, and a reader with no edge
to its producer failed naming only the file (vueuse's
`metadata/index.json`). Untracked files under the glob are cleaned as
before. Paths compare as
git compares them: case-folded under `core.ignorecase` where the disk
folds case too (macOS), and a
file inside a submodule counts as committed (for a project in one, a
file the submodule's own git tracks). A file under a committed file
later replaced by a folder (`dist` committed, now `dist/out.js`) does
not: it is cleaned and saved like any untracked output. A file past a committed
symbolic link (`dist -> real`) does not: git tracks none through one, so
it is asked by its target's name (`real/x`), by the clean before a run
and by a hit's restore alike. A result holding such a file is not
saved: no key names it, so a hit would write the saved bytes over a newer
commit of it. Declare the outputs at the link's target to cache it.
Workspace outputs take the same rules, and a path an output `!` entry
takes back is off the wipe, the artifact and the restore alike.
Skipped when:

- `outputs.files` is empty (nothing declared as output).
- `outputs.clean` is `false` (on the task, else the workspace's
  `outputs.clean`): the command sees last run's outputs (tsc's
  `.tsbuildinfo`). You opt out of the clean-tree guarantee: the save
  stores every file the outputs match after the run, so a leftover from
  an older build is cached and restored everywhere. When part of what
  the last run left is gone (`dist/` deleted, `.tsbuildinfo` still
  there), the rest is cleaned too, or the tool would write only half a
  build. A retry cleans as usual; a hit's restore still removes what its
  entry does not hold.

A committed output the task rewrites starts from what git holds, as on a
clean checkout: a command that appends to it (`cat x >> out/log`) writes the
same file every run, cached, uncached or under `--no-cache`. After you delete
all of them (`rm -rf dist`) the command starts from nothing; with `clean: false`
they come back first where a state file left beside them calls them built. One
you delete together with its source stays gone until that source is back.

An edit of your own is never written over: the next runs start from it too. Two saves land
where vx cannot tell yours from the command's, and what vx writes over is
then kept under `.vx/cache/committed/replaced/`, and a line names it once a
run shows that the command leaves the file alone:

- In a file the task's last pass left alone, while its command ran. The
  next run starts from git's version again, or a hit lays its own.
- While an attempt that failed ran. The retry starts from the file as the
  first attempt found it. Where the last pass left the file alone, your
  edit is put back after the retry instead, and that result is not saved.

A save in the moment before the command starts stays where it is: the
command starts from it, and that result is not saved.

A save or a `git pull` while the task waits its turn stays too. Where the
cache holds the task's result, the task runs instead: that result was made
beside the older file.

A line saved in a file the command itself writes, while it runs or while an
attempt that a retry follows fails, is not told
from its work, and the next build writes over it. So the last versions
that vx wrote over of each such file are kept under
`.vx/cache/committed/overwritten/`: look there for a lost line. It keeps up to
200 versions, 1 MB of a file, or five where the task writes over 20 committed files.

A line saved in the instant vx lays such a file, before a rebuild or a retry, stays in
the file: vx looks at the file it takes away, and puts back one it had not seen.

After a run that was killed (`kill -9`, out of memory), what such a file held is kept under
`.vx/cache/committed/replaced/`, and the next run names it.

When git puts a committed output back while its command runs
(`git checkout dist`, a stash or a reset in another terminal), the result is
not saved: git's version is not what these sources make. Git's index tells
which files git wrote. A `git status` or `git add`, by the command or beside
it, is told apart by when git held its index's lock. Where the system does not
tell vx each change of the index (macOS), a command that stages its own output
is saved once git came after the file twice in a row for one key.

Git may also bring another version while the command runs (a branch switch, a
pull) and the command writes on top of it. That result is not saved, and the
next build starts from the file as it lies. The same goes for a page git lays
after the command wrote, also while git is still writing other files.

A directory of this user's that withholds its own write (a task's
`chmod 555 dist/ro`, which a hit restores too) gets owner write for the
clean's remove, as a restore's write into it does; the subdirectories the
clean empties in it go too. Before a restore it gets its mode back after.
Before the command runs it stays writable: a glob's root stays (`dist`
for `dist/**`), and given back a task's `chmod 555 dist` it refused the
command's own write, so the task never missed again. One the task left
unlistable (`chmod 000 dist/s`) is listed the same way for a clean or a
restore; a save cannot store what it cannot read, so it fails the task
with `cannot list declared output directory dist/s: EACCES — …`, and the
next run's clean still clears it.
A declared output the process cannot remove even so (a `dist/` another
user wrote, a read-only checkout) fails the task with `cannot remove
declared output <path>: EACCES — …`, and a restore that cannot write
into such a directory with `restore of <hash> into <dir> could not write its outputs
(EACCES: …)`: the environment's failure, reported plainly, never as an
internal error or a corrupt artifact. A restore stages in the
workspace's `.vx/tmp/`, so a read-only checkout with writable output
volumes needs `.vx/tmp/` writable too (a mount or volume of its own);
where it is not, the restore fails with `could not stage its outputs:
restores stage in <root>/.vx/tmp, which is not writable (EROFS: …)`,
naming that path, not the outputs.

Why so strict? Turbo and Nx restore additively — files from a prior
state can survive. We've seen this cause:

- Wrong test runs (a deleted-but-resurrected snapshot file from a
  cache miss survives a hit and now your test passes against the
  wrong baseline).
- Wrong shipped artifacts (a deleted source-mapped file from a prior
  build sits in `dist/` alongside the new bundle).

The strict-ownership behavior makes the project dir post-run a pure
function of the cache key.

### Additive outputs: two tasks, one tree, an edge between them

Two cached tasks whose declared outputs overlap are refused at graph
build: any path both could write counts, so `build/{a,b}.js` meets
`build/*.js`, and `out/**` meets a glob for each `.d.ts` one level down
at `out/types/x.d.ts`. By default that holds even when one depends on the other: the
workspace rule `run.rules.exclusiveOutputs` (on unless set to `false` in
`.vx/workspace.ts`) keeps one path to one task, and its refusal says
how to turn it off. The shape below is correct, only slower: a stamp
before every run, a diff after, and a clean by rows. Give each task its
own output path where you can (`dist-individual` beside `dist`).

With the rule off, an edge fixes the order, and the dependant is
**additive** (item 588): twenty's
`build` fills `dist` and `build:individual` depends on it and writes
`dist/individual`; strapi's `build:types` runs `tsc` into the same
`dist` as `build`. For the dependant:

- its **own output set** is what its run added or changed under its
  declared outputs — the outputs are stamped (size, mtime, inode, ctime) before the
  run and diffed after, the same proof a hit's "already current" check
  trusts — and only that set is saved, with the empty folders its run
  made; `outputs.workspaceFiles` are
  stamped the same way (earlier, its miss cleaned them by glob, deleting
  a same-tree upstream's root-anchored files before it read them);
- a file it **found and left alone** is its own too when a save or
  restore of this task left it exactly so (a row of one of its entries,
  current by the same proof): an incremental emitter (`tsc`, `cmp || cp`)
  rewrites only what changed, and its entry held only those, so a hit
  over a wiped tree restored without the rest. So is a found,
  uncommitted file no upstream it adds to holds (a hit's entry, or the
  outputs of one with no entry, such as an uncached one): an earlier run
  left it unsaved
  (`--no-cache`, a distributed landing), and a hit of a key that does
  not hold it takes it away. A found file both it and an upstream that
  ran here left alone, which no entry of that upstream holds, could be
  either's: the run is not saved, and says so, until the file goes (an
  uncached upstream that rewrites only what changed keeps its dependant
  unsaved; cache it). So is a found file it left alone that the
  outputs of a task adding to its own tree name, when no entry of that
  task holds it: its own, from a run whose rows the store lost, or that
  task's (an uncached one is taken at its globs);
- a run that **removes** a file it found (a bundler deleting the
  upstream's intermediate) saves nothing: an artifact holds what a run
  wrote, never what it took away, and the upstream's restore puts the
  file back, so the dependant runs again on every warm run. So does one
  that removes an empty folder it found, or changes a folder's rights
  (`chmod 700 dist/keys`) and writes nothing in it. A file of
  its own that another of its entries left as it lies (its command
  cleaning an earlier key's file) is the exception: a hit takes it away
  too, so that run is saved. Any
  task that removes a committed file under its outputs saves nothing
  the same way (Strict output ownership). Each says so in a `[vx]`
  warning, and `vx why` repeats it;
- before a **retry**, what the failed attempt added is removed (an empty
  folder too, or `cp -r src dist/pub` lands one folder deeper) and what
  it changed or removed is put back, folders and their rights too, so each attempt starts from the same
  files and a pass is saved. A link it made in a folder's place goes
  first, and one it repointed leads where it did: no page is laid
  through it, over a source it leads to;
- before a **run**, what earlier runs left under its outputs is removed,
  empty folders too, and what the tasks before it hold stays (`outputs.clean: false` keeps
  both, except its own rows when its upstream's clean or restore took files
  away, or its tool's record would name files that are gone). With
  `--exclude-dependencies` vx does not know what a skipped dependency
  holds: the old files stay, nothing is saved, and vx says so;
- before a task **between the two** runs (`test` after `build`, `types`
  after `test`), what the dependant's entries left goes, also when the
  dependant is not in the run: `test` sees what `build` made. An uncached
  dependant, or one under `--no-cache`, notes what it added on this machine,
  and that goes where it lies as noted, before its own next run or hit too. A page the next commit is to hold stays;
- before a **restore** it cleans by recorded rows, never by glob
  (its rows only, pruning emptied directories only
  inside its declared trees, so a sibling's fresh directory stays); a
  restore also removes a file another of its entries holds and this one
  does not, where it lies as that entry left it: its own from an earlier
  key, which no run of this key writes;
- its "already current" check requires its rows present and current, and
  no file another of its entries left as that entry left it (a restore
  takes that file away), and ignores everything else under the glob;
- it is **never restore-tier**: it restores or runs after its upstream,
  by the edge.

An upstream with `outputs.clean: false` keeps its own files and a cached
dependant's. What only an uncached dependant's globs name goes before the
upstream runs, so its entry never holds that task's files. A file it cannot
place starts it clean.

A file that a later task made, one that starts clean, goes too once the command
or the scripts of either changed: a file may have moved from one to the other,
and the upstream's tool may leave one that is up to date. The task it belongs
to makes it again.

A task that finds a file no entry or note places is not saved until the
folder is deleted: after `vx cache clean`, say, with the folder kept. Files
it once knew as another's stay so, in a copied checkout too.

Nor is a task saved that is built on such a folder: it may have read an old
page. A task made two starts that doubt too, cached or not.

So does a new task that writes again what the one before it left, or finds
nothing to do: that one may have done its work till now.
A cached one before it in the run waits a build with its own save, till that is
known.

The other way round too: a file one task made while it did both, as on another
branch, is in doubt once the later task is back.

What an uncached task after it with `clean: false` made stays too, whether
this one runs, starts clean or hits (`bun build` cached, `tsc` for types not):
its tool may write only what changed. This one's entry leaves those files out.
A new name for that task keeps them, while its command is the same.
A file under its outputs that no entry names and nothing notes (`.vx/cache`
deleted, an upgrade, its tool run by hand) counts as that task's too.
So does one it made that its tool wrote again beside vx after an edit (`tsc
--watch` in another terminal): this task's run is saved.

A page an uncached upstream with `clean: false` made stays, also once this
task wrote into it: that tool may never write it again. Back at an earlier
state, a page that did not lie there then goes: its source is gone.

vx keeps that list while the later task is out of the config too, as on a
branch without it. A page such an upstream wrote again counts as its own.

Pages of a cached task that is only in the config of another branch go before a
cached upstream builds, as with a hit. Back there, its entry lays them again.

Those of an uncached one with `clean: false` stay for its return, in no entry:
its tool may write only what changed. For good out of the config, they go with
the outputs: delete those once. They also go when a new uncached task fills the
folder, or this one runs another command: it may do that work now.

A page a cached `clean: false` task found and did not write is left out of its
entry only if another task made it: vx notes which task last wrote each page of
a shared folder. If none did, or both tasks' commands (or the scripts they name)
have changed since, the page may be this task's by now: the run is not saved
until a task writes it again or the folder is deleted.

When one cached `clean: false` task is split into two, pages the old command
made may belong to either. vx saves nothing over them and says so: delete the
outputs once, and each task has its own from then on.

An uncached upstream finds what its dependants added in the run before. Two
of them side by side that write theirs again are both saved. A task that adds
nothing there but reads the folder while one of them writes is not.

The upstream keeps strict ownership of its glob — a miss or a restore
wipes the whole tree, the dependant's additions included, and the
dependant restores or runs after — and its "already current" check
ignores a file a dependant's glob names when an entry of that
dependant holds its path (an uncached one: when its last run here added it,
and without such a run, or with `clean: false`, when its globs name it),
except a file another of its own entries left as that entry left it.
A file no such entry holds is a stray (a hand-made file, or one a run
that saved nothing left): the upstream's hit restores, taking it away
before a dependant could build over it. A dependant's hit likewise takes
away a found file only a later task's glob names, unless an entry of
that task holds it as it lies. So a warm run
stays a no-op for both — a run of the upstream alone too: every task in the
workspace outside the run whose outputs overlap the upstream's is a
dependant (an upstream would be in the run, and `vx lock` refuses an
unordered pair), so the run loads every project's config to find them. A file the dependant rewrites in place (refine's
`types` regenerating `build`'s `.d.ts`) counts as the dependant's own
(its ctime moved, even where a tool stamps the size and mtime back),
which is correct and costs the upstream a restore on
the next warm run; the design note keeps that shape out of scope.

Two tasks with no edge between them never share an output, rule or
not: either could run first. With an edge, the upstream's save lands
before the dependant starts, also for a task run on another machine,
whose dependants otherwise start while its files are still coming.

## Invalidation paths

A task's cache becomes invalid when any of these change:

| Trigger                                                                                                                                  | Mechanism                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit a file in the task's `inputs.files` set                                                                                             | step 11 of key derivation                                                                                                                                                                                       |
| Edit a file in the task's `inputs.workspaceFiles` set (root-anchored; may live in ANY project's dir — the documented boundary exception) | step 11 — resolved workspace files join the same input-file list                                                                                                                                                |
| Any package manager updates a lockfile (`pnpm`, `npm`, `yarn`, `bun`)                                                                    | step 9 — the `key` material of the plugin that claims it (`@vzn/vx-lockfile`: only the projects whose dependency closure moved); **NOT a trigger** with no such plugin, since core keys no package file         |
| Edit a package manager setting (`.npmrc`, `bunfig.toml`, `pnpm-workspace.yaml`, `.yarnrc.yml`, `.yarnrc`)                                | **NOT a trigger**, unless the task's inputs list the file. A Yarn catalog or package extensions entry, or pnpm's `nodeLinker`, that changes which packages a project reaches is one through the lockfile digest |
| Edit `package.json`'s `workspaces` field                                                                                                 | membership: a project that joins or leaves changes which projects exist and which nested dirs its parent's globs exclude (step 11)                                                                              |
| Edit the project's `package.json` (dep / version / scripts change)                                                                       | step 11 — when a task's inputs list it (`**` does); a dependency change re-keys through the lockfile; **NOT a trigger** otherwise                                                                               |
| Edit the task's `vx.config.ts`                                                                                                           | step 3 (task config hash)                                                                                                                                                                                       |
| Edit a config file that the task config imports                                                                                          | step 3 once `vx lock` evaluates it again: a run reads the lock and checks no imported file                                                                                                                      |
| Change CLI `forwardArgs` (after `--`)                                                                                                    | step 4                                                                                                                                                                                                          |
| Change a `inputs.env` host value                                                                                                         | step 5                                                                                                                                                                                                          |
| Change the combined stdout+stderr of a `inputs.runtime` command (resolved at hash time)                                                  | step 6                                                                                                                                                                                                          |
| Change the combined stdout+stderr of a `inputs.workspaceRuntime` command (resolved at hash time)                                         | step 7                                                                                                                                                                                                          |
| Upstream task's cache key changes (because its inputs changed)                                                                           | step 8                                                                                                                                                                                                          |
| Bump `CACHE_VERSION`                                                                                                                     | step 1 — orphans every entry                                                                                                                                                                                    |
| Change `exec.env.passThrough` _values_ alone                                                                                             | **NOT a trigger** by design — passThrough values are host-specific                                                                                                                                              |
| Change a file not in `inputs.files` / `inputs.workspaceFiles`                                                                            | **NOT a trigger** by design — declare it explicitly                                                                                                                                                             |
| Edit `.vx/projects.lock`                                                                                                                 | **NOT a trigger** — globally excluded from inputs (v24); it's vx's own metadata, never a task input                                                                                                             |
| Change a file in a nested project's dir                                                                                                  | **NOT a trigger** for the parent's `files` globs — project boundaries are hard (workspaceFiles is the explicit exception)                                                                                       |

The cascade in step 8 is what makes monorepo caching work: edit a
file in `lib/`, and every package that depends on `lib`'s `build` task
re-runs automatically.

## Cross-project boundaries

A project's `inputs.files` globs **never** reach into another
project's directory, even if a `**/*` pattern would otherwise match.

`workspace/nested-dirs.ts` computes the set of nested project
directories (projects rooted inside this one) once per `vx run`. A
workspace package a `discover` plugin lists (a lockfile plugin such as
`bun()`) counts whether or not it has a vx config: it is the
project `--affected` gives its files to, and its default `build` keys
them. The same set fences the output clean, so a root
`outputs.files: ['**/*.js']` never removes a member's source. Core reads
no `package.json`, so with no such plugin a directory with no vx config is
no project: it is the root's, its files are the root's inputs, and a root
output glob (`**/*.tsbuildinfo`) cleans its untracked matches. Every
glob pass drops a path under one of them (an ancestor lookup). A nested workspace (a directory holding its own
`.vx/workspace.*`, which `vx lock` records in the lock) joins the set for
outputs only: the clean before a run deleted its untracked files. Inputs
still fold its files, as a task may read them (a git worktree checked out
under `src/` holds one): an extra miss, never a stale hit. `vx lock`
refuses an output glob rooted in one, and `vx lock --check` fails a lock
that does not hold one. The only way
for project A to depend on project B's state via project-relative
globs is `dependsOn` + upstream-hash propagation (step 8).

For a task with `exec.sandbox` and `cache`, the sandbox enforces that
"only". A workspace package reached through a `node_modules` link is
granted only when the task's key folds a task of that package, walking
the same selection `inputs.tasks` applies at hash time
(`orchestrator/keyed-projects.ts`, over `graph/folds.ts`'s
`selectFoldedDeps`); every other link target inside the root is
withheld, so an import of a sibling the key never sees fails and is
reported instead of caching a result an edit there would not re-run.
A `node_modules` that is itself a link (`ln -s ../b node_modules`) is
judged by its target the same way, and one holding the project or `.git`
is never granted. A granted package's nested projects are walled unless
the key folds them too: its own key stops at them.
Any exec task counts, cached or not: its key includes its project's files
through its `inputs`, and one with no `inputs` is keyless, so a key that
folds it is never stored or read. A persistent task counts the same way,
so a cached e2e behind a dev server keyed on its sources re-runs when
they change.
The grant is per package, not per file: an edge to `ui#build`
(inputs `src/**`) also admits a read of `ui/package.json`, whose edit
moves no key. On Linux such a read is a run warning naming the file and
the folded task whose `inputs.files` would hold it
(`uncoveredReadsNote`; `ignore.read` takes one back). A folded task's
`workspaceFiles` (inputs or outputs) hold files in any project they reach:
a generator writing another package's `channels.d.ts` keys that read. The rule holds a task with `inputs` whether it is cached or not:
a cached dependant folds an uncached task's key, so a sibling that
task read unkeyed was a stale hit there (a persistent server with
`inputs` too, under a cached e2e)
(`tests/sandbox-uncached-link.unsafe.test.ts`). A task with no `inputs`
keeps every link, having no key to be stale.

**Exception:** `inputs.workspaceFiles` /
`outputs.workspaceFiles` are workspace-root-anchored and apply
NO boundary rule — a deliberate escape hatch (owner call: "they don't
care about boundaries; it is bad practice but is there"). Prefer
project-relative declarations; reach for workspaceFiles only for
genuinely root-anchored files.

## Clean filters (`text` / `eol` / `ident`, `core.autocrlf`)

Git can store a file's blob in a different form than the bytes in your
working tree. Under a `text`, `eol` or `ident` attribute — or with
`core.autocrlf` set to `true`/`input` — the index holds the
LF-normalized (or ident-collapsed) blob while your editor and your
build see the CRLF (or expanded) file.

That matters because `git status` compares **after** applying the
filter, so such a file reports _clean_: git considers it unmodified
even though the blob and the worktree file are different byte
sequences. Trusting the index OID as the file's content hash would
then let two genuinely different worktree contents fold the **same**
cache key, and a real change would be invisible.

So vx does not trust an index OID where a filter can keep a file's size
and change its bytes. A line-ending conversion cannot: `text`, `eol` and
the legacy `crlf` only remove the CR of a CRLF on the way into the index
and add it on the way out, so a blob as long as its file holds that
file's bytes. The blob-size check (step 11) drops every OID whose blob
is another size, and `git status` calls a file clean only at the size
the index recorded, so those attributes need no check of their own and a
`.gitattributes` naming only them asks git nothing. Until 2026-11-12
they dropped the OID outright, and vueuse's `* text=auto eol=lf` had vx
stat each of its 1,124 inputs on every run (~8 ms). The check for the
rest is gated in three steps, and the common case pays nothing:

1. `core.autocrlf` is `true`/`input` — conversion applies to every
   auto-detected text file with no attribute needed, so no OID is
   trusted.
2. Otherwise, if no attributes source exists anywhere (no in-tree
   `.gitattributes` naming `ident`, `filter`, `working-tree-encoding` or
   a macro, an ignored one included, which `git status
--ignored=matching` names from the walk it already does, no `$GIT_DIR/info/attributes`, and none of the
   files git reads outside the tree: the global one, which is
   `core.attributesFile` or by default `$XDG_CONFIG_HOME/git/attributes`
   or `~/.config/git/attributes`, and the system one), no rule can name
   a filter and vx does **no** extra work. This is the default
   `git init` repo. The gate reads `git var -l`, one spawn, which from
   git 2.42 names the global and system files itself
   (`GIT_ATTR_GLOBAL`, `GIT_ATTR_SYSTEM`); for an older git the global
   lookup is mirrored and the system file is looked for at
   `/etc/gitattributes` and `<prefix>/etc/gitattributes` beside the
   binary, where a standard build puts it. Before 2026-09-24 the gate
   missed the default global file, so `* text` there left a CRLF file
   keyed on its LF blob: a CRLF→LF edit was a stale hit.
3. Otherwise `git check-attr --all` resolves every attribute a rule
   sets from the index — without reading worktree content — and only the
   paths carrying `ident`, `filter` or `working-tree-encoding` lose
   their OID. Asked by
   name, git printed all five for every path, `unspecified` included:
   vueuse's `* text=auto eol=lf` was 473 KB to decode and split each run
   (~5 ms of the main thread), 160 KB under `--all`. A
   `filter` driver was missing from the list until item 978: a clean
   driver that drops comment lines (`sed '/^#/d'`, nbstripout's shape)
   stores one blob for two worktree files, so an edit git calls clean
   replayed the old output. Git LFS files are a `filter` too, and are
   hashed from disk.

`-text` (explicitly unset) and unspecified paths keep their OIDs:
both leave the blob byte-identical to the worktree file. A file added
as CRLF under `text` has a shorter blob and loses its OID to the size
check; one rewritten as CRLF since moved its size and is modified to
`git status`.

Losing an OID is not over-invalidation. It routes that path to the
content hasher, which hashes the worktree bytes — the correct source
either way. The only cost is reading the file, which is exactly what
the gate exists to avoid paying needlessly. A file over 8 MiB is read
1 MiB at a time and 32 files at most are hashed at once, so a fresh
clone's LFS inputs cost one buffer each, not their size in memory
(`tests/memory-ceiling-cache.unsafe.test.ts`).

Nor can the index's stat stand in for the file's own `lstat` where an
OID was dropped. When a file's stat moved, git compares content after
the filter, calls a match clean and keeps the old stat: `a\r\nb\n`
rewritten as `a\nb\r\n` (same size, same blob) is clean, and the index
still describes the first file. Both are longer than their blob, so
neither keeps its OID, and each such file is stat'ed once per run.

`--affected` asks the same question (`core.autocrlf`, then `check-attr`)
of a file whose stat moved: such a file is a change, though git, which
compares after the filter, calls it clean against the base.

## Runtime inputs and the lock (the env parallel)

`inputs.runtime` / `inputs.workspaceRuntime` are modeled
exactly on `inputs.env`, and they share its asymmetry with the
lockfile:

- **The command _strings_ live in the resolved config**, so `vx lock`
  freezes them into `.vx/projects.lock` (just as it freezes the env _names_
  a task declares).
- **The command _output_ is resolved live at hash time on every run**
  — inside `resolveInputs`, the same place env _values_ are read from
  the host `process.env`. The lock never stores it.

A runtime command executes **once per run, per project** (memoized by
`projectDir + command`), at key-derivation time — which, with the
up-front classify/prefetch pass, is before any task runs. It is a
run-level reading of the ENVIRONMENT (toolchain versions, resolved
config), not a per-task probe: it is not asked again before a save, as
input files are, because that would be one spawn per command per miss
where a file costs one `lstat`. A run that saved asks the commands its
saved tasks (and the tasks their keys fold) took once more at its end,
each once (`movedProbes`): an answer that moved since, a tool upgraded
from another terminal, drops every entry whose key took the old one,
with a warning. No second answer within four times the first's time
(at least 10 s) counts as moved. A run of hits asks nothing more. A command that reads another task's
OUTPUT must be asked after that task ran: taken before, the answer is the
last run's, and the save files new bytes under it. So a task whose command
may read what a task below it writes (`probesAfterWrites`, stable-keys.ts;
cached or not) takes its key at its turn, and its commands are answered for
it alone (`tests/in-run-writes.test.ts`).

A run of hits still asks once. Where every writer below is cached and its
key folded, an entry exists only under an answer given after they ran, so an
early answer that hits is right whenever it was taken: such a task is looked
up, and fetched from a remote, ahead of its turn as any other
(`earlyKeysLate`, `tests/probes-together.test.ts`). An early miss, or a command
that fails for want of the file, says nothing: the task asks again at its
turn. Behind an uncached writer, or one the key leaves out, only that later
answer counts. Declaring the producing
task's output as an input (`dependsOn` + files) is still the cheaper
spelling: files are re-checked, answers are not.

A probe runs in its own process group. One still running when vx exits
— a Ctrl-C, or a refusal, while a hung `git` or `node -e …` answers — is
SIGKILLed with its whole tree; until 2026-09-27 it ran on under
init. A `kill -9` of vx runs no exit hook, and leaves it.

So a run loads the frozen command strings from the lock but still
spawns them and folds their current output into the key. A `node -v`
that goes from `v20` to `v22` after the lock was written busts the
cache, exactly as a changed `NODE_ENV` value would — the TypeScript
escape hatch (`define: { TSC_VERSION: execSync(...) }`) goes stale here
because its value was baked into the config object at lock time, whereas
a runtime input re-resolves.

Consequently **`vx lock --check` does not — and need not — flag
runtime-output drift.** `lock --check` audits that the frozen config
object still matches a fresh evaluation; the command output was never
part of that object (only the strings are), so a changed probe output
is correct, expected, live behavior rather than lock drift. This is the
same reason `lock --check` ignores `inputs.env` value changes.

## Concurrent runs

Two vx processes on one workspace (a `vx watch` beside a `vx run`, two
CI jobs on one checkout) take turns: a run takes the workspace's run
lock before it opens the cache and releases it with its cache handle — before
a persistent task's wait, so a dev server never holds it — and the
second run waits, saying after a second whom it waits for:
`[vx] waiting for another vx run (pid 6074) on this workspace to finish…`.

A run that waited, for that lock or for a shared cache directory's
clean, reads the workspace again once its turn comes: the files, the
lock and the configs. A file saved while it waited is in its keys, never
an old output called `up-to-date`. What it was asked to run stands, an
`--affected` selection included (`tests/run-lock-e2e.test.ts` › "a run
that waited lists the files saved during its wait").

The cache itself was always safe (SQLite waits on its lock, artifacts
land by rename; a transaction that reads before it writes takes the
lock at BEGIN, since SQLite answers its later write `database is locked`
at once: a run's history was lost so in 13 of 48 runs on one shared
cache dir); a task's OUTPUT TREE was not — both runs cleaned and
restored the same `dist/`, and a clean landing while the other run's
restore was staging took its files out from under it. The lock is an
atomic directory under the temp directory, keyed by the workspace root
(`--cache-dir` does not make two runs strangers) and holding the
holder's pid, so a lock a killed run left behind is reclaimed once its
pid is gone. The temp directory is the one each process sees, `TMPDIR`
included: two shells that set different ones (a `nix develop` shell
sets its own, as can direnv or `sudo`) hold two such locks. So a run also
holds SQLite's lock on `.vx/tmp/run.lock`, which the system releases with
the process: those take turns too. Where the directory cannot be made at all (another user's
lock, a temp directory this user cannot write) the run says so once and
proceeds unlocked — a courtesy between cooperating runs, never a
refusal — and a restore that then loses its staged files to the other
run's clean fails with `restore of <hash> into <dir> was interrupted: a
file it had just written vanished (ENOENT: …). Another vx run is using
this workspace — re-run once it is done.`; the artifact is intact
either way (a restore renames into place only once the whole archive
has staged). Machines sharing a workspace over a network file system
do not share a temp directory, so they do not share the lock.

A `vx cache clean` in any checkout of the repository waits for every
vx process holding the shared store open (a run holds it from its lock
to its end), so it never deletes the store under a run in a sibling checkout,
whose own lock it never took. It holds the store alone while it moves it
aside (`cache.removing` beside it) and deletes it after, so a run
arriving meanwhile waits (`[vx] waiting for a vx cache clean of <dir>
to finish…`) and then makes a new store; one arriving after the move
makes it at once. A run that opened the store as the clean let go
checks that the file it holds is still the one at its name (one stat)
and makes a new store if not: it used to die after 5 s on `database is
locked`, or save into the deleted store and lose that entry. A clean of a cache directory with
no store (`--cache-dir`, `cache.dir`, `VX_CACHE_DIR`) waits too, as another
workspace's runs may share it: each run holds it shared (`cache.lock` in
it) from before its cache opens to its end, the clean holds it alone,
and a run arriving meanwhile waits for the clean. A run waiting for the lock holds no cache
open, so a clean holding the lock never waits on it. An eviction can still land between a
hit's probe and its restore where vx holds no lock: a clean on another
machine sharing the directory over a network file system, or a file
removed by hand. The restore then finds no
artifact, and that entry is a **miss**: the run says `[vx] <id>: its
cache artifact <hash> vanished before the restore … — running it`,
runs the task, and saves it again. It failed every such task as an
internal error until 2026-09-24 (upstream survey: nx#36688, nx#34032).
A hit the local short-circuit was restoring ahead of its dependencies
goes back to the schedule and runs once they are done, never in the
restore's slot: built before them, its bytes would be saved under the
healthy key (`tests/vanished-artifact.test.ts`).

A local artifact whose bytes are wrong (a failed checksum, a torn
write, one past the artifact ceiling, an entry missing a recorded
output, a tree entry missing one of its files, a name that now reads
unsafe) is a miss the same way: `[vx] <id>: cache: corrupt artifact
for <hash>: …; dropped it — running it`. The entry is dropped, so the
task's save stores the key again; it failed the task as an internal
error on every run until `--force` in earlier versions. A cache the run may
only read keeps the entry (`…; left it (this cache is read-only)`).
A failure that is another process re-saving the key since the probe
(its rows changed) restores the new entry instead, or is a plain miss
that keeps it: vx drops only the entry that failed.

A file another process removes just as the restore writes it (a `git
clean` beside the run) is a miss that keeps the entry too: `[vx] <id>:
another process removed <file> as its restore wrote it; kept the
entry — running it` (`tests/cache.test.ts`). It was called corrupt and
dropped before. So is a folder removed as the restore writes in it (an
`rm -rf dist`): `another process removed the folder of <file> as its
restore wrote it; kept the entry`.

A restore that finds a path it was laying out gone some other way (a
workspace output's folder, removed as the restore renamed files into it)
restores once more: the second restore lays the whole tree, and the run
reads it as a hit. Lost again, it is a miss that keeps the entry.

## Storage layout

A directory this user cannot write into (another user's `.vx/cache`,
a cache baked read-only into a CI image) serves its hits: the run says
`[vx] cache directory <path> is not writable (EACCES: …) — serving hits
from it; this run saves nothing and records no history. To save, make
it writable by this user (a container run as root leaves it root's) or
pass --cache-dir <path>` once, before any task, then restores what it holds and runs the rest without saving
it. A miss's outputs are still cleaned before it runs, as under `--no-cache`. An empty one has nothing to serve and fails the run before any task:
`cache directory <path> is not writable (EACCES: …)`, with
`--cache-dir <path>` as the way out. So does one whose entries live in
the shared store a run with no `VX_CACHE_DIR` filled: `… and holds no
entries this run reads`. `vx cache clean` is refused the
same way (its `--dry` only reads, and reads). The readers (`vx show`, `why`,
`last`, `info`) open such a directory read-only and go on.
Where the directory cannot be created at all (a read-only checkout with
no cache yet) a run says `cannot create cache directory <path>
(EACCES: …)` (`VX_E_FS`), naming the workspace `cache.dir` field and
`--cache-dir`; a file where the directory or a parent of it goes is
named as the one to move away, and so is a link there that loops back
through links. The readers and `vx cache clean` find no
cache and go on.
A full disk is the same kind of failure and is reported the same way,
never as a corrupt artifact and never as a stack: a save that runs out
of room is `[vx] cache save failed: <task>: ENOSPC …` (the task's work ran, the
footer counts it not saved rather than `↑`, and the next run misses; the
saves that fail after it are one line once the graph ends,
`[vx] cache save failed for N more tasks: …`), a restore that does is the task's failure line
`could not write its outputs (ENOSPC: …). Free space on that disk and
re-run.`, and a run record that does is `[vx] run history not recorded:
… — the verdict above stands` (the run exits by its tasks; `vx last`
will not know that one). A run that cannot open its index for want of
room, or past a disk quota, says `the cache index <file> could not be opened
(…) — the disk that path is on is full`, and `vx cache clean` still frees the
cache there. A disk that refuses the index for another reason is named the
same way, with `--cache-dir` and `VX_CACHE_DIR` as the way out. A full index (`SQLITE_FULL`) gives way where the
write is only a memo: the file-hash memo, the output stamps and the
access times are skipped and the run goes on; a prune unlinks the
artifacts first, so the rows it then deletes have room to go, and a
save's temp file is removed when its write fails.
A process out of file descriptors (`EMFILE`, `ENFILE`) is named the
same way: a save is `[vx] cache save failed: <task>: save of <hash> could not
open a file (EMFILE: …) — … raise the limit (ulimit -n 4096) and
re-run`, and a restore fails the task with that hint, never as a
corrupt artifact. Opening the index is named the same way: SQLite reports a
descriptor it could not get as `unable to open database file`, and vx
says `the cache index <path> could not be opened (…) — …raise the limit`. A path SQLite will not open, past 504 bytes (its 512 less the
`-journal` it may add), says its length and to point the cache at a
shorter directory (`--cache-dir`, `VX_CACHE_DIR`).
A restore that cannot READ its artifact (a cache directory another
user owns) names the cache, not the outputs: `restore of <hash> could
not read its artifact (EACCES: …). Make the cache directory readable
by this user, or point cacheDir / --cache-dir at one that is.`
An input the key must hash that this user cannot read fails its task
naming the read: `<path> is not readable by this user (EACCES), and vx
reads it to derive a cache key. Make it readable, or, for a task input,
take it out of inputs.files.` An input directory this user may
enter but not list (`chmod 111`) refuses the run by name: git cannot
list it, so the files a task reads there by name were in no key, and an
edit to one was a stale hit. One it may not enter is left out, as no task
of its reads under it, unless git tracks a file under it: that file
fails its task as unreadable, as git cannot say whether it changed.

By default the entries and their artifacts live in a **shared store**
in `~/.cache/vx/stores/<id>`, and each workspace keeps only its own index in
its `.vx/cache`: every checkout of the repository hits what another
saved (a second clone, a worktree), and none reads another's history.
Task timings are shared too: `task_durations`, what a duration forecast
reads, so a new worktree has one on its first run. So are plugins' own
entries (`plugin_blobs`, a plugin's `ctx.cache`).
A hit in one checkout replays the bytes another saved, so an output must
be relocatable: one that bakes in its checkout's absolute path (Next's
`required-server-files.json` holds the build's directory) points the
other checkout at the first. Give such a workspace its own store
(`cache.dir` in `.vx/workspace.ts`), or key the task per checkout
(`import.meta.dir` in its command, [schema](./schema.md)).
The id is Nx 23's: 16 hex of a sha256 of the remote (`origin`, then
`upstream`, `base`, the first; `host/owner/repo` in lower case, so ssh
and https agree) and the workspace's path in the repository; with no
remote, the first commit. A repository with neither (no commit yet, a
shallow clone with no remote) shares nothing: its workspace holds its
entries, and once it has an identity (its first commit) the next run
moves them into the store, so they still replay. Rewriting the first
commit with no remote (`commit --amend`, `rebase --root`) is a new id and
an empty store; the old one stays in `~/.cache/vx/stores` until removed by hand.
A user with no home directory (no `HOME` and no passwd entry, as a
container's arbitrary uid runs) has no `~/.cache/vx/stores`: its workspace holds its
entries, as one with no identity does.
The store sits in the platform's cache folder, as pnpm's does:
`$XDG_CACHE_HOME/vx/stores/<id>` when `XDG_CACHE_HOME` is an absolute
path, else `~/Library/Caches/vx/stores/<id>` on macOS and
`~/.cache/vx/stores/<id>` elsewhere. This page writes the Linux default.
Each of `vx`, `vx/stores` and `<id>` is
owner-only; vx closes one of yours that others can read (chmod 700), and one others can write, or owned by another user, is not used. Design: [`design/shared-store-2026-10.md`](./design/shared-store-2026-10.md).

```text
~/.cache/vx/stores/<id>/                           the shared store
├── store.db                                entries, entry_stdout, output_files,
│                                           entry_inputs, task_durations,
│                                           task_outcomes, blob_sizes,
│                                           plugin_blobs, remote_hits, store_meta; artifacts
│                                           up to `cache.store.embeddings` (v33)
└── <hash>.tree/                            the larger artifacts, as plain files (below)

<workspaceRoot>/.vx/cache/                  this workspace's own index
└── cache.db                                run history, memos, output stamps;
                                            attaches store.db as `store`
```

The store's directory carries no version: every key is seeded with
`CACHE_VERSION` and the vx version, so two vx versions never read each
other's artifacts. `store.db` is the
artifacts' inventory and records its schema (`store_meta.schema`): a vx
of another `SCHEMA_VERSION` drops its tables, prints nothing (the
cache is vx's to keep), and keeps every artifact, each indexed again
when its task next hits. The check, drop, re-create and stamp are one
write transaction, so another version's open waits rather than landing
between them. A home this user cannot write keeps the store
in `<workspaceRoot>/.vx/cache/` instead, silently, and so does a store
another user owns (one `sudo vx run`). `vx info` and `vx cache clean`
decide it the same way, the reading ones without making or changing
anything, so they read the entries runs use. Name a
cache directory (`--cache-dir`, relative to the working directory; else
`VX_CACHE_DIR`, else `cache.dir` in .vx/workspace.ts, each relative to the
workspace root) and it holds everything, with no repository store
beside it. Two clones naming one directory share its entries; each keeps its own
output stamps and directory snapshots (keyed by its root), so switching
between them stays up to date instead of restoring every output.
One under a selected task's declared outputs is refused before any task,
naming the task: the task's output clean would delete it mid-run. Its layout:

```text
<cacheDir>/                                 (default .vx/cache when one is named)
├── .gitignore                              `*` — written when the dir is created, or into an
│                                           existing dir that lacks one, so the cache is
│                                           never committed and never enumerated as an
│                                           input (a user's own file is left alone)
├── cache.db                                SQLite metadata + run history (its steps,
│                                           warnings and failed output too), the
│                                           lockfile memos, and the artifacts of at
│                                           most 32 KiB compressed, the same bytes as
│                                           a file below (v33)
├── cache.db-wal                            write-ahead log
├── cache.db-shm                            shared memory
└── <hash>.tree/                             one artifact per cache entry, the larger ones (v47):
    ├── <rel>                               declared output files, project-relative (when any),
    │                                       each with its saved mtime; an output symlink
    │                                       as the link itself
    └── workspace-outputs/<rel>             declared outputs.workspaceFiles,
                                            WORKSPACE-ROOT-relative (when any)
```

The stdout of a tree entry is its `entry_stdout` row, and each file's
mode and mtime, the empty and moded output directories, the key and the
miss's CPU and RSS are its `output_files` and `entries` rows: a tree
keeps each output at its row's path and nothing else (v53). A
`.vx-meta.json` and an `outputs/` level once took a 4 KiB block each,
~8 of the ~16 KiB a small entry spent on the file system beyond its
files (217 against 225 KiB an entry on the 500-task bench; a tree save
16 to 26 % faster, a restore unchanged). A save stats and writes, and a
restore copies, at most 256 files at once: all at once, a 100,000-file
output held ~4 KB a file in flight (a restore peaked at 370 MB, now
265 MB, as fast). An upload rebuilds the archive's sidecar from the rows,
each link held to its row's length and CRC-32. With
`cache.store.decompress: false` an artifact is instead one `<hash>.tar.zst`
holding `stdout`, `outputs/`, `workspace-outputs/`, `.vx-meta.json` and
`.vx-sum`: the bytes a remote stores. The tree form is that archive
unpacked once at save (or at ingest of a remote hit, decoded once straight
into the tree), so a restore copies
each file out (`copy_file_range`, a clone on a filesystem that has one;
never a hard link: a later write to a restored output must not reach the
store). A missing folder (a cleaned `dist/`, a fresh checkout) is built
whole in the workspace's `.vx/tmp/` and renamed in once, as the
extractor stages, so a reader meets it complete or not at all (copied
straight to its place, its files were there empty, then short). A
missing file in a folder that stands is copied straight to its place: a
reader can meet it short while it copies, as the price of a restore
that renaming each such file in made a fifth to a third slower (3,000
files, 2026-11-06). A symlink is laid as written, after the extractor's
own checks of where it points; one it would refuse, a restore into outputs
already on disk, a workspace output, or a folder on another filesystem than
`.vx/tmp/` takes the archive extractor, fed the tree packed back into its
tar. An upload packs the tree into the tar.zst in the upload queue, off
the save. A hit trusts the tree and checks none of its files' bytes: the store
is vx's own, and a check could not stop a write to it. Each file's size
is held to its row's, which costs no read: a file cut short at rest (a
crash after its rename, before its data reached the disk) is a corrupt
entry: a restore drops it and runs the task, and an upload refuses it. A
power cut can also leave a file at its full length with bytes that never
reached the disk (ext4 keeps the two apart). So on Linux the first run after
another boot drops the entries of the minute before the newest save that hold
such a file (`SEEK_HOLE` tells, nothing is read), and the output stamps and
file hashes of that minute: those outputs are restored once, not called up to
date. A task that keeps its outputs (`outputs.clean: false`) looks at those of that minute once and
starts clean where the stop left one empty or with a hole. A file a command
made so (`.nojekyll`, a sparse archive) is noted as the command ends, and is
no reason to start clean, nor is one changed after it (`touch`, a `dist` unpacked in the next CI job); where all are whole it goes on from them. A tree no row names
is an orphan the sweep reaps; only the archive form is adopted back
after a `SCHEMA_VERSION` reset, as a tree's stdout lives in its row.

If a record can be in `cache.db`, it is (v50). Only the artifacts above
and the files below stay files: the config bundle in
`.vx/cache/compiled/` (Bun imports the bytecode from disk, and it is read
before the workspace config names the cache dir), the no-remote workspace
id `.vx/cache/workspace-id` (outlives a cleared or reset index), restore
staging in `.vx/tmp/` (output bytes), and the probes a run writes and
removes at once (`.vx-clock-<pid>`, the watch stamps). A hit needs
`.vx/tmp/` writable even where `--cache-dir` points elsewhere: a
read-only checkout mounts one over it. A failed run's
task output is `failures` rows in `cache.db`, not files (one per task: `output` plain text, ANSI
stripped, secrets masked, the first 8 KiB and last 56 KiB; `dir`, its
project's directory from the root, `.` for the root; `input_moved`, the
input that changed while it ran; `locations` and `sandbox_fix` JSON),
written at run end only when a task failed with
output or a moved input; the newest 50 failed runs, up to 8 MB, are kept. A refused
write (a full disk) costs only that output, never the run's verdict.

`<hash>` is the 16-hex xxh3 key. The `workspace-outputs/` namespace is
additive: tasks that don't declare `outputs.workspaceFiles` produce
byte-identical artifacts to the plain v17 format (which is why the
field needed no `CACHE_VERSION` bump). `output_files` rows mirror the
two namespaces — project rows store the bare rel, workspace rows store
the full `workspace-outputs/<rel>` name as the discriminator.

The container is written and read by vx's own streaming tar code
(`src/cache/tar-stream.ts`): ustar with the name/prefix split and a pax
`path` record past it, header checksums, and nothing else — there is no
`tar` subprocess, no libarchive, and no staging copy. **Save streams
it**: each output is stat'd once, then read from disk as it is written
and compressed straight into the temp file (measured 2026-09-03 on a
150 MiB output: peak +705 MiB → +241–269 MiB; the streamed compressor
is ~2.4× the one-call cost per byte, so a small artifact is packed in
memory and compressed in one call — tiny saves unchanged within
noise). Ingest lists entries through the reader without materialising
a byte, and **restore streams it**: the zstd
frame is decoded and the tar read as it arrives — ustar name/prefix
(the prefix under POSIX `ustar\0` magic only: old GNU's `ustar  ` keeps
atime there),
pax `path`/`size`, GNU long names, header checksums, truncation; an
extended header (read whole) past 1 MiB or a pax `size` that is not a
whole number is refused as corrupt, since a 1 GiB pax header costs 2 GiB
of memory from a ~32 KB artifact — and
every regular entry is written to the workspace's `.vx/tmp/<pid>-<x>/`
(vx's own, ignored by git, never an output folder), inside a copy of
the topmost missing folder on its way when one is missing, and renamed
over its target (that copy renamed in whole) only after the whole archive has ended cleanly and
the index's recorded outputs are all present. vx itself holds one
chunk of the tar at a time (measured 2026-09-03, incompressible
artifacts, fresh process: 150 MiB peaked at +644 MiB through
`Bun.Archive` and +49 MiB streamed at the same wall time; a single
400 MiB entry restores at +30 MiB, the same as a 150 MiB one), while
the per-entry buffers of many mid-sized entries are garbage the
collector reclaims at its own pace (200 × 2 MiB measured +90–180 MiB,
never the artifact's size). An artifact up to 4 MiB compressed is decoded in one call
first — the stream setup costs ~35 µs each, 4% of the headline
restore row when every artifact is a one-file `dist/` — and then fed
to the same reader and extractor, so there is one extraction path.
The reader reads a header in place when it lies within one chunk and
its numeric fields off the bytes when they are plain octal (anything
else takes the full parse): a 4-entry artifact's read 50–57 µs → 22–23
(min of 15), and a 300-artifact, 20-file restore run's reader 224 → 92
ms of main thread (2026-10-02).
The decompression ceiling, `cache.artifactCeiling` (default `'1GiB'`),
applies to both: declared size and
output length for the one-call decode, a running count for the stream.
An ingest bounds the compressed body first: a remote body past the
ceiling's zstd bound (a length header, a Blob's size, or a running count
on a chunked stream) is refused before it can fill the disk. It is a
miss, not a corrupt artifact: the remote's copy is kept for machines
whose ceiling is higher, and the warning names this machine's
`cache.artifactCeiling`, which every machine sharing a remote needs the
same. `vxCache()` names a download's length from the server's `vx-size`,
so one past the bound is refused before its first byte.
A frame that declares no content size (what a streaming compressor
writes — vx's own saves above 4 MiB) is always decoded as a stream, so
a sizeless bomb has nowhere to expand and vx's artifacts ingest
anywhere. So is a body that is not exactly one frame: the declaration is
the first frame's alone, while the one-call decoder decodes every frame,
so until 2026-09-27 a 100-byte frame with a large one appended
expanded whole in memory (2 GiB from a 32 KB body) before its length was
checked. The frame's blocks are walked by their own sizes to tell.
The ceiling bounds bytes that are decoded. The default store keeps this
machine's entries as plain files, never decoded, so it saves and
restores an entry past the ceiling. An entry it would embed
(`cache.store.embeddings`) is decoded on restore, so one past the
ceiling is kept as files instead. Only its upload meets the ceiling,
the bound every remote hit enforces: the remote warns `not sent to a
remote: its outputs pack to …, past the 1.0 GB cache.artifactCeiling a
remote hit enforces; this machine keeps it`
(`tests/artifact-ceiling-tree.test.ts`). The `.tar.zst` store
(`decompress: false`) decodes on restore, so its save meets the ceiling
first: the pack plans the tar
from one stat per output, and a tar past the ceiling is refused before a byte
is compressed — the run stays green, one status line names the task
(`[vx] cache save failed: <task> is not cached: its outputs pack to …,
past the 1.0 GB cache.artifactCeiling a restore enforces — narrow
outputs.files or raise it`), and nothing is
stored for a later run to hit and fail to restore. Where the two sizes
print alike (`1.0 GB`), each line names both in bytes too. Left to the scan, a
2.2 GB output paid the whole compress and a decode (6 to 14 s) to learn
the same thing and called the task's outputs a corrupt artifact.

The last entry, `.vx-sum`, is a CRC-32 over every entry before it (each
its name, a NUL, then its body) as 8 hex digits. Tar sums its headers
only and neither zstd writer asks for a frame checksum, so a byte flipped
in a raw zstd block (incompressible output: an image, a wasm, a tarball)
decoded clean and a hit replayed the wrong bytes: 1,141 of 1,141 flips in
a random 8 KB body went unseen. Scan and restore hash every entry
as they read it and refuse an artifact whose sum is absent, wrong, or
followed by another entry, before anything it holds lands; the refusal
is a corrupt artifact, so a restore degrades to a miss and an ingest
stores nothing. It catches damage in transit or at rest, not a store that
forges artifacts: nothing a key carries can tell those from honest ones.
Its cost is the CRC's (~10 GB/s): a 32 MB restore 11.3 → 14.4 ms and
1,000 small files 16.2 → 18.9 ms on tmpfs, min of 15.

Tar headers carry mode and second mtimes. vx needs both permission bits (a lost executable bit builds cold
and breaks warm) and millisecond mtimes (the skip-restore probe compares
them) exactly, so the pack stats each output once and writes
`.vx-meta.json` — `{ version, key, files: { <entry>: [mode, mtimeMs] }, dirs?, links?, dirModes?, exec? }` —
into the archive. A restore applies the mode, minus the process
umask as tar gives a non-root user (under `umask 077` a 0644 output comes
back 0600; until 2026-10-16 it came back 0644, readable by every user,
`tests/restore-umask.test.ts`), and a tree a restore left that way still
reads as current. The mtime is the index rows' and the cache's own
tree form's; a restore dates a file it writes now (§ Cache lookup → restore).
Both hold at their edges too: a mode of
000, an mtime of 0 (`SOURCE_DATE_EPOCH=0`), one before 1970, whose
tar header carries 0 since ustar's field holds no sign, and one past
March 2242, whose header carries the field's 11-digit maximum (the save
failed `value … does not fit a 12-byte field`). Until 2026-09-27 the first two were skipped, so the file came back 0644 and
stamped now and every later hit restored it again, and the third wrote
a header the reader refused, so its task never saved. `exec` (`{ cpuMs?, peakRssBytes? }`,
2026-09-12) is what the PRODUCING execution used: it rides the artifact
so a machine that never ran the task — a fresh runner on a remote hit —
still learns what the task needs (`@vzn/vx-history` packs on
it), every wire ships the bytes verbatim, and an artifact without it
reads as before. The ingest side takes the numbers only as plain
non-negative numbers; anything else in a foreign sidecar is dropped.
`dirs` (v44) names the empty directories the output globs matched at
save (`outputs/dist/empty`, `workspace-outputs/gen/empty` under
`outputs.workspaceFiles`), and an empty directory a literal output
names (`public/uploads`): a tar of regular files cannot hold them, and
a hit makes each one, so the tree a hit leaves is the one the miss left.
A miss's clean removes the empty directories it finds under the outputs
too, so one an older build left is not saved as this run's, and a hit
removes one the entry does not hold, as it removes a stray file.
Each name is held to a file entry's rules and to the declared outputs,
and is reached only through directories that stay in the project. Its
index row is the path with a trailing slash (`dist/empty/`); the
skip-restore check asks only that a directory stands there, and a stale
file found in it goes while the directory stays. `links` (v45) maps each
symlink under the outputs to its target as written (`outputs/dist/latest`
→ `v2.txt`). A hit makes the link apart from its place and renames it
over the target like a file, and only if the target is relative and
stays inside the workspace at every step, read segment by segment from
the link's own directory, and through no other link it restores except
as its last hop (a soname chain, at most 8 links, no loop); any other
fails the whole restore. A target
that climbs above the root and comes back (`../../../ws/app/x`) is out:
judged by where it ends, it resolved inside only on a checkout whose root
is named `ws`, saved there and was refused as corrupt everywhere else
(until 2026-11-07). Its index
row carries the link type in its mode and the target's length and CRC-32
where a file has its size and mtime, so the skip-restore check compares
the target and never follows the link. A FIFO, socket or device under
the outputs holds no bytes to store and stays out of the entry; the
save names each one in a warning, since a hit restores the tree without
it (until 2026-11-06 it was left out without a word). A literal output
that is one counts as not written and fails the task, as a missing
literal does: it saved an empty entry before (until 2026-11-26). The clean before
a miss and a restore removes one, as it removes a file: a FIFO left at a
declared output path hung the task that wrote there, and a stray one
survived a restore (until 2026-11-07). A hit whose tree is otherwise
current still leaves one standing: listing them reads every directory
again, ~17% of the walk that proves the tree. Tar entries that are not regular
files (symlinks, hardlinks, devices) are never materialised — the
reader reports them only to be skipped — so a
poisoned artifact cannot smuggle one onto disk. Nor can it name a file
the task did not declare: a remote artifact is ingested only when every
file it carries matches the task's `outputs` (the lookup passes
them, `CacheGetContext.outputs`), and never when it holds one path as a
file and a directory at once. Either used to reach the tree, an input
overwritten or a `.git/hooks` file planted under a green
`cache-hit-remote`, or a restore that failed every later run from the
local copy (item 942); now the read is a miss and the task runs. Every
restore asks the same of the local copy, whatever route it reached the
store by: an entry outside the declared outputs, one a `!` entry takes
back, one under the project root's `.git` or `.vx` or its `vx.lock.json`, or one under a
`node_modules` no output glob names fails the whole restore before
anything is written; the entry is dropped and the task runs. Remote
execution (`@vzn/vx-reapi`) writes a remote action's outputs through the
same gate (`restorableOutput`). On the save side a
**symlinked output** is stored as the link, as Turbo and Nx keep it: a
link to a file, to a directory or to nothing comes back as that link,
and no byte of its target is read, so a link a sandboxed task planted to
a file it could not read packs nothing of it. An absolute link
into the workspace is stored, and rewritten on disk, as the relative link
that lands on the same path (Next 16's `.next/node_modules` copy of a
server external package keeps its bin link absolute), so the entry hits
in any checkout. An absolute link out of the workspace, or a link
leading out of it or into `.git` (as text, and on disk: a
link already there before a `..` is followed, so with a committed
`up -> ..` the target `../up/../x` is out), fails the save by name
(the restore's own check, so no entry is stored that every restore refuses), as the config
spells the path (`workspaceFiles output gen/latest`). So does a link
whose target is not valid UTF-8 or holds U+FFFD: read as text it is
another name, and a hit laid the link to that. An entry saved before holds U+FFFD there, and
its restore is refused (a miss). An output that
another process swaps for a link, rewrites or resizes while the save
copies it is not saved: `outputs/dist/a.js changed while it was saved:
it is not the file the task left`. The save checks each file again after
the copy, so the entry never stores a link's target as the file. The clean before exec and restore removes every
file, symlink, FIFO, socket and device the output globs cover (a link is unlinked, never
followed). An output directory that is a symlink (`dist -> real-out`) is
followed by the clean as by the save and restore, named by a glob
(`dist/**`) or a literal (`dist`) alike, so its target is the
output and an entry holds only what its run wrote. Where its target is an output
of the task under its own name (`current -> rel/2` beside `rel/**`), a link
an entry names (`current`) is stored as the link: followed, a hit wrote one
version's files into another's folder (until v57; until v58 for the link
named `current/**`). Where the other entries
name only part of the target (`rel/*.txt`), the link is followed by the save,
and a hit lays a folder in its place. So does a hit for a link below a
wildcard (`dist/**/*.css`, `dist/assets -> ../src/assets`) that leads where
an entry of the task's inputs can match: its files went over the sources. One that
resolves outside the project refuses the task, naming the link, and
nothing is deleted through it; so does one, in either scope, that
resolves into a directory an entry of the task's own `inputs.files` or
`inputs.workspaceFiles` can match below (`dist -> src` under `src/**` or
`**/*.ts`: the clean deleted every untracked source; `dist ->
build-out` under `src/**` stays an output, as does `gen -> src/generated`
under `src/**, !src/generated/**`, whose negation takes the tree back), and so does an
`outputs.workspaceFiles` directory that resolves outside the workspace
(it saved an empty entry under a warning), and so does a project's one
that resolves into a nested project, whose files no scan walks (it
saved an empty entry, and a hit left the output missing). So does one, in
either scope, whose target holds the link itself (`dist -> .`: a clean
deleted every file beside it). So does one, in either scope, that
resolves into the root's own `.git` (any case) or its `.vx`: for the root
project and `outputs.workspaceFiles` those are inside, and `dist -> .git`
under `dist/**` had the clean delete the repository. A recorded row
reached through such a link is never removed either. The clean prunes the directories it emptied (before a miss it keeps
the directory a wildcard glob is rooted at, `dist` for `dist/**`, which may
be mounted or watched, and removes one named itself, `dist` or `dist/`,
unless it is a mount; a glob with no fixed directory, Turbo's `**/dist/**`,
prunes the directories it matches, so `dist/old` goes and `dist` stays:
until 2026-11-23 it pruned none, a miss saved the emptied `dist/old` as
an output and a stray tree there made every later hit restore), so a task whose
output changed shape — `dist/out` a directory one run and a file the
next — restores either entry over the other's tree; a stray the globs
do not cover, or a directory that holds something where the entry holds a
file or a link (an empty one is taken away), that
stands in an entry's way fails the restore naming it, not as a corrupt
artifact (item 1094). A directory on the way that is a
symbolic link OUT of the project (a `dist` made a link after the entry
was saved) is never written through and never replaced — the link is
the user's, and replacing it is the bug nx#37061 reports — so the
restore refuses, naming it: `<dir>/dist is a symbolic link to
<target>, outside <dir> — a cache restore never writes through a link
that leaves its directory. Remove the link and re-run (the restore
puts a real directory there), or stop declaring outputs under it.`
The check runs before each rename and again once all have landed: a
directory swapped for such a link while the renames ran (another
process, a concurrent restore) fails the restore the same way, and the
entries that landed through it are removed from where they went. A
link that stays inside the project is written through, and so is one
whose target is gone: the restore creates the directory it names —
following a chain of links to its end — and writes through it, the
link kept. Whether a link stays inside is decided on where it resolves,
so a dangling link to `../elsewhere` or to an absolute path out of the
project is the same refusal, nothing created outside, and a cycle of
links is refused by name. Nor is a link written through into Git's
metadata: a path that resolves into the project's own `.git` (or the
workspace's, for `outputs.workspaceFiles`), in any case, is refused naming the link (`dist/g -> ../.git` carried
`dist/g/hooks/pre-commit` into `.git/hooks`), and an artifact's own link
into `.git` fails its restore (vercel/turborepo#14808). (A link the output globs themselves cover,
`dist/sub` under `dist/**`, is an output: the clean unlinks it.) Entry NAMES are
validated by vx before anything decides where to write, and a bad
entry anywhere, even the last, rejects the WHOLE archive: the temps
are unlinked and the empty directories the extraction created are
pruned (`tests/archive-security.test.ts`). A backslash in a name is a
name character (vx runs on Linux and macOS; Windows through WSL), so an
output like `dist/back\slash` caches and restores as written.

**Key properties:** one entry is one artifact — a row of `artifacts`
when small, else one file, so eviction is one delete in the rows'
transaction or a single unlink; no per-entry manifest, no separate
`logs/` tree; and every remote takes the same tar.zst bytes, packed from
the local copy when an upload needs them.
An index file SQLite cannot read (a synced folder, a cache copied while a
run wrote it) is replaced by a new one, and the run goes on:
`[vx] the cache index <file> was damaged (…): vx started a new one`. What is
lost is the run history, and the artifacts of a damaged `store.db` are built
again.
The artifact is the record and the index its inventory
(2026-10-06): a lookup reads the row first, and a key with no row whose
`<hash>.tar.zst` is on disk (a `SCHEMA_VERSION` drop, a deleted
`cache.db` or `store.db`) has the artifact indexed again from its own
bytes, checked as a remote's are (its recorded key, its names against
the task's declared outputs), and hits; one that fails the check is a
miss, and the save that follows replaces it. An inline artifact with no
row is indexed the same way, from its bytes, in one transaction; a reset
keeps the `artifacts` table, but deleting `store.db` or `cache.db` by
hand takes the inline artifacts with it. A `.tmp-*` a crashed save
left is never a hit. `vx cache clean` sweeps row-less files. A
row-less artifact may be in use: two vx versions share one store, and
each open drops the other's rows. So the policy judges it as it judges a
row, its file time standing for `accessed_at`: past `--older-than` it goes,
and under `--max-size` it counts, oldest use first with the rows. A hit
renews a file time over an hour old, so the last use is read as the file
time plus an hour. An inline artifact with no row is judged the same
way, its `at` standing for the file time, and `vx info` counts it with
the files. A temp a crashed save left goes once it is an hour
old, and so does a file an inline artifact of its key shadows; nothing
younger than an hour is taken. Re-indexing touches the
artifact's mtime before it links its temp, so the sweep sees that one
fresh too.

A row's `accessed_at` is renewed the same way: a hit renews it only once
it is over an hour old (2026-10-08). Renewing every hit rewrote
2,180 rows at a warm 1,090-package run's close, ~30 ms. So the policy
reads a row's last use as `accessed_at` plus an hour too: an entry used
within `--older-than` is never pruned, and one may stay up to an hour past
it (`tests/cache.test.ts` › "an entry used within the age limit is never
pruned").
Captured output is stored once, in `store.db`'s `entry_stdout`, so a local
hit replays it with pure SQL. An upload packs it into the artifact beside
the outputs.

### SQLite tables

`schema_meta.version` is the gate: an index written by any other
`SCHEMA_VERSION`, earlier or newer, is reset by the first run that opens
it (alpha: no migrations; the index is an inventory,
2026-10-06): every table but `schema_meta` is dropped and recreated,
so each comes back in its current shape (`output_dirs` kept an
earlier vx's columns). The check, drop, re-create
and stamp are one write transaction, so another version's open waits
rather than landing between them; an index already current is opened
without the lock.
A reading verb (`vx why`, `vx last`, `vx info`) leaves it untouched and
says why (item 896; `vx cache clean --dry` previews the reset
instead, item 1083).
That open prints nothing (2026-10-06: the cache is vx's to
keep). The artifacts stay: each is indexed again from its own bytes
when its task next asks for its key (below).

```sql
-- src/index-db/schema.ts (SCHEMA_VERSION = 'v64')
-- With a shared store, entries, entry_stdout, output_files, entry_inputs,
-- store_meta, task_durations, task_outcomes, blob_sizes, plugin_blobs and remote_hits live in its store.db, attached as `store`; the rest is
-- the workspace's cache.db. A named cache dir holds all of them.

CREATE TABLE schema_meta (
  key   TEXT PRIMARY KEY,  -- 'version', 'cache_version', 'store_dir', 'no_notes_till'
  value TEXT NOT NULL
);

CREATE TABLE entries (
  hash         TEXT PRIMARY KEY,  -- the 16-hex xxh3 cache key
  project      TEXT NOT NULL,
  task         TEXT NOT NULL,
  command      TEXT NOT NULL,
  exit_code    INTEGER NOT NULL,
  duration_ms  INTEGER NOT NULL,
  size_bytes   INTEGER NOT NULL,  -- artifact size
  created_at   INTEGER NOT NULL,  -- ms-epoch; when the entry as it stands was written
  accessed_at  INTEGER NOT NULL,  -- ms-epoch; a hit renews it once over an hour old (LRU)
  cpu_ms         INTEGER,         -- v26: the producing execution's usage, from
  peak_rss_bytes INTEGER,         --      the artifact's sidecar (save + ingest)
  run_id       TEXT,              -- v54: the run that wrote it, so `vx last --log` shows a run's own output
  unswept      TEXT                -- v63: its run's root and start, until the run looked at what lies under it again
);
CREATE INDEX entries_task ON entries(project, task, created_at); -- v64: a task's own entries
CREATE INDEX entries_unswept ON entries(hash) WHERE unswept IS NOT NULL;

-- v29: stdout apart from its entry. An UPDATE rewrites a whole record, so
-- the accessed_at bump rewrote each hit's stdout (up to 16 MB): 200 hits
-- of 1 MB cost the run's close 125-150 ms.
CREATE TABLE entry_stdout (
  hash   TEXT PRIMARY KEY,         -- FK entries(hash) ON DELETE CASCADE
  stdout BLOB NOT NULL             -- v52: zstd frame of the captured stdout's UTF-8; no row = ''
);

CREATE TABLE runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  hash                TEXT NOT NULL,   -- '' when the outcome derived no key (see below)
  project             TEXT NOT NULL,
  task                TEXT NOT NULL,
  status              TEXT NOT NULL,   -- success | failed | cache-hit | cache-hit-remote | skipped | aborted
  exit_code           INTEGER NOT NULL,
  duration_ms         INTEGER NOT NULL,
  forward_args        TEXT,             -- salted xxh3 of the JSON-encoded `--` args; null when none
  started_at          INTEGER NOT NULL, -- ms-epoch
  ended_at            INTEGER NOT NULL,
  run                 INTEGER,          -- v53: the run's run_ids row (the view below shows run_id)
  cpu_ms              INTEGER,
  peak_rss_bytes      INTEGER,
  wallclock_start_ns  INTEGER,          -- bigint; serialized as SQLite INTEGER (signed 64-bit)
  wallclock_end_ns    INTEGER,
  cache_hit           INTEGER,          -- 0/1; convenience for flamegraph color
  attempts            INTEGER,          -- v23: attempts a retried task took (>1)
  cached              INTEGER,          -- v25: 1 = declared `cache: true`; 0 = runs every time
  -- v27: why the task failed or was skipped, as the run's footer said it
  -- (items 267–270); NULL where the reason does not apply
  blocked_by          TEXT,             -- a skip's root blocker, or what a task ran behind (a task id)
  timed_out           INTEGER,          -- 1 when vx's own timeout killed it
  sandbox_violations  INTEGER,          -- the sandbox's violation count
  not_ready           TEXT,             -- 'timeout' | 'exited' | 'spawn' (persistent task)
  restored            INTEGER,          -- v31, on a hit: 1 = outputs restored, 0 = up to date
  remote_error        TEXT,             -- v40: each remote read or write of the key that failed
  peak_cores          REAL,             -- v43: most cores one 1 s sampling interval burned
  avg_rss_bytes       INTEGER,          -- v43: mean resident memory over the samples
  placement           TEXT,             -- v44: where an executor ran it; NULL = here
  placement_cores     INTEGER,          -- v44: that machine's cores
  placement_memory    INTEGER,          -- v44: that machine's memory, bytes
  keyless_by          TEXT,             -- v46: the task with no inputs its key folded
  def                 TEXT,             -- v48: the task's definition (command, env.define)
  cpu_share           REAL,             -- v49: the share of a core its threads got there; NULL = 1
  queued_ms           INTEGER,          -- v51: waited ready for a slot; NULL = started at once
  output_bytes        INTEGER,          -- v51: its output files' bytes (hit: restored, miss: saved)
  blocks              INTEGER,          -- v51: tasks downstream of it in the run
  flaky_passes        INTEGER,          -- v51: the flaky record its row quoted; NULL = not flaky
  flaky_failures      INTEGER,          -- v51
  allowed             INTEGER           -- v61: 1 on a failure exec.allowFailures allowed
);

-- Two indexes, both append-only under a run's inserts: every row of a run
-- carries the same run and a started_at newer than everything before it.
-- There is deliberately NO (project, task) index — it scattered every run's
-- rows over one B-tree leaf per pair (a 1,000-hit warm run's record stage
-- went 57–79 ms → 14–19 ms without it) while its readers gained nothing;
-- the history reader bounds its scan by rowid instead (see history.md).
CREATE INDEX runs_started_at ON runs(started_at);
CREATE INDEX runs_run        ON runs(run);

-- v53: each run's id once. As text in every row, the UUIDv7 and its index
-- were a third of what an all-hit run added (500 tasks: 115 KB, now 76 KB).
-- A prune drops ids below the oldest kept row's.
CREATE TABLE run_ids (
  id     INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE      -- UUIDv7 shared across all tasks in one invocation
);

-- v57: a run's cache hits, one packed row for them all, until a reader
-- asks. A `runs` row per hit was 13% of an 8,002-hit no-op, written for a
-- reader that mostly never came. `expandHits` (src/history) writes each
-- out as its `runs` rows, ids `first_id` on, which the run reserved, and
-- the flaky record's first hit of a key; every reader of `runs` has the
-- runs it needs written out first. A plan reads `hit_keys` where
-- it lies. A failing run reads none of them: see `task_outcomes`.
CREATE TABLE run_hits (
  run        INTEGER PRIMARY KEY,  -- the run's run_ids row
  first_id   INTEGER NOT NULL,     -- the runs id of its first hit
  started_at INTEGER NOT NULL,     -- the run's start, ms: a hit's times count from it
  keys       INTEGER NOT NULL,     -- its hit_keys row
  nums       BLOB NOT NULL         -- zstd: a count, 23 float64 per hit, the rare text fields as JSON
);
-- The hits' keys, a JSON [project, task, hash, def] each in task order,
-- under their xxh3: no-op runs of one workspace share one row.
CREATE TABLE hit_keys (
  id   INTEGER PRIMARY KEY,
  keys TEXT NOT NULL
);

-- What readers and `vx last --sql` mean by `runs`: the rows above with
-- run_id in run's place, every column as before. TEMP, made on each open:
-- an older vx resetting this index runs `DROP TABLE runs`, which a view
-- in main would fail. It shadows main.runs; writers name main.runs, and
-- so does a reader with no use for run_id (SQLite keeps the join in an
-- aggregate).
CREATE TEMP VIEW runs AS
  SELECT r.id, r.hash, r.project, r.task, r.status, r.exit_code, r.duration_ms,
    r.forward_args, r.started_at, r.ended_at, k.run_id, r.cpu_ms, /* … every column */
  FROM main.runs r LEFT JOIN main.run_ids k ON k.id = r.run;

-- Every non-group outcome of a run that started gets a row, so
-- `invocations.task_count` plus its `aborted_count` equals `COUNT(*)` here
-- for that run_id: an `aborted` row (a stop or --fail-fast killed it) is
-- in no rate or duration. Two of those outcomes never derive
-- a cache key — a `skipped` task (its upstream failed, so it never probed)
-- and a `persistent` one (a dev server is not cacheable) — and they store
-- `hash = ''`. `''` is impossible for a real key (16 hex chars), so it reads
-- unambiguously as "no key recorded"; the key-diff surfaces (`vx why`'s
-- whyDidThisRerun, the cache-key diff) guard it rather than reporting
-- "inputs unchanged" from two rows that never had inputs to compare.
--
-- A `skipped` row is a task of the run but NOT an execution, so the rate and
-- average aggregates in metrics.ts exclude it: counting a zero-duration
-- non-event would dilute success rate, hit rate and mean duration. The
-- completeness reads (listRuns / getRun / the run-detail timeline) include it.

-- The file-hash memo: a content hash per input file that git could not
-- answer (untracked or dirty), keyed by the stat identity that proves
-- the bytes unchanged. Machine-local; § Cache key derivation step 11.
-- A prune (`vx cache clean` with a bound) drops rows unwritten for
-- 30 days (a memo miss is the whole cost of a dropped row; item 1082).
CREATE TABLE file_hashes (
  path         TEXT PRIMARY KEY,
  mtime_ms     INTEGER NOT NULL,
  size_bytes   INTEGER NOT NULL,
  ctime_ms     INTEGER NOT NULL,
  ino          INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  seen_at      INTEGER NOT NULL
);

-- v42: each task's last key by a probe of the fold up to its files and
-- its files' git records, so a warm task's key is read back, not folded
-- again (src/memo/fold-memo.ts). A pure memo: rows unwritten for 30 days
-- go with a prune.
CREATE TABLE fold_memo (
  task_id TEXT PRIMARY KEY,
  probe   TEXT NOT NULL,
  key     TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);

-- The size of each index blob the enumeration checked against the
-- worktree size git recorded (§ Cache key derivation): fixed for
-- its OID, so a warm run asks git for none. Swept with file_hashes by
-- seen_at, the time the row was written. v38: in the store, so a worktree
-- reads what another learned.
CREATE TABLE blob_sizes (
  oid     TEXT PRIMARY KEY,
  size    INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);

-- v30: the paths an index distrusts, by a hash of the index file and the
-- pathspecs: a warm run reads one row, not one per blob. Swept
-- with file_hashes.
CREATE TABLE blob_verdicts (
  digest  TEXT PRIMARY KEY,
  paths   TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);

-- v16: per-output-file fingerprints, scoped by the entry that produced
-- them — what a hit stats to skip the restore when the tree is already
-- current (§ A current tree). ON DELETE CASCADE follows a prune.
CREATE TABLE output_files (
  entry_hash  TEXT NOT NULL,
  path        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  mode        INTEGER NOT NULL,
  mtime_ms    INTEGER NOT NULL,
  PRIMARY KEY (entry_hash, path),
  FOREIGN KEY (entry_hash) REFERENCES entries(hash) ON DELETE CASCADE
);

-- v28, its own table since v32: inode + ctime THIS workspace saw after
-- the save/restore that last wrote the file (item 886); no row is never
-- current. Apart from the shared entry: two worktrees overwrote each
-- other's stamps and every switch restored. No foreign key (the entry
-- may be the store's); prune and re-save delete what they orphan.
-- v55: and its mtime, since a restore dates a file it writes now. v56:
-- `root`, a hash of the workspace root's real path in a named cache dir
-- (0 in a workspace's own index): clones naming one dir share this
-- index, and overwrote each other's stamps the same way.
CREATE TABLE output_stamps (
  entry_hash  TEXT NOT NULL,
  root        INTEGER NOT NULL,
  path        TEXT NOT NULL,
  ino         INTEGER NOT NULL,
  ctime_ms    INTEGER NOT NULL,
  mtime_ms    INTEGER NOT NULL,
  PRIMARY KEY (entry_hash, root, path)
);

-- Every directory under a whole-subtree output glob, with its mtime as
-- of the last save or restore on THIS machine: unchanged mtimes prove
-- the output SET unchanged without a glob walk. Machine-local — a remote
-- ingest writes none, and the first hit after it walks and records.
CREATE TABLE output_dirs (
  entry_hash  TEXT NOT NULL,
  root        INTEGER NOT NULL,        -- per workspace root, as output_stamps
  path        TEXT NOT NULL,
  mtime_ms    INTEGER NOT NULL,
  PRIMARY KEY (entry_hash, root, path) -- no foreign key since v32, as output_stamps
);

-- v22 (Tier 3): one header row per `vx run` invocation. The `runs`
-- table is per-task; this is the per-invocation record carrying the
-- command, git/CI/host context, and run-level counts. Recorded
-- alongside `runs` and the run's `run_hits` row via recordRunBundle (one
-- transaction).
CREATE TABLE invocations (
  run_id            TEXT PRIMARY KEY,         -- UUIDv7, == runs.run_id
  command           TEXT NOT NULL,            -- full argv, e.g. "vx run build --all"
  requested_tasks   TEXT NOT NULL,            -- JSON string[] of options.tasks
  cache_policy      TEXT NOT NULL,            -- the --cache-policy spec, e.g. "local:rw,remote:r"
  concurrency       INTEGER NOT NULL,
  flow              TEXT,                     -- 'focused' | 'broad' | NULL (programmatic)
  started_at        INTEGER NOT NULL,         -- ms-epoch
  ended_at          INTEGER NOT NULL,
  total_duration_ms INTEGER NOT NULL,         -- wall clock of the whole run
  task_count        INTEGER NOT NULL,         -- non-group, non-aborted tasks recorded
  failed_count      INTEGER NOT NULL,
  hit_count         INTEGER NOT NULL,         -- cache-hit + cache-hit-remote
  hit_local_count   INTEGER NOT NULL,         -- cache-hit
  hit_remote_count  INTEGER NOT NULL,         -- cache-hit-remote
  up_to_date_count       INTEGER NOT NULL DEFAULT 0, -- v31: hits that restored nothing
  restored_local_count   INTEGER NOT NULL DEFAULT 0, -- v31: hits that restored, local layer
  restored_remote_count  INTEGER NOT NULL DEFAULT 0, -- v31: hits that restored, remote layer
  aborted_count     INTEGER NOT NULL DEFAULT 0, -- v59: tasks a stop or --fail-fast killed once started
  exit_ok           INTEGER NOT NULL,         -- 1 if the run's `ok`
  commit_sha        TEXT,                     -- nullable: not a git repo / probe failed
  branch            TEXT,
  dirty             INTEGER,                  -- 1 if worktree had uncommitted changes
  ci                INTEGER NOT NULL,         -- 1 if a CI env was detected
  ci_provider       TEXT,                     -- 'github' | 'gitlab' | 'buildkite' | 'circleci' | 'azure' | 'jenkins' | 'teamcity' | 'generic'
  host              TEXT,                     -- os.hostname()
  os                TEXT,                     -- process.platform
  arch              TEXT,                     -- process.arch
  vx_version        TEXT NOT NULL
);
CREATE INDEX invocations_started ON invocations(started_at);
CREATE INDEX invocations_branch  ON invocations(branch);
CREATE INDEX invocations_ci      ON invocations(ci);

-- v50: what a run said that its runs rows do not hold, for `vx last`
-- (cache/run-notes.ts); `vx last --sql` reads them as it reads runs. Rows
-- of the newest 50 runs that had any, per table (run ids are UUIDv7, so
-- they sort by age); a run with none writes none.
CREATE TABLE steps (                -- vx's steps the run did not wait on (vx:prefetch)
  run_id      TEXT NOT NULL,
  seq         INTEGER NOT NULL,     -- the order they ended
  step        TEXT NOT NULL,        -- 'vx:prefetch'
  duration_ms INTEGER NOT NULL,
  ok          INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE warnings (             -- what the run warned of, colour stripped
  run_id TEXT NOT NULL,
  seq    INTEGER NOT NULL,
  text   TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE failures (             -- a failed task's output (runFailures, vx last --log)
  run_id      TEXT NOT NULL,
  task_id     TEXT NOT NULL,        -- project#task
  dir         TEXT,                 -- v58: its project's dir from the root, '.' for the root
  input_moved TEXT,                 -- the input that changed while it ran
  output      TEXT NOT NULL,        -- plain, masked, first 8 KiB + last 56 KiB
  locations   TEXT NOT NULL,        -- JSON [{ file, line?, col? }]
  sandbox_fix TEXT,                 -- JSON: the allow entries its denials needed
  PRIMARY KEY (run_id, task_id)
);

-- v50: a lockfile claimant's parse (orchestrator/lockfile-claim.ts), one
-- row per lockfile and claimant (an xxh3 of its parsers' source, scope and
-- part), read while version and lock match and replaced when they do not.
-- Read and written on a connection of its own, as its readers (a discover
-- hook, --affected's selection) run before a run opens the index; only an
-- index of this schema that exists is read or written.
CREATE TABLE lockfile_memos (
  file      TEXT NOT NULL,          -- 'pnpm-lock.yaml'
  claimant  TEXT NOT NULL,
  version   INTEGER NOT NULL,       -- the claimant's digest version
  lock      TEXT NOT NULL,          -- xxh3 of the lockfile's bytes
  extras    TEXT NOT NULL,          -- JSON { file: content hash } of the files it names
  importers TEXT NOT NULL,          -- JSON { importer: digest }, or null: a run's read digests nothing
  edges     TEXT NOT NULL,          -- JSON { importer: { deps, peers } }
  recorded  TEXT,                   -- JSON { importer: [dependency name] }
  PRIMARY KEY (file, claimant)
);

-- v22 (Tier 3): the input-fingerprint moat. One row per cache-key
-- component, keyed by the cache-ENTRY hash it belongs to (NOT a run
-- id). Written INSIDE the entry-save transaction on a cache MISS, via
-- INSERT OR IGNORE. A remote hit (an ingest carries none) gets the rows
-- this machine derived its key from: when it restores a file git
-- tracks, and outside CI in the ingest's own transaction, from the
-- derivation the key needed anyway (no describe or write of its own), so
-- `vx why` in any checkout sharing the store can name what moved. A local
-- hit writes nothing here. The "why did this re-run?" diff resolves a
-- run to its task hash (runs.hash), then joins two entries' components
-- over (kind, name), no recompute. v34: one row per entry, the
-- components one JSON array (a row per component cost a b-tree insert
-- each: ~0.5 ms a save at 50 input files). ON DELETE CASCADE sweeps the
-- row when a prune drops the entry.
CREATE TABLE entry_inputs (
  entry_hash TEXT PRIMARY KEY,       -- == entries.hash / runs.hash
  components TEXT NOT NULL,          -- JSON [[kind, name, hash], …] in (kind, name) code-unit order
  files      TEXT,                   -- v62: file_lists.hash of its files; NULL: in components
  FOREIGN KEY (entry_hash) REFERENCES entries(hash) ON DELETE CASCADE
);
-- kind: file|env|runtime|ws-runtime|upstream|package|config|forward|workspace|plugin|format
-- name: file: workspace-rel path; env: var name; upstream: task id; …
-- hash: env|runtime|ws-runtime|forward|plugin: xxh3hex(salt + value); an unset env var: 'unset'

-- v62: a list of 64 or more input files, kept once for every entry keyed on
-- it: a zstd frame of JSON [[name, hash], …]. A clean drops a list with its
-- last entry, and `--max-size` counts it. The same for key_inputs: key_file_lists.
CREATE TABLE file_lists (
  hash  TEXT PRIMARY KEY,
  files BLOB NOT NULL
);
CREATE TABLE key_file_lists (
  hash  TEXT PRIMARY KEY,
  files BLOB NOT NULL
);

-- v60: an uncached run's key components, encoded as entry_inputs'. No
-- entry holds them, so they live beside the run history and go with it
-- (pruned by recorded_at, the run that kept them; a later run keeps them anew).
CREATE TABLE key_inputs (
  hash        TEXT PRIMARY KEY,      -- == runs.hash of an uncached run
  components  TEXT NOT NULL,         -- as entry_inputs.components
  recorded_at INTEGER NOT NULL,
  files       TEXT                   -- v62: key_file_lists.hash, or NULL
);

-- v32: what belongs to the entries, not to one workspace: 'value_salt',
-- the salt entry_inputs digests are taken under, so they compare with
-- another workspace's run. Entries a workspace held before its first
-- commit move here with their salt; a store with another salt keeps its
-- own entry_inputs rows only.
CREATE TABLE store_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- v36: each executed success's duration, appended in the run's history
-- transaction, in the store so every worktree forecasts from it.
-- source: 'branch:<name>'; the forecast reads the newest five per task.
-- v37: 'remote' rows are a default-branch commit's timings a plugin
-- imported, one per (sha, task). A run on a crowded worker (runs.cpu_share
-- < 1) is kept as the time it would take alone: its CPU's wait for a core,
-- cpu/share - cpu, spread over the cores it kept busy (at least one), off
-- its wall time.
CREATE TABLE task_durations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project     TEXT NOT NULL,
  task        TEXT NOT NULL,
  source      TEXT NOT NULL,
  sha         TEXT,
  duration_ms INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  -- v45: a 'remote' row's measured need; NULL on the rest.
  cpu_parallelism        REAL,
  peak_rss_bytes         INTEGER,
  saturated_cores        INTEGER,
  saturated_memory_bytes INTEGER,
  -- v48: the task's definition the row is of (`taskDefinition`)
  def                    TEXT
);
CREATE INDEX task_durations_task ON task_durations(project, task, source, id);
CREATE UNIQUE INDEX task_durations_remote
  ON task_durations(sha, project, task) WHERE source = 'remote';

-- v38: the flaky record (failure-mode.ts), in the store so a key that
-- failed and passed in one worktree and failed in another is flaky in both. Every
-- executed success or failure that names its key (keyed, cached, not run
-- behind a failure), and a key's first hit: a later hit replays a pass on
-- record, so a warm run on passed keys writes no row (one index probe,
-- ~1 ms per 1,000 hits). A local hit is written when a reader writes the
-- kept hits out; until then its entry stands for it: a failure, and an
-- entry being deleted, write the key's entry as a pass at its created_at
-- where the key has none (`recordEntryPasses`). A remote hit, whose entry
-- may not be saved here, is written as the run keeps it. A key's rows are
-- read in recorded_at order: worktrees write them late. Pruned by age with
-- the run history.
CREATE TABLE task_outcomes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project     TEXT NOT NULL,
  task        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  status      TEXT NOT NULL,
  attempts    INTEGER,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX task_outcomes_hash ON task_outcomes(hash, status);

-- v37: a plugin's own entries (`ctx.cache`), by core's key for its
-- name; written once, pruned by age with the run history.
CREATE TABLE plugin_blobs (
  key   TEXT PRIMARY KEY,
  bytes BLOB NOT NULL,
  at    INTEGER NOT NULL
);

-- v47: what a remote's hasMany said it holds, hits only: a key with no
-- row is a miss. A whole hasMany answer rewrites the rows it asked, a GET
-- every remote answers with nothing drops one; pruned by seen_at with the
-- run history.
CREATE TABLE remote_hits (
  hash        TEXT PRIMARY KEY,
  size        INTEGER,
  duration_ms INTEGER,
  seen_at     INTEGER NOT NULL
);

-- v33: an artifact of at most 32 KiB compressed, its exact <hash>.tar.zst
-- bytes, written in the transaction that writes its entry rows. In the
-- store (or a named cache dir's cache.db), and outside every drop a
-- SCHEMA_VERSION reset makes: the artifact is the record.
CREATE TABLE artifacts (
  hash  TEXT PRIMARY KEY,
  at    INTEGER NOT NULL,              -- last use (ms): a row-less sweep's file time
  bytes BLOB NOT NULL
);                                     -- rowid: a hash probe never reads a blob

-- 'layout' = 'a2': the artifacts table's own version; another value
-- drops the table, silently. Nothing else drops it. Read only where
-- the schema was not this vx's, so a layout change bumps the schema.
CREATE TABLE artifacts_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

WAL mode is on; readers don't block writers. In a cache directory on a
network disk, or in a folder shared into a dev container's virtual machine,
the index is a second file without WAL, `cache.shared.db` (`store.shared.db`
in a store): SQLite's WAL works on one machine only. The host of such a
folder keeps `cache.db`, and both share the artifact files. On an SMB share
one process at a time has the index open, so two runs there take turns. `PRAGMA busy_timeout =
5000` makes concurrent `vx run` invocations queue instead of failing
with `SQLITE_BUSY`; the WAL switch on a new index, where SQLite skips
the busy handler, is retried for as long.

> **Trust boundary (Tier 3):** `entry_inputs` stores a digest of each
> value-bearing component — `env`, `runtime`, `ws-runtime`, `forward`
> and `plugin` rows hold `xxh3hex(salt + value)`, an unset env var the
> literal `'unset'` — never the value, so a secret read as a cache input
> does not land in `cache.db` as plaintext. The salt is 128 random bits
> the store draws once (`store_meta` key `value_salt`): `vx why` prints
> these digests, and an unkeyed xxh3 in a public CI log let anyone
> confirm or brute-force a short secret. The "why did this re-run?" diff
> only needs to know a component changed, which the digest tells it.
> `cache.db` still records commands and captured stdout; it is a local,
> gitignored, single-user file.

The Tier-3 tables persist components that were **already fed to
`Cache.key()`** — the cache key derivation is unchanged, so the
`CACHE_VERSION` is NOT bumped (only `SCHEMA_VERSION` rolls to `v22`).
Capture happens as a pure side-channel inside the existing `key()` fold
(`CacheKeyInput.captureInto`), **only on a cache miss** (the warm path
captures nothing), and the rows are persisted with the entry — so a
warm all-cache-hit run does no extra hashing, I/O, or DB writes for the
moat.

### Why SQLite + a single artifact per entry

- **Index queries are fast.** Stats (`SELECT COUNT(*) FROM entries`),
  TTL pruning (`WHERE accessed_at < ?`), per-task lookup
  (`WHERE hash = ?`) all hit a B-tree.
- **A hit costs SQL, not decompression.** Metadata and output live in
  the index; the artifact is only opened when outputs actually restore.
- **One artifact = one wire payload.** Every remote gets one tar.zst per
  entry, whatever form the local copy has.
- **One handle, one schema-meta sentinel.** An older schema drops
  and recreates every table but `schema_meta` (alpha) — there's no migration code to maintain.

## Performance characteristics

- **Hashing cost** on a clean tree is near-zero per file: git index
  OIDs come from the bulk enumeration spawn, so key derivation does no
  file reads. Dirty/untracked files — and any path whose OID is not
  trustworthy (see "Clean filters") — hash in-process (whole-file
  read, behind a `(mtime, size, ctime, ino)` memo). Narrow
  `inputs.files` still helps on heavily dirty trees.
- **Cache read** is three indexed `SELECT`s (the `entries` row, which
  joins whether the artifact is inline, its `output_files` and its
  `output_dirs`), plus a `stat` of the artifact when it is a file.
  Restore copies the entry's files (a tar.zst extract for one kept as
  `.tar.zst`), skipped entirely when the on-disk
  tree already matches. `accessed_at` bumps (only rows over an hour
  old) are batched into one UPDATE at flush time.
- **Cache write** is one copy of the outputs (a tar.zst pack for a small
  entry, or with `cache.store.decompress: false`) + one SQLite
  transaction, which holds a small artifact's bytes itself; a large one
  adds a temp write and an atomic rename. Hashing dominates the run; storage itself
  is cheap. The remote upload (if any) is backgrounded.
- **Claimed root files** (a lockfile plugin's lockfile and settings)
  are read once per `vx run` invocation; after a task that may rewrite
  one ran, one `stat` per file re-checks it (item 750). With no plugin
  claiming one, nothing is read.

## What's NOT in the key (and why)

- **`exec.env.passThrough` _values_.** Would force cache misses across
  machines with different CI flags, regions, or shell prompts. The
  _names_ are in the config hash (step 3) so adding/removing a
  passthrough still bumps the key for affected tasks.
- **Files outside the project directory that aren't declared.**
  Workspace-root configs (`tsconfig.base.json`, etc.) are not
  auto-included — declare them via `inputs.workspaceFiles`
  (root-anchored globs).
- **Gitignored files no entry names.** Vite and Next load `.env`,
  `.env.local`, `.env.[mode]` and `.env.[mode].local` on their own (a
  production build reads `.env.production.local`), and their default
  `.gitignore` ignores `*.local`. A broad glob skips an ignored file,
  `.env*` included, so editing one replays the old build under a hit.
  Name each local file outright and let `.env*` take the tracked ones:
  `files: ['src/**', '.env*', '.env.local', '.env.production.local', '.env.development.local']`.
  `vx lock` and a miss name an ignored file a glob skips. Its bytes are
  hashed, never stored, and a missing file is simply not an input.
  Machines with different files compute different keys, so they miss
  each other's shared entries. `--affected` ignores it (only what git
  sees selects a task), and `vx watch` re-runs on its edit. A probe
  (`runtime: ['cat .env.local 2>/dev/null | cksum']`) still works where
  a command, not a path, decides what to read.
- **Node / Bun / OS / build-tool versions — unless you declare them.**
  The canonical mechanism is `inputs.runtime` /
  `workspaceRuntime` (e.g. `workspaceRuntime: ['node -v']`): the
  command output is resolved live at hash time, so it stays correct
  under the lock. Avoid baking versions via
  `define: { X: execSync(...) }` — that value freezes into the config
  object at lock time and goes stale. The tool a command names is not
  in the key either: one replaced at the same path, or a version
  manager (nvm, Volta, mise) switching it, replays the old output unless a
  probe asks it. A shim picks its version by directory, so a project
  with its own pin probes in `runtime`, which runs in the project; a
  `workspaceRuntime` probe runs at the root.
- **Another language's manifests and lockfiles.** A lockfile plugin
  keys JS dependencies only; name the rest in `inputs.files`: Go's
  `go.mod` and `go.sum`, Rust's `Cargo.toml` and `Cargo.lock`, Python's
  `pyproject.toml`, `uv.lock` and `requirements*.txt`. A sibling a
  `replace … => ../golib` or a path dependency reads is
  `inputs.workspaceFiles: ['golib/**']` beside its read grant. `go build`
  stamps the commit (`vcs.revision`) into the binary, which no input
  holds, so a hit replays the old one: build with `-buildvcs=false`.
- **`.vx/projects.lock`** — globally excluded (v24); also filtered out of
  `--affected` change sets. So are the files `vx lock` and `vx init`
  write beside it: each project's `vx.lock.json` review copy,
  `.vx/.gitattributes`, `.vx/.gitignore` and `.vx/dependencies.lock`.
- **`exec.remote` and `exec.worker`.** Pure PLACEMENT: it decides _where_ a task runs,
  never what it produces, so pinning a task to this machine does not
  bust its cache. It must not — the
  whole contract of a remote executor is that the same command over the
  same inputs yields the same outputs, so a key that moved with
  placement would split your laptop from the worker pool over nothing.

  **`exec.timeout` and `exec.retries` are the deliberate exception** —
  they stay in the key. That asymmetry is easy to misread as an
  oversight, so: a timeout or a retry budget can change _whether the
  task completes at all_, which is a different question from where it
  ran. They were folded in before the placement fields existed, and
  stripping them now would be a `CACHE_VERSION` bump for no correctness
  gain.

- **`run.timeout` / `run.retries`** (flag, variable or workspace). Run
  options, as the flags are: a passing attempt stores the same outputs
  under any limit or budget, and a retry starts clean.

- **Every other setting** (`run.*`, `cache.*`, `lock.*`, `watch.*`,
  `baseBranch`, `inputs.stability.severity`). Each decides how a run
  runs or where an entry lives, never which outputs a save keeps. The
  two that do, `outputs.clean` and `inputs.stability.strategy`, fold
  (step 3).

## Bumping `CACHE_VERSION`

The cache records the version it was written under
(`schema_meta.cache_version`). After an upgrade every cached task
misses once and re-saves, with nothing printed (2026-10-06: the
cache is vx's to keep). The index survives, so the old entries stay
until they age out under `vx cache clean --older-than`; no key derives to them again.

A release needs no bump of its own: the vx version is in every key, so
a vx never reads what another saved. A source checkout's version is
always `0.0.0`, so the bump is what parts two commits run from source,
as this repo's CI is.

Required when:

- A new field is added to the cache key derivation (step list above).
- The order or framing of existing key fields changes.
- The on-disk layout changes (artifact format, entry naming).
- The `CacheEntry` shape changes in a way that affects restore.
- The SQLite schema changes in a way that affects existing rows
  (`SCHEMA_VERSION` also bumps in that case).

Not required when:

- Behavioural changes that adjust _which_ values flow into existing
  key components — those naturally produce different keys for
  affected tasks.
- Changes to WHEN reads/writes fire (policy, prefetch, restore tier,
  background uploads) — key derivation and artifact bytes untouched.
- Doc-only updates.
- Refactors that don't change the bytes fed into the hash.
- A key part leaves the chain: every key moves, so no unchanged key
  holds wrong bytes (`v43` stayed when core stopped folding the
  `workspace:` and `pkg:` parts, 2026-10-14).

`tests/contract-stored-format.test.ts` holds the layout rows: it
records the index's DDL beside `SCHEMA_VERSION` and a fixture
artifact's entries, sidecar and digest, and the tree a save keeps of it,
beside `CACHE_VERSION`
(`tests/contract/stored-format.json`), and fails when either layout
moves under its recorded version. Every bump of either version
regenerates the record
(`VX_UPDATE_CONTRACT=1 bun test tests/contract-stored-format.test.ts`),
which refuses a layout that moved without one.

The bump procedure has a dedicated skill at
`.claude/skills/bump-cache-version/` (used as `/bump-cache-version`).
Files touched, in the skill's order: `src/cache/key-fold.ts` (the constant),
this doc (history), `docs/modules/cache.md` (the quoted version, and the
key/entry shape if it changed), `CLAUDE.md` § Live invariants (the quoted
version — the decision log it once named was retired 2026-09-02),
`docs/STATUS.md` (the entry that says why the bump was needed, or why it
was not), the cache tests, `tests/contract/stored-format.json`
(regenerated, above), and
`private/vx-docs/src/content/docs/docs/upgrading/releases.mdx` (the bump's
breaking footer).

### History

- **`CACHE_VERSION` v57 → v58** (2026-12-23): stored bytes wrong under a key
  the change does not move. A command that adds to a committed output
  could add twice, or start from a build before (after `git stash pop`, under
  Git LFS or `core.autocrlf true`), a make-style one could save an old build,
  and a link declared as `current/**` was stored as a copy of its files.
- **`CACHE_VERSION` v56 → v57** (2026-12-22): stored bytes wrong under a key
  the change does not move. An output that is a link into the task's other
  outputs (`current -> rel/2`) was stored as a copy of its files, and an
  `outputs.workspaceFiles` folder without the `node_modules` its build wrote.
  A task run on a pool saw only its direct dependencies' outputs and none of
  the sources its key folds, and some of its entries were built over an edit
  no key named. A v56 entry may be any of these.
- **`SCHEMA_VERSION` v63 → v64** (2026-12-24), `CACHE_VERSION` unmoved:
  an index finds a task's own entries. Builds that keep their outputs and
  restores into a shared folder read every row before. The index resets once.
- **`SCHEMA_VERSION` v62 → v63** (2026-12-23), `CACHE_VERSION` unmoved:
  `entries` gained `unswept`: each entry its run has not looked under since
  the save says so, not the run for all it saved, so a kill leaves only the
  last builds in doubt. The index resets once.
- **`SCHEMA_VERSION` v61 → v62** (2026-12-22), `CACHE_VERSION` unmoved:
  a long list of input files is kept once (`file_lists`), not in every
  entry's key row: 100 tasks over 2,000 files grew the index by 19.5 MB
  an edit. The index resets once.
- **`SCHEMA_VERSION` v60 → v61** (2026-12-21), `CACHE_VERSION` unmoved:
  `runs` gained `allowed`, a failure `exec.allowFailures` allowed, so
  `vx last` shows it amber and names no rerun for it. The index resets
  once.
- **`SCHEMA_VERSION` v59 → v60** (2026-12-05), `CACHE_VERSION` unmoved:
  the index gained `key_inputs`, an uncached run's key rows, so `vx why`
  names the input that moved the key of a task that saves no entry. The
  index resets once.
- **`SCHEMA_VERSION` v58 → v59** (2026-11-24), `CACHE_VERSION` unmoved:
  `invocations` gained `aborted_count`, the tasks `--fail-fast` killed,
  which have no `runs` row: `vx last` read such a run as fewer tasks than
  its footer, and said nothing of them. The index resets once.
- **`SCHEMA_VERSION` v57 → v58** (2026-11-23), `CACHE_VERSION` unmoved:
  `failures` gained `dir`, the failed task's project directory, so
  `vx last --format json` says where its output's relative paths start.
  The index resets once.
- **`SCHEMA_VERSION` v56 → v57** (2026-11-18), `CACHE_VERSION` unmoved:
  the index gained `run_hits` and `hit_keys`, where a run keeps its cache
  hits packed until a reader asks. A v56 vx reads no hit a v57 run kept
  and prunes the run ids they name, so the index resets once.
- **v55 → v56**: stored bytes wrong under a key the change does not move
  (2026-11-12). A task's output bytes that are not UTF-8 are kept as
  written, in the log and the artifact; a v55 entry holds U+FFFD for them,
  so it is never read. `SCHEMA_VERSION` moved to v56 with it:
  `output_stamps` and `output_dirs` gained `root` in their primary key,
  and a v55 index, which has no such column, failed every run until reset.
- **v54 → v55**: stored bytes wrong under a key the change does not move
  (2026-11-11). No clean deletes a committed file, so a hit cannot replay
  a run that removed one under its outputs: the restore left it, and the
  tree differed from the run's on every hit. Such a run now saves nothing; a v54 entry may be one, so it is never read.
- **v53 → v54**: stored bytes wrong under a key the change does not move
  (2026-11-11). An additive task (item 588) saved only what its run
  added or changed, so an incremental emitter's entry lacked the files
  it found from its own last run and left alone, and a hit over a wiped
  tree restored without them; a v53 entry may lack them, so it is never
  read.
- **v52 → v53**: the tree form's layout (2026-11-10). A tree keeps each
  output at its row's path, with no `.vx-meta.json` and no `outputs/`
  level; a v52 tree read by row path would find a project output named
  `outputs/…` at another output's place, so it is never read.
- **v51 → v52**: stored bytes wrong under a key the change does not move
  (2026-11-07). A sandboxed task could read through a `node_modules`
  that is itself a link (to the workspace root or a sibling project), or
  into a keyed linked package's nested project, and its key folded
  neither; a v51 entry may hold those bytes, so it is never read.
- **v50 → v51**: stored bytes wrong under a key the change does not move
  (2026-10-29). An output ending `/.` stored nothing, and a stored stream
  could keep a secret split across stdout and stderr writes unmasked; a
  v50 entry for either holds those bytes, so it is never read.
- **v49 → v50**: stored bytes wrong under a key the change does not move
  (2026-10-29). Two branches each took v49 for one of the two changes
  below: a store written by one lacks the other's (brace alternatives
  read alone, or `dirModes` in the sidecar), and a v50 read would trust
  it. A v49 entry is never read.
- **v48 → v49**: stored bytes wrong under a key the change does not move
  (2026-10-28). Each brace alternative is read alone: `{dist,lib}` is the
  two trees, and `{./dist,lib}/**` drops the `./`. An output glob folds
  as its text, so a v48 entry for `outputs: ['{dist,lib}']` holds an empty
  artifact under the unchanged key and would restore nothing.
  A hit made each missing output directory with mkdir's
  default, so `chmod 700 dist/keys` came back 0755 after `rm -rf dist` or
  on a fresh checkout, and every user could read the files it kept to
  its owner. The sidecar now keeps `dirModes`, the mode of each output
  directory that withholds a permission 0755 grants, and a hit gives
  each directory it makes that mode, minus the umask as a file's
  (`tests/restore-dir-mode.test.ts`); a directory that stands is left as
  it is. A rename, or a tree entry's copy-out, into one of this user's
  that withholds its own write (`chmod 555`) gives it owner write for the
  commit, then its mode back.
  A v48 artifact keeps none.
- **v47 → v48**: stored bytes wrong under a key the change does not move
  (2026-10-18). A task glob is a standard glob again: `[...]` is a
  character class and `\[id\]` names a route directory, which reverts
  v28. An output glob folds as its text, so `outputs: ['app/[id]/page.js']`
  keeps its key while what it selects changes; a v47 entry under it holds
  the literal route and would restore it.
- **v46 → v47**: the container changes. A file-backed entry is a
  `<hash>.tree/` of plain files (`cache.store`); the tar.zst is packed
  only to upload. A v46 store holds archives a v47 read would not look for.
- **v43 kept** (2026-10-14): core stopped folding the project's
  `package.json` and the root fingerprint files; every key moved, so
  nothing replays wrong bytes and no bump was needed.
- **v44 → v45**: the container changes. The sidecar lists the symlinks
  under the outputs (`links`) and a hit makes them; a v44 artifact holds
  a link to a file as a copy of its target, and a link to a directory
  never cached (keep links, as Turbo and Nx do).
- **v43 → v44**: the container changes. The sidecar lists the empty
  directories under the outputs (`dirs`) and a hit makes them; a v43
  artifact lists none, and its hit left `dist/empty/` out where the miss
  had made it (Growth's parity run: Turbo and Nx restore it).
- **v42 → v43**: stored bytes wrong under an unchanged key (Security
  F4, 2026-10-14). A scoped run stored its local entries under the
  default key, so a later default run on the same disk replayed a PR's
  bytes. A scoped run now stores under the scope's key locally as it
  does remotely; the fix cannot reach an entry already saved that way.
- **v41 → v42**: the stored output became both streams in the order
  the run printed them (`orchestrator/output-log.ts`), so a hit replays
  stderr too. A v41 entry holds stdout alone.
- **v40 → v41**: stored bytes wrong under an unchanged key. An
  output directory linked inside its project was never cleaned, so an
  entry could hold files a run of another key left there. The fix
  cannot reach an entry already saved that way.
- **v39 → v40**: stored bytes wrong under an unchanged key. An additive task's entry a hit replayed over a file the task
  had removed, one that missed a same-size rewrite, and a runtime probe
  answered before its upstream wrote.
- **v38 → v39**: stored bytes wrong under an unchanged key. A
  gitlink whose directory had lost its `.git` but held files listed
  none of them, so an entry built from them sits under the key the
  same directory empty derives.
- **v37 → v38**: stored bytes wrong under an unchanged key. A
  file added under a clean filter that was later removed kept its LF
  index blob, git held it clean by its stat, and the key folded that
  blob while the task read the CRLF bytes. The blob-size check cannot
  reach an entry already saved that way.
- **v36 → v37**: stored bytes wrong under an unchanged key.
  `git status` paired a deleted file with a similar unmerged path as its
  rename source and printed only `UU <path>`, so the file kept its index
  OID and the key folded it while the task ran without it. The fix
  (`--no-renames`) cannot reach an entry already saved that way.
- **v35 → v36**: the container changes. Every artifact ends in a
  `.vx-sum` entry, a CRC-32 over the entries before it, and scan and
  restore refuse one whose sum is absent or wrong: a byte flipped in a
  raw zstd block restored as a hit, undetected. A v35 artifact carries no
  sum, so the bump retires them rather than refusing each on read.
- **v34 → v35**: the container changes (item 943). The sidecar records
  the cache key the artifact was packed under, and ingest refuses bytes
  whose key is not the one it asked for, or that record none. Nothing
  tied an artifact to its key before: a remote layer that answered one
  key with another's bytes (a truncated or colliding key mapping, two
  namespaces mixed) replayed the other task's outputs under a green
  `cache-hit-remote`, probed with project `b` restoring project `a`'s
  `out.txt`. An artifact from v34 records no key, so the bump retires
  them rather than refusing each one on read.
- **v33 → v34**: stored bytes wrong under a key a CORRECT derivation now
  produces (item 750). A root task that rewrote the lockfile mid-run
  (`pnpm install` without `--frozen-lockfile`) let a reader after it save
  a build made against the new install under the key of the lockfile the
  run started with, and that key is exactly what the fixed code derives
  when the tree is back on that lockfile. The fix stops new entries, not
  old ones. Probed, not argued: seeds A then B through the previous
  commit, then A twice through the fixed code under v33 — the last run
  started on lockfile A, installed A, and restored the build made against
  B; under v34 it built A. The item's other two edges poisoned nothing:
  their stale restores happened in runs that saved nothing (a read-only
  policy, a tainted upstream) or saved under a key the 743 re-check
  already guarded.
- **v32 → v33**: stored bytes wrong under a key a CORRECT derivation now
  produces (item 743). The three stale-hit fixes of that item stop new
  poisoned entries, but not the ones already saved: a formatter's entry
  sits under the key of its unformatted input, an uncached `gen`'s
  consumer's under the key of the seed before `gen` ran, an edit-mid-run's
  under the key of the file before the edit — and each of those keys is
  exactly what the fixed code derives when the tree is back in that
  state. Not self-healing, unlike a fix whose old key no correct run
  derives. Probed, not argued: an entry saved by the previous commit's
  formatter, the input checked out unformatted, and the fixed code under
  v32 reported `up-to-date` and left it unformatted; under v33 it runs.
- **v31 → v32**: stored bytes wrong under a key the fix does not change
  (item 739). A declared output whose name is not UTF-8 (`x\xffy`) came
  back from `Bun.Glob` decoded lossily as `x�y`, which names no file, so
  the save packed the tree without it and every hit restored a tree
  missing that file under an unchanged key. vx now refuses such a name
  by name; an artifact saved before the fix is the wrong bytes, so v31
  entries are not trusted.
- **v30 → v31**: stored bytes wrong under a key the fix does not change
  (item 726), v30's shape for a sibling. A sandboxed task that declared
  `cache` was granted every workspace package linked in its
  `node_modules`, so it could import a sibling its key never folded and
  save what it built. The fix withholds that link unless the key answers
  for the package (§ Cross-project boundaries), so the next miss fails
  on the read; but an entry saved before it still hits when only the
  sibling changes. Probed, not argued: an entry saved by the previous
  commit, `@x/ui` edited, then this commit's run under v30 reported
  `up-to-date` and left the old `ui` in `dist/`; under v31 the same run
  misses and fails on the read, with the hint.

- **v29 → v30**: stored bytes wrong under a key the fix does not change
  (item 720). npm and Yarn link every workspace package at the root, the
  task's own included, and the sandbox granted every link target whole,
  so a sandboxed task was handed its own project back whatever its
  `allow.read` said. An undeclared read of its own file ran unreported
  and the result was saved under a key that never saw that file. The fix
  withholds the self-link, so the next miss fails on the read; but an
  entry saved before it hits for as long as only that file changes.

- **v28 → v29**: every key moves, and the bump is for the notice, not
  for wrong bytes (item 682). The key is a seed-chained xxHash3 fold,
  one step per field and per input file, and Bun's xxHash3 reads only
  the low 32 bits of its seed: a bare chain carried 32 bits of state, so
  two input sets whose running digests shared their low halves merged at
  the next step, a stale hit at about 2^-32 per step rather than 2^-64.
  A birthday search over 2^17 values of one env variable found two that
  gave one `Cache.key` in under a second. `xxh3` now feeds the seed
  forward (`xxHash3(part, seed) ^ seed`): states that share their low
  half keep their high-half difference through every later step. The
  old keys were wrong but their stored bytes are not, so the fix alone
  is self-healing; without the bump every entry would miss silently.

- **v27 → v28**: stored bytes wrong under a key the fix does not change —
  the v25/v26 shape (item 667). A bracket in a task glob became a literal
  character; before, `Bun.Glob` read it as a character class. An INPUT
  glob over a route directory folded the wrong files, and that fix is
  self-healing: the file set, and so the key, moves. An OUTPUT glob is
  not: `outputs: ['app/[id]/page.js']` folds as its text, which the fix
  leaves unchanged, and the entries under it hold nothing (or the class's
  namesake `app/i/page.js`). Proven through a real run: an entry written
  by v27 code, read by the fixed code, was a `cache-hit` that cleaned
  `app/[id]/page.js` and restored nothing; under v28 it is a miss, and
  the next hit restores the route.

- **v26 → v27**: the artifact CONTAINER changed, so the stored bytes
  under an unchanged key are no longer readable the same way — the
  layout case, not the wrong-bytes case. Packing moved from a `tar`
  subprocess (with a staged copy of every output and a per-host
  `--format=gnu` / `--format=gnutar` probe) to `Bun.Archive`, and the
  per-entry mode + millisecond mtime that tar headers carried natively
  now ride a `.vx-meta.json` sidecar. Measured on the real `Cache.save`
  path (300 outputs / 12 MB, min-of-5, interleaved arms against a
  `git worktree` of the previous commit): **158 ms → 11 ms** to pack,
  the artifact grows ~7 compressed bytes per output for the sidecar.
  Restore is indistinguishable up to ~12 MB, but on a 150 MB
  incompressible artifact it costs +28% time and +19% peak RSS
  (74 → 95 ms, 575 → 683 MB peak, fresh process per arm): `files()`
  returns entries that OWN their bytes, so they coexist with the
  decompressed tar where the old reader returned views into it. Peak is
  ~4.5× artifact size, up from ~3.8×. The bump is mandatory rather than
  self-healing: a v26 artifact has no sidecar, so a v27 reader would
  restore its outputs mode-0644 and mtime-now — silently wrong on disk
  rather than a miss. Since 2026-09-03 the same layout is written and
  read by vx's own streaming tar code (no bump: the bytes are readable
  either way), and the peak above is history — save, ingest and restore
  hold one chunk now; see § Storage layout.

- **v25 → v26**: the same shape as v25 — stored bytes that are wrong
  under a key nothing about the fix changes — reached by a different
  producer. A task whose child was killed by a shutdown signal reports
  `aborted`, but `aborted` did not propagate to dependents the way
  `failed` and `skipped` do. So a dependent ran against the aborted
  task's PARTIAL outputs, succeeded, and cached what it had built.
  Because a dependent's key folds its upstream's INPUT key — and a
  signal changes no input — that entry sits under exactly the key a
  healthy run derives, and the next run replays it as a green hit with
  exit 0. Reproduced end to end: run 1 killed mid-write leaves
  `PARTIAL`, run 2 is fully healthy and still serves `PARTIAL` from
  cache.

  Making `aborted` propagate stops new poison but cannot reach entries
  already written, and a `LayeredCache` uploads them — so the reach is
  a whole team's shared cache, not one developer's disk. That is what
  makes the trade worth it: one cold rebuild against a class of
  silently-wrong output. The interactive Ctrl-C path was never the
  vector (vx's handler exits before a dependent can cache); the
  reachable ones are an external `kill`, a supervisor, `docker stop`, a
  self-terminating script, and every `handleSignals: false` embedder —
  which includes `vx watch` and the distributed agent loop.

- **v24 → v25**: the ARTIFACT BYTES in every existing entry are wrong
  while the key addressing them is unchanged — the one situation a
  version bump exists for, and the opposite of the recent self-healing
  no-bump cases. Two defects on the pack/restore path, both silent data
  loss on an ordinary cache hit with no attacker involved:
  - **The executable bit was stripped from every cached output.**
    `packArtifact` staged each output with `Bun.write`, which creates
    the destination under the process umask and does NOT carry the
    source's mode, so the tar header recorded 0644 and the restore
    faithfully reproduced 0644. Any build emitting a CLI shim, a
    compiled binary or a generated script worked cold and broke warm —
    including this repo's own `build.bun.*` release binaries. Fixed by
    chmod-ing each staged copy to the source's mode.
  - **Outputs whose archive entry name exceeded 100 bytes were dropped
    on every restore.** POSIX ustar splits such a name into
    `prefix` + `name`; the reader read only `name`, which no longer
    starts with `outputs/`, so the file was neither restored nor
    indexed. Not self-healing: with no `output_files` row, the
    skip-restore check compared a truncated expectation against a
    truncated tree and agreed forever. Threshold is a
    project-relative output path of ~93 chars — ordinary for a modern
    bundler. Fixed by reading `prefix` (gated on the POSIX magic, since
    GNU headers reuse those bytes for atime) AND by packing
    `--format=gnu`, which carries long names in an `L` record.

  The format switch also fixes a working build being reported as
  FAILED: ustar cannot split a single path COMPONENT over 100 bytes and
  exits non-zero ("file name is too long (cannot be split)"), which
  `packArtifact` raised _after_ the task had already succeeded. 120-char
  filenames are legal everywhere and routine in snapshot/fixture trees.

  Shipped with three defence-in-depth fixes that needed no bump of their
  own: `restoreOutputs` now throws instead of returning quietly when the
  artifact is gone or cannot produce an output the index recorded (the
  caller has already wiped the declared outputs by then, so a quiet
  return reported a green hit over an emptied tree — reachable via a
  concurrent `vx cache clean`); the tar reader rejects an entry whose
  declared size runs past the end of the archive (`subarray` clamps, so
  it used to install short, NUL-padded content as a cache hit instead of
  degrading to a miss); and directory entries now get the same
  containment + realpath checks as file entries (`mkdir` follows a
  pre-existing symlink, so directories could be created outside the
  destination). No `SCHEMA_VERSION` bump — no table changed.

- **SCHEMA v23 → v24 (no `CACHE_VERSION` bump)**: `file_hashes` gains
  `ctime_ms` + `ino`. The memo keyed on `(mtime, size)` alone, and its
  row persists across runs, so any producer that preserves mtime —
  `tar -x`, `unzip`, `cp -p`, `rsync --times`, a `SOURCE_DATE_EPOCH`
  generator — got the previous run's digest for genuinely different
  bytes: a stale cache hit. `utimes` cannot suppress ctime
  unprivileged and an atomic write-then-rename changes the inode, so
  the two together close it (git's index keys on ctime+ino+dev for the
  same reason); both come free from the stat already taken. The key
  DERIVATION is unchanged — the memo simply stops answering wrongly —
  so an affected task's key moves from a wrong value to the right one:
  it misses once, re-runs, re-caches. Self-healing, never a wrong hit.
  Landed alongside two other stale-hit fixes that needed no schema
  change: the cache-miss path now marks the outputs `cleanOutputs`
  wiped (it was the only one of four sibling call sites that dropped
  the return, so a deleted output kept a live index OID and stayed in
  a consumer's input set), and `skip-worktree` / `assume-unchanged`
  entries no longer keep a trusted OID (they sit at stage 0 and
  `git status` reports nothing for them, so a sparse-checkout path
  that was absent from disk still counted as an input). The schema
  gate drops + recreates on the version mismatch (alpha, no
  migration), so this costs one cold rebuild.
- **SCHEMA v21 → v22 (no `CACHE_VERSION` bump)**: Tier-3 dashboard
  tables — `invocations` (one header row per `vx run` with command,
  git/CI/host context, and run-level counts, recorded with `runs`
  via `runHistory(cache).recordRunBundle`) and `entry_inputs` (one row per cache-key
  component, keyed by the cache-ENTRY hash — the input-fingerprint
  moat). `entry_inputs` is written **inside the entry-save transaction,
  only on a cache miss** (`INSERT OR IGNORE`), so a warm all-cache-hit
  run writes nothing for the moat — Tier 3 has **zero warm-run cost**.
  The cache KEY derivation is unchanged: these tables persist components
  already fed to `Cache.key()` (captured via a pure side-channel,
  `CacheKeyInput.captureInto`, at the same fold sites — only on a miss),
  so existing artifacts stay valid and `CACHE_VERSION` stays `v24`. The
  schema gate drops + recreates on the version mismatch (alpha, no
  migration).
- **v23 → v24**: exclude `.vx/projects.lock` from the input file set
  globally (`ALWAYS_IGNORE` in `cache/inputs.ts`). The lockfile is
  committed, so git enumerates it, but it's vx's own frozen-config
  metadata — never a task input. Without this, a `vx lock` re-write
  busts every key on a project that globs the root lockfile (a broad
  `**/*` on the root project). Tasks whose `inputs.files` never
  matched it derive byte-identical keys. No SCHEMA bump — only the
  hashed file set changed, not the key layout or on-disk format.

- **v22 → v23**: fold `inputs.runtime` / `workspaceRuntime`
  command output into the key (two namespaced sections after
  env-values). The command _strings_ stay in the config hash (step 3);
  their combined trimmed stdout+stderr is resolved live at hash time
  and folded as `runtime-values:` (project-cwd) and `ws-runtime-values:`
  (root-cwd) sections, each `command\0output`. No SCHEMA bump — only
  `Cache.key` derivation gained two sections; the on-disk format is
  unchanged. Tasks declaring neither field fold a `:0` count for both
  and derive byte-identical keys to before the bump.

- **v21 → v22: pure-input transitive** (+ SCHEMA v21): reverted the v21
  output-fold. Downstream keys fold the upstream's **input key** (its
  own task hash) — a pure function of the filesystem, like Turbo/Nx.
  No output content participates in any cache key. **Early cutoff is
  gone**: an upstream that re-executes (comment edit, env change) but
  reproduces byte-identical output now still re-runs its dependents.
  This was a deliberate simplification — cutoff is rare in practice
  and not worth the cascade complexity (it forced output content into
  keys, which blocks any upfront/batched probe). **Multi-state is
  preserved**: branch ping-pong A→B→A still re-hits, because the
  upstream's _input_ differs per state and folds transitively into
  every dependent key. SCHEMA v21 drops the now-unused `outputs_hash`
  column; `CacheLayer.save` returns `void`.

- **v20 → v21: early cutoff** (+ SCHEMA v19, **reverted in v22**):
  downstream keys folded the upstream's output content identity
  (`outputsHash`) instead of its task hash. Removed — see v22.

- **v7 → v8** (PR #2): folded `forwardArgs` into the key for CLI
  argument-forwarding alignment.
- **v8 → v9** (PR #3): `TaskConfig` shape changed — `exec` collapsed
  from an array to a single command, `tasks` nested under `run`.
- **v9 → v10** (PR #7): on-disk layout switched from per-entry
  `meta.json` + `outputs/` directory to a workspace-wide `cache.db`
  (SQLite) plus output files directly at `<hash>/` and log files at
  `logs/<hash>.{stdout,stderr}`. Adds run history for `vx info`.
  Removes the per-entry manifest.
- **v10 → v11** (PR #19): analytics columns added to the `runs`
  table: `run_id` (UUIDv7), `cpu_ms`, `peak_rss_bytes`,
  `wallclock_start_ns` / `wallclock_end_ns`, `cache_hit`. All
  nullable; directly queryable via `sqlite3 cache.db`. The on-disk
  `<hash>/` layout itself was unchanged.
- **v11 → v12** (PR #42): project's `package.json` bytes folded into
  every task's cache key implicitly. Matches Turbo / Nx "implicit
  dependencies" behavior — a `package.json` dep change invalidates
  the project's tasks even when `inputs.files` is narrow and
  doesn't cover the file.
- **v12 → v13** (PR #65): per-entry on-disk layout unified. Outputs
  moved from `<hash>/<rel>` (mixed with metadata) to
  `<hash>/outputs/<rel>`; stdout / stderr moved from the sibling
  `logs/<hash>.{stdout,stderr}` into `<hash>/stdout` and
  `<hash>/stderr`. Eviction collapses to a single `rm -rf <hash>/`.
  Also dropped the runner's `logs/<run_id>/<project>__<task>.{stdout,stderr}`
  dump — output is already streamed live, surfaced on the outcome
  object, and the cache entry covers successful runs; CI captures
  parent stdout natively. The duplicate sibling dump was pure
  redundancy.
- **v13 → v14**: file enumeration switched from a `Bun.Glob` walker
  with our own `ignore`-library filter to `git ls-files --cached
--others --exclude-standard`. Matches what Turborepo and Nx both do
  at the bottom of their hash pipelines. Side-effects user-visible:
  (a) nested `.gitignore` patterns are anchored to the gitignore's own
  directory, fixing the v13 footgun where `pkg/.gitignore: src/skip.ts`
  was misinterpreted as `<workspaceRoot>/src/skip.ts`; (b)
  `.git/info/exclude` and global excludes participate; (c)
  untracked-but-not-ignored files enter inputs immediately (no
  `git add` required). (The non-git fallback walker was later removed
  entirely — vx hard-requires git; a non-repo workspace gets a clean
  `UserError` telling the user to `git init`.)
- **v14 → v15**: cache-key hash swapped from SHA-256 (via
  `Bun.CryptoHasher`) to xxHash3 (via `Bun.hash.xxHash3`). Key strings
  shrink from 64 hex chars to 16, matching Turbo's xxh64 output width;
  derivation is ~5× faster, dominating the cache-warm path that
  hashes hundreds of input files. xxHash3 has no streaming Hasher
  API, so `Cache.key()` chains via the seed parameter (each
  `xxh3(part, prevDigest)` folds one field into the running digest)
  and `hashFileFromDisk` reads the whole file before hashing — fine
  for source files (typically < 1MB each); the throughput win
  outweighs the memory hit. `SCHEMA_VERSION` bumps to `v15` at the
  same time (PR #86 already took `v14` for the tar.zst artifact
  layout): the `file_hashes.sha256` column is renamed to
  `content_hash`, and the schema-mismatch path now `DROP`s the stale
  tables before `CREATE TABLE IF NOT EXISTS` runs so the rename
  actually takes effect on existing DBs. Non-cryptographic by design
  — cache keys never need collision resistance against an adversary,
  just uniqueness across honest inputs.
- **v15 → v16** (PR #86 series): artifact storage moved to a single
  compressed `<hash>.tar.zst` per entry; the manifest.json entry was
  dropped (file fingerprints live in the `output_files` table).
- **v16 → v17**: artifact narrowed to exactly `stdout` +
  `outputs/<rel>` — no `meta.json`, no stderr (only successful runs
  are cached and their stderr is near-always empty noise). Local and
  remote layers transport the same bytes end-to-end; entry metadata
  lives solely in SQLite.
- **v17 → v18**: env-value folding in `Cache.key()` switched its
  name/value delimiter from `=` to `\0`. `${n}=${v}` was ambiguous —
  `("A", "B=C")` and `("A=B", "C")` folded identical bytes. Env names
  containing `=` are unreachable from a real POSIX environ, so this
  is contract hardening rather than a field bug, but the key
  derivation's stated invariant is unambiguous part boundaries —
  now it holds everywhere (file inputs already used `\0`).
- **v18 → v19**: `'^task'` dependsOn expansion switched from
  transitive-deps to nearest-holder frontier semantics (Turbo/Nx
  direct-deps parity, plus vx's sparse bridging through deps that
  don't declare the task). Task graphs lose the redundant deep edges,
  so the filtered-upstream-hash set (step 8) shrinks for any task
  whose deps chain `'^task'` themselves — same inputs now derive a
  different key. Reachability/ordering is unchanged whenever holders
  chain `'^task'` (the universal pattern); a holder that doesn't is
  now the documented stopping point. No on-disk format change.
- **v19 → v20**: input-file content hashes switched from xxh3 to
  **git blob OIDs** (Turbo's technique). The bulk enumeration spawn
  became `git ls-files -s --others --exclude-standard` — `-s` lines
  carry `<mode> <oid> <stage>\t<path>` for tracked files, so one
  spawn yields the file list AND the index OIDs; a second
  `git status --porcelain -z` spawn prunes OIDs for paths whose
  working tree diverges from the index (renames drop both sides;
  stage>0 conflict entries never get one; symlinks did not either
  until 2026-09-09, when the fallback started hashing a link the way
  the index does). A clean
  tree's key derivation does zero reads / stats / SQLite per file.
  Everything else falls back to `Cache.memo.hashFile`, which now computes
  the identical blob OID in-process (object format auto-detected via
  `git rev-parse --show-object-format`, sha1 default) behind the
  existing mtime+size memo. `SCHEMA_VERSION` bumps to `v18` in the
  same change: pre-v20 `file_hashes.content_hash` rows store 16-hex
  xxh3 digests that must not leak into the OID domain through the
  memo. File-set visibility semantics are unchanged (verified: the
  `-s --others` path set is identical to `--cached --others`,
  including staged-but-deleted files and per-stage conflict
  duplicates).
