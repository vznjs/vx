#!/bin/bash
# killed and stopped runs on a Mac
P=$RUNNER_TEMP/p; mkdir -p $P/log $P/cbin $P/bin; cp .probe/*.py $P/; cd $P
sed -i '' "s#/home/user/vx#$GITHUB_WORKSPACE#g; s#/home/user/bin#$P/bin#g; s#/home/user/p#$P#g; s#/root/.bun/bin/bun#$(which bun)#g; s#/root/.bun/bin:##g" *.py
printf '#!/bin/sh\nexec %s %s/packages/vx/src/bin.ts "$@"\n' "$(which bun)" "$GITHUB_WORKSPACE" > cbin/vx; chmod +x cbin/vx; cp cbin/vx bin/vx; V=$P/cbin/vx; export BASE=$P
sysctl -n hw.ncpu; $V --version
a() { python3 crashwalk.py 7101 150 > log/crash 2>&1; python3 addwalk.py $V 7102 90 > log/add 2>&1; }
b() { python3 commwalk.py 7103 150 > log/comm 2>&1; python3 cleankill.py $V 7104 90 > log/clean 2>&1; }
c() { SBX=1 python3 crashwalk.py 7105 150 > log/crashsbx 2>&1; SAME=1 STOP=1 python3 tworuns.py 7106 90 > log/two 2>&1; }
a & b & c & wait
python3 queue.py $V 12 kill > log/queue 2>&1
for f in log/*; do echo "=== $f"; tail -n 14 $f | cut -c1-900; done
