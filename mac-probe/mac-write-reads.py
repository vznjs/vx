#!/usr/bin/env python3
"""mac-write-reads.py <vx checkout>: trial fix: on macOS a write grant is a read grant too, as schema.md says and as Linux does. Patches that checkout's packages/vx-sandbox/src/seatbelt.ts."""
import sys
p=sys.argv[1]+'/packages/vx-sandbox/src/seatbelt.ts'; s=open(p).read()
a="  return {\n    ...config,\n    filesystem: {\n      ...fs,\n      denyRead:"; assert a in s
s=s.replace(a,"  const writes = fs.allowWrite\n    .filter((p) => seatbeltSpells(p, 'write', false))\n    .map((p) => patternOnly(literal(p)))\n"+a,1)
b="[...new Set(fs.allowRead.flatMap(read))]"; assert b in s
s=s.replace(b,"[...new Set([...fs.allowRead.flatMap(read), ...writes])]",1)
open(p,'w').write(s); print('patched',p)
