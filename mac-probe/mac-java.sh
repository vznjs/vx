# On a Mac: Java and a headless browser in the sandbox. bash mac-java.sh
cd "$(dirname "$0")"; sed '/^sw_vers/,$d' mac-ncpu.sh > .lib.sh; . ./.lib.sh; sw_vers -productVersion; uname -m
M="machLookup: ['com.apple.CoreServices.coreservicesd','com.apple.DiskArbitration.diskarbitrationd']"; LOG=1
ls /Library/Java/JavaVirtualMachines | head -3; J=$(/usr/libexec/java_home); echo "plain home $J"
t 'java' 'java -version' "$M"; t 'java_home' '/usr/libexec/java_home' "$M"; t 'java_home V' '/usr/libexec/java_home -V' "$M, systemInfo: ['kern.grade_cputype']"
t 'list' 'ls /Library/Java/JavaVirtualMachines' ''; LOG=; t 'the real one' "'$J/bin/java' -version" ''; t 'JAVA_HOME set' "export JAVA_HOME='$J'; java -version" "$M"; t 'javac' "export PATH='$J/bin':\$PATH; mkdir -p dist; echo 'class A{public static void main(String[] a){System.out.println(1);}}' > dist/A.java; javac -d dist dist/A.java && java -cp dist A" ''
t 'java, Library read' 'java -version' "$M, read: ['.', '/Library/Java', '/Library/Preferences', '~/Library']"
mkdir -p /tmp/br && cd /tmp/br && npx -y @puppeteer/browsers install chrome-headless-shell@stable > /tmp/br/log 2>&1; B=$(find /tmp/br -name chrome-headless-shell -type f | head -1); echo "browser $B"; cd "$W"; mkdir -p a/bin; cp -R "$(dirname "$B")" a/bin/shell; X='mkdir -p dist; bin/shell/chrome-headless-shell --no-sandbox --user-data-dir=dist/prof --dump-dom "data:text/html,<b>hi</b>" 2>dist/err | grep "<b>hi</b>" || { tail -5 dist/err; exit 1; }'
(cd a && sh -c "$X"); LOG=1; t 'headless shell' "$X" ''; LOG=; t 'headless shell, network' "$X" "network: ['localhost']"
