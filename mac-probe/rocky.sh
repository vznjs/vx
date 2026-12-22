# where does it stop? each step with its own limit and times
sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0
B=$(dirname "$(readlink -f "$(command -v bun)")") N=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
cat > /tmp/r.sh <<'X'
export PATH=/hb:/hn/bin:$PATH; s(){ echo "$(date +%T) $*"; }
s start; timeout 100 dnf install -y -q epel-release 2>&1 | tail -2; s epel; timeout 150 dnf install -y -q --setopt=install_weak_deps=False bubblewrap socat strace ripgrep git python3 which findutils procps-ng perl openssl 2>&1 | tail -3; s dnf
bwrap --version; strace --version | head -1; cat /etc/os-release | head -2; useradd -m u; chmod 777 /var/tmp; git config --system --add safe.directory '*'
timeout 60 bun /vx/packages/vx-sandbox/src/bin.mjs install; s install $?
timeout 150 python3 /h/parity.py /vx > /tmp/o.txt 2>&1; s parity $?; wc -l /tmp/o.txt; ps -eo pid,ppid,etimes,stat,args | tail -n +5 | cut -c1-160 | head -40; tail -5 /tmp/parity.raw | cut -c1-200
X
docker run --name rk9 --rm --privileged -v "$B:/hb:ro" -v "$N:/hn:ro" -v "$PWD:/vx:ro" -v "$PWD/mac-probe:/h:ro" -v /tmp/r.sh:/i.sh:ro "$1" bash /i.sh & sleep 400; docker rm -f rk9 2>/dev/null; wait
