#!/usr/bin/env python3
"""mac-shells-fix.py <vx checkout>: trial fix for here-documents (macOS bash 3.2, zsh everywhere) and Bun on Intel Macs. Patches that checkout's packages/vx-sandbox/src/runtime.ts."""
import sys
p=sys.argv[1]+'/packages/vx-sandbox/src/runtime.ts'; s=open(p).read()
a="    const rules = [\n      ...macProfileRules(args.config),"; assert a in s
s=s.replace(a,"""    const rules = [
      // macOS's own bash (3.2) writes a here-document to the system temp
      // folders and never to $TMPDIR; refused there, it falls to the cwd.
      '(allow file-write* (literal "/private/tmp") (literal "/private/var/tmp"))',
      '(allow file-read* file-write* (regex #"^/private/(var/)?tmp/sh-thd-[0-9]+$"))',
      // What the CPU can do, read by Bun on an Intel Mac at every start.
      '(allow sysctl-read (sysctl-name "hw.l3cachesize") (sysctl-name-prefix "hw.optional."))',
      ...macProfileRules(args.config),""",1)
b="const inTmp = `export TMPDIR=${shellQuote(tmp)}; ${alsoTmp"; assert b in s
s=s.replace(b,"const inTmp = `export TMPDIR=${shellQuote(tmp)}; export TMPPREFIX=\"$TMPDIR/zsh\"; ${alsoTmp",1)
open(p,'w').write(s); print('patched',p)
