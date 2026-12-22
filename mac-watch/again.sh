#!/bin/bash
# again.sh: vx's coloured output in Apple's Terminal.app: a picture of the window, as base64 in the log
lim() { perl -e 'alarm shift; exec @ARGV' 20 "$@"; }
sw_vers; defaults read /System/Applications/Utilities/Terminal.app/Contents/Info CFBundleShortVersionString
cat > /tmp/show.command <<Y
#!/bin/bash
printf '\033[8;34;118t'; clear
echo "TERM=\$TERM COLORTERM=\$COLORTERM TERM_PROGRAM=\$TERM_PROGRAM"
cat "$PWD/mac-watch/sample.ansi"
for c in "ok 34;197;94" "warn 234;179;8" "error 239;68;68" "info 6;182;212" "aborted 249;115;22" "notRun 168;85;247" "local 56;189;248" "remote 37;99;235" "heading 167;139;250" "term 34;211;238" "value 203;213;225"; do set -- \$c; printf '%-9s \033[38;2;%sm%s sample text\033[0m\n' "\$1" "\$2" "\$1"; done
sleep 60
Y
chmod +x /tmp/show.command; open -a Terminal /tmp/show.command; sleep 12
lim osascript -e 'tell application "Terminal" to set bounds of front window to {0, 30, 1000, 760}' 2>&1; sleep 2
lim screencapture -x /tmp/s.png; echo "screencapture $?"; lim sips -Z 1800 -s format jpeg -s formatOptions 60 /tmp/s.png --out /tmp/s.jpg >/dev/null; ls -la /tmp/s.png /tmp/s.jpg
lim osascript -e 'tell application "Terminal" to get name of current settings of front window' 2>&1
echo BEGINB64; base64 -i /tmp/s.jpg | fold -w 3000; echo ENDB64
