#!/bin/sh
# npm launcher for a vx command: the published package's `bin`. It execs the
# platform package's prebuilt binary straight from the shell, since Node's
# own start was ~40 ms of every `vx` call made through node_modules/.bin
# (45-53 ms against 12-14 ms for `vx --version`, 2026-10-12). Anything it
# cannot settle (no sibling platform package, musl, an unknown platform)
# goes to launcher.cjs, which resolves through Node and owns the fallbacks
# and the error messages.
#
# Published, this script and npm-launcher.cjs are ONE file, launcher.cjs
# (scripts/build-npm.ts): this part sits in a JS block comment, so the
# script must never hold a star then a slash. Yarn 2+ runs every package
# bin through `node`, whatever it holds: a bin named `.sh` died there with
# ERR_UNKNOWN_FILE_EXTENSION before vx started. Started by the kernel, sh
# reads the first line as `:` and never parses past its last `exec`.

# The real file: npm's .bin entry is a symlink to it. Parameter expansion,
# not dirname/basename, and no `cd`: each fork is a millisecond, and the
# kernel resolves `<dir>/..` through a symlinked directory (pnpm's
# node_modules/@vzn/vx) to its real parent on its own.
self=$0
hops=0
while [ -L "$self" ] && [ "$hops" -lt 40 ]; do
  hops=$((hops + 1))
  target=$(readlink "$self")
  case $target in
    /*) self=$target ;;
    *) self=${self%/*}/$target ;;
  esac
done
case $self in
  *[/]*) here=${self%/*} ;;
  *) here=. ;;
esac
base=${here##*[/]}
scope=${here%/*}
scope=${scope##*[/]}

# A global vx hands off to the project's own (2026-10-13): the
# workspace root's node_modules/<scope>/<name>, through its .bin entry. The
# root is the first directory holding a .vx/workspace.* from the working
# directory up to the git top-level (handoff.ts workspaceFile, the same
# rule). One hop (VX_HANDED_OFF, which also names this launcher), never to
# this package itself (`-ef`: same inode, so a pnpm symlink counts as
# itself). Shell tests and builtins only, no fork per level. `vx upgrade -g`
# moves only this global vx, so it never hands off (2026-10-16).
stay=
if [ "${1-}" = upgrade ]; then
  for a in "$@"; do
    case $a in -g | --global) stay=1 ;; esac
  done
fi
if [ -z "${VX_HANDED_OFF-}" ] && [ -z "$stay" ]; then
  d=$PWD
  while :; do
    root=
    for ext in ts mts js mjs cts cjs; do
      # Any entry, a broken link or a directory too: vx refuses it there.
      if [ -e "$d/.vx/workspace.$ext" ] || [ -L "$d/.vx/workspace.$ext" ]; then
        root=${d:-/}
        break
      fi
    done
    if [ -n "$root" ]; then
      bin=$d/node_modules/.bin/$base
      # -O: a vx another user planted would run as you.
      if [ -d "$d/node_modules/$scope/$base" ] && [ ! "$d/node_modules/$scope/$base" -ef "$here" ] && [ -e "$bin" ] && [ -O "$bin" ]; then
        # One that lost its mode bits is named, as the compiled binary names it.
        if [ ! -x "$bin" ]; then
          echo "vx: cannot start the project's vx, $bin: it is not an executable file. Reinstall the workspace's dependencies." >&2
          exit 126
        fi
        VX_HANDED_OFF=$self
        export VX_HANDED_OFF
        exec "$bin" "$@"
      fi
      break
    fi
    [ -z "$d" ] && break
    # A submodule's .git file points into its superproject's .git/modules:
    # the walk goes on to the superproject.
    if [ -d "$d/.git" ]; then
      break
    elif [ -f "$d/.git" ]; then
      read -r gitdir <"$d/.git" || :
      case $gitdir in
        *.git/modules/*) ;;
        *) break ;;
      esac
    fi
    d=${d%/*}
  done
fi

key=
loader=
case $(uname -sm) in
  'Linux x86_64') key=linux-x64 loader=/lib64/ld-linux-x86-64.so.2 ;;
  'Linux aarch64' | 'Linux arm64') key=linux-arm64 loader=/lib/ld-linux-aarch64.so.1 ;;
  'Darwin x86_64') key=darwin-x64 ;;
  'Darwin arm64') key=darwin-arm64 ;;
esac

# The platform package sits beside this one under npm, pnpm and Bun
# (node_modules/@vzn/vx-<key>), or under this package's own node_modules
# when npm could not hoist it. The nested one first, as Node resolves:
# npm nests it only when the slot beside holds another release. The glibc
# binary needs its loader (musl has none); launcher.cjs names that cause.
# JSC's top JIT tier off, as a binary run by hand restarts itself to set
# (handoff.ts retierJit): set on the exec, it costs nothing. One the user
# set is theirs.
if [ -z "${BUN_JSC_useFTLJIT+x}" ]; then
  BUN_JSC_useFTLJIT=false
  VX_JIT_TIERED=1
  export BUN_JSC_useFTLJIT VX_JIT_TIERED
fi
if [ -n "$key" ] && { [ -z "$loader" ] || [ -e "$loader" ]; }; then
  for bin in "$here/node_modules/$scope/$base-$key/$base" "$here/../$base-$key/$base"; do
    if [ -x "$bin" ]; then exec "$bin" "$@"; fi
  done
fi
exec node "$here/launcher.cjs" "$@"
