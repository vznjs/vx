#!/bin/bash
# idle-local.sh [s=400] : a sandboxed task holds a TCP and a WebSocket-like connection to a local server, says nothing for s seconds, then talks again.
. "$(dirname "$0")/mk.sh"; N=${1:-400}
cat >srv.mjs <<'X'
import net from 'node:net';net.createServer({allowHalfOpen:false},s=>{s.on('error',()=>{});s.on('data',d=>s.write('echo '+d))}).listen(47391,'127.0.0.1')
X
node srv.mjs & P=$!
cat >a/c.mjs <<X
import net from 'node:net';const s=net.connect(47391,'127.0.0.1');const t=Date.now();const l=m=>console.log(Math.round((Date.now()-t)/1000)+' s',m)
s.on('data',d=>{l(String(d));if(String(d).includes('two'))s.end()});s.on('error',e=>{l(e.code);process.exit(1)});s.on('close',()=>{l('closed')});s.write('one');setTimeout(()=>s.write('two'),$N*1000)
X
echo "export default { tasks: { box: { exec: { command: 'node c.mjs', sandbox: { allow: { read: ['.'], network: ['localhost:47391'] } } } } } }">a/vx.config.mjs
vx lock >/dev/null || exit; vx run a#box --output-logs full; echo "vx exit $?"; kill $P
