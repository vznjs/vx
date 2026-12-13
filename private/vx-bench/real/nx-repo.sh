#!/bin/bash
# vx (compiled binary, on the vx.config.ts files `bunx @vzn/vx-migrate
# --from nx` wrote from the repo's own Nx graph) against the repo's own Nx,
# on a real Nx monorepo. The arms of turbo-repo.sh, in its order:
#   cold     caches AND outputs wiped — every task executes
#   restore  outputs wiped, caches intact — every task a hit, outputs come back
#   noop     nothing wiped — every task a hit over intact outputs
#   noop2    the same again
#
#   real/nx-repo.sh <repo> <vx-binary> "<tasks>" [reps]
#
# Or with `plugins: [nx()]` in .vx/workspace.mjs and nothing written
# (2026-09-27). Otherwise the repo must be installed, its graph exported
# (`nx graph --file=.nx/workspace-data/project-graph.json`) and migrated
# (`bun packages/vx-migrate/src/bin.ts --from nx` from the repo root),
# so the vx.config.ts files sit beside the package.json files; they are
# untracked, not ignored, and survive the clean. Rows print as
# `<tool> <arm> <ms> exit=<code>`; each arm's log is kept beside the repo
# as .vx-bench-<tool>-<arm>.log.
#
# Nx runs with NX_DAEMON=false (the bench measures the runner, not a
# resident process the repo's CI would not have either) through the
# repo's own `node_modules/.bin/nx`. Its local cache is `.nx/cache`
# (older releases: `node_modules/.cache/nx`); its graph cache lives in
# `.nx/workspace-data` and is wiped with the task cache on a cold arm. FILTERS scopes both tools alike:
# a pattern is a project for vx `--filter` and nx `--projects`; a
# negated one (`!examples/*`) is vx `--filter '!…'` and nx `--exclude`.
# NX_ARGS / VX_ARGS add what the repo's own script passes.
set -u
# A shell's BUN_OPTIONS (`--smol`) changes the runtime every vx arm times
# (bench-env.ts); the arms run without it.
unset BUN_OPTIONS
# vx's store is per user under ~/.cache/vx/stores/<repo id>/ since 2026-10-06, where the
# cold arm's cache wipe never reached it: reps 2+ of a cold arm were all hits.
# A named cache dir holds everything inside the repo.
export VX_CACHE_DIR=.vx/cache
R=$1; VX=$2; TASKS=$3; REPS=${4:-3}
FILTERS=${FILTERS:-}; NX_ARGS=${NX_ARGS:-}; VX_ARGS=${VX_ARGS:-}
vx_scope=(--all); nx_scope=()
if [ -n "$FILTERS" ]; then
  vx_scope=(); projects=""; excludes=""
  set -f
  for f in $FILTERS; do
    vx_scope+=(--filter "$f")
    # vx spells a directory selector `./examples/**`; nx takes `examples/**`.
    g=${f#!}; g=${g#./}
    case $f in
      !*) excludes="${excludes:+$excludes,}$g" ;;
      *) projects="${projects:+$projects,}$g" ;;
    esac
  done
  set +f
  [ -n "$projects" ] && nx_scope+=(--projects="$projects")
  [ -n "$excludes" ] && nx_scope+=(--exclude="$excludes")
