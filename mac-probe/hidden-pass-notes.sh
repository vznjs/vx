# a cached task passes on its fallback because the sandbox hid one of its own inputs behind a link: is it said, is it saved
. "$(dirname "$(readlink -f "$0")")/mk.sh"
mkdir -p shared/D/s a/F; echo real >shared/D/f; echo real >shared/D/s/h; ln -s ../../shared/D/f a/F/f; ln -s ../../shared/D/s a/F/s; ln -s ../shared/D a/L
t(){ rm -rf ~/.cache/vx .vx/cache; cat >a/vx.config.mjs <<P
export default { tasks: { t: { exec: { command: '$1', sandbox: { allow: { read: [$2] } } }, cache: true, inputs: { files: [$3], workspaceFiles: [${4:-}] }, outputs: { files: [] } } } }
P
echo "## $1 | read $2 | inputs $3 $4"; vx lock 2>&1 | \grep -A3 ✗ | cut -c1-400; vx run a#t --output-logs full 2>&1 | \grep -vE '^$|┌─|^a \$|Summary|projects|tasks|info|time' | cut -c1-420; }
for g in "'src/','F/'" "'src/','F/**'" "'src/','F/f'" "'src/','L/'" "'src/','L/s/'" "'.'"; do t 'cat F/f 2>/dev/null || echo fallback' "$g" "'F/**'"; done
t 'cat F/s/h 2>/dev/null || echo fallback' "'F/'" "'F/**'"
t 'cat L/f 2>/dev/null || echo fallback' "'L/s/'" "'src/**'" "'shared/**'"
t 'cat F/f 2>/dev/null || echo fallback' "'F/'" "'F/**'" "'shared/**'"
t 'test -f F/f && echo yes || echo fallback' "'F/'" "'F/**'" "'shared/**'"
t 'ls L; true' "'src/','L/s/'" "'src/**'" "'shared/**'"
