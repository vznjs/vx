# The sandbox on another distribution, as a container on a machine with Docker. bash distros.sh <image> <checkout>   (host: bun, node, docker)
IMG=$1 CO=$2 H=$(cd "$(dirname "$0")"; pwd); B=$(dirname "$(readlink -f "$(command -v bun)")") N=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
cat > /tmp/in-distro.sh <<'X'
export PATH=/hb:/hn/bin:$PATH
P="bubblewrap socat strace ripgrep git python3 which findutils procps"
if command -v dnf >/dev/null; then dnf install -y -q epel-release >/dev/null 2>&1; dnf install -y -q --skip-broken --setopt=install_weak_deps=False ${P/procps/procps-ng} python39 perl openssl curl tar shadow-utils >/tmp/i 2>&1 || tail -3 /tmp/i
elif command -v pacman >/dev/null; then pacman -Sy --noconfirm --needed ${P/procps/procps-ng} python perl openssl curl tar >/tmp/i 2>&1 || pacman -Sy --noconfirm --needed bubblewrap socat strace ripgrep git python which perl openssl >/tmp/i 2>&1 || tail -3 /tmp/i
elif command -v zypper >/dev/null; then zypper -n -q in ${P/python3/python311} perl openssl curl tar gzip shadow >/tmp/i 2>&1 || tail -3 /tmp/i
else apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq ${P/ which/} perl openssl curl >/tmp/i 2>&1 || tail -3 /tmp/i; fi
for q in python3.9 python3.11; do [ "$(python3 -c "import sys;print(sys.version_info>=(3,7))")" = True ] || { command -v $q >/dev/null && ln -sf $(command -v $q) /usr/local/bin/python3; hash -r; }; done; . /etc/os-release; echo "$PRETTY_NAME | $(bwrap --version) | $(strace --version | head -1) | socat $(socat -V | sed -n 2p | cut -d' ' -f3) | rg $(rg --version | head -1)"
useradd -m u 2>/dev/null; chmod 777 /var/tmp; git config --system --add safe.directory '*'
for who in root u; do rm -f /tmp/parity.raw; echo "--- $who"
run(){ if [ $who = root ]; then "$@"; else setpriv --reuid=u --regid=u --init-groups env HOME=/home/u "$@"; fi; }
run timeout 60 bun /vx/packages/vx-sandbox/src/bin.mjs install 2>&1 | tail -3
run timeout 200 python3 /h/parity.py /vx > /out/$ID-$VERSION_ID-$who.txt 2>&1; wc -l < /out/$ID-$VERSION_ID-$who.txt; done
X
[ -n "$KEEP" ] || sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0 # KEEP=1 leaves Ubuntu 24.04's own limit on
mkdir -p /tmp/dout; chmod 777 /tmp/dout
docker run --rm --privileged -v "$B:/hb:ro" -v "$N:/hn:ro" -v "$CO:/vx:ro" -v "$H:/h:ro" -v /tmp/dout:/out -v /tmp/in-distro.sh:/i.sh:ro "$IMG" bash /i.sh