fi
cd "$R"
# `.vx-bench-bin/` beside the repo, when present, holds the package
# manager the repo pins (`packageManager`): corepack's shims resolve it by
# fetching the registry, which vx's isolated task env (no proxy variable)
# cannot and which costs every spawn under either tool; a developer with
# the pinned pnpm or yarn installed is the footing both tools get.
export PATH="$R/.vx-bench-bin:$R/node_modules/.bin:$PATH"
# Local runner against local runner: a repo's `nxCloudId` would have Nx
# fetch its cloud client on every run (and fail to, behind this egress).
export NX_DAEMON=false NX_NO_CLOUD=true
# Nx 23 keeps its task cache and database per user, under
# `~/.nx/<workspace id>/`, outside anything the repo's clean sees: a
# second cold arm read 85 of 85 hits from it (router, 2026-09-11).
# Pinning the directory turns that sharing off and puts the cache where
# older releases kept it — the same disk, wiped by `wipe_nx_cache`.
export NX_CACHE_DIRECTORY="$R/.nx/cache"
# Everything git ignores except the installs, the two caches and the
# arm logs; see turbo-repo.sh for why less than this leaks between arms.
wipe_outputs() {
  git clean -fdXq -e '!node_modules' -e '!**/node_modules/**' -e '!.vx' -e '!.vx/**' \
    -e '!.env*' -e '!.yarn' -e '!.yarn/**' -e '!.husky' -e '!.husky/**' -e '!.nx' -e '!.nx/**' \
    -e '!.vx-bench-*'
}
wipe_nx_cache() { rm -rf .nx/cache .nx/workspace-data node_modules/.cache/nx; }
# Not all of `.vx`: the workspace file and the lock every run reads live there.
wipe_vx_cache() { rm -rf .vx/cache; }
ms() { date +%s%N; }
run_vx() { "$VX" run $TASKS "${vx_scope[@]}" $VX_ARGS > ".vx-bench-vx-$1.log" 2>&1; echo $?; }
run_nx() { node_modules/.bin/nx run-many -t $TASKS "${nx_scope[@]}" $NX_ARGS > ".vx-bench-nx-$1.log" 2>&1; echo $?; }
time_arm() {
  local t0 t1 code
  t0=$(ms); code=$(run_"$1" "$2"); t1=$(ms)
  echo "$1 $2 $(( (t1 - t0) / 1000000 )) ms exit=$code"
  # The next rep's same arm overwrites the log: a failed rep keeps its own
  # copy (astro's cold rep 1 exited 1 and its cause was lost, 2026-10-09).
  [ "$code" = 0 ] || cp ".vx-bench-$1-$2.log" ".vx-bench-$1-$2.fail-$t0.log"
}
# Every vx run loads configs only from `.vx/projects.lock`, taken once here
# before any arm; a config edited after it is re-locked by running this
# script again, never inside a rep. A lock that fails ends the bench.
"$VX" lock || exit 1
SKIP_ARMS=${SKIP_ARMS:-0}
arm_index=0
arm() { # tool name pre-steps...
  local tool=$1 name=$2; shift 2
  local i=$arm_index; arm_index=$(( arm_index + 1 ))
  [ "$i" -lt "$SKIP_ARMS" ] && return
  for pre in "$@"; do $pre; done
  time_arm "$tool" "$name"
}
# A warm arm is one sample of a run under 100 ms on small repos, and the box
# swings it by 15 ms: three samples crowned whichever tool drew the lucky
# one (solid, 2026-11-18: vx lost restore 94 / 75 ms over 3 reps and won
# it 62 / 69 ms over 30). So each rep times the warm arms in rounds, the
# tools' order flipped every round, until WARM_ROUNDS rounds or
# WARM_BUDGET_MS of them: a fast repo gets ten samples, a slow one one.
WARM_ROUNDS=${WARM_ROUNDS:-10}; WARM_BUDGET_MS=${WARM_BUDGET_MS:-20000}
warm() { # tool
  arm "$1" restore wipe_outputs
  arm "$1" noop
  arm "$1" noop2
}
for _ in $(seq 1 "$REPS"); do
  # Each cold arm wipes its own tool's cache: the other's stays for its warm rounds.
  arm vx cold wipe_outputs wipe_vx_cache
  arm nx cold wipe_outputs wipe_nx_cache
  round=0; t0=$(ms)
  while [ "$round" -eq 0 ] || { [ "$round" -lt "$WARM_ROUNDS" ] &&
    [ $(( ($(ms) - t0) / 1000000 )) -lt "$WARM_BUDGET_MS" ]; }; do
    if [ $(( round % 2 )) -eq 0 ]; then warm vx; warm nx; else warm nx; warm vx; fi
    round=$(( round + 1 ))
  done
  SKIP_ARMS=0; arm_index=0
done
