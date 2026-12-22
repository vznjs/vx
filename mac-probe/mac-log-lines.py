#!/usr/bin/env python3
"""mac-log-lines.py <vx checkout>: trial fix, cause 1 of the missed refusals: patch the installed runtime to read every record of a chunk (and halves across chunks). Works on that checkout's node_modules only."""
import sys,os
p=os.path.realpath(sys.argv[1]+'/packages/vx-sandbox/node_modules/@anthropic-ai/sandbox-runtime')+'/dist/sandbox/macos-sandbox-utils.js'; s=open(p).read()
if 'takeRecord' in s: print('patched already'); sys.exit()
a="    logProcess.stdout?.on('data', (data) => {\n        const lines = data.toString().split('\\n');\n"; assert a in s
s=s.replace(a,"""    // One record is its `Sandbox:` line and the `CMD64_` line after it; a chunk
    // holds any number of them, and may end inside one.
    let rest = '';
    let held = [];
    logProcess.stdout?.on('data', (data) => {
        const all = (rest + data.toString()).split('\\n');
        rest = all.pop() ?? '';
        for (const line of all) {
            if (line.includes('Sandbox:') && line.includes('deny')) held = [line];
            else if (line.startsWith('CMD64_') && held.length > 0) {
                takeRecord([...held, line]);
                held = [];
            }
        }
    });
    const takeRecord = ((lines) => {
""",1)
os.unlink(p); open(p,'w').write(s)  # a new file: bun hard-links this one into every checkout and its cache; print('patched',p)
