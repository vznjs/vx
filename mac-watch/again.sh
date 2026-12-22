#!/bin/bash
# again.sh: vx's coloured output in Apple's Terminal.app: a picture of the window, as base64 in the log
lim() { perl -e 'alarm shift; exec @ARGV' 20 "$@"; }
sw_vers; defaults read /System/Applications/Utilities/Terminal.app/Contents/Info CFBundleShortVersionString
cat > /tmp/show.command <<Y
#!/bin/bash
printf '\033[8;34;118t'; clear
echo "TERM=\$TERM COLORTERM=\$COLORTERM TERM_PROGRAM=\$TERM_PROGRAM"
cat "$PWD/mac-watch/sample.ansi"
for c in "ok256 38;5;41" "warn256 38;5;178" "error256 38;5;203" "info256 38;5;38" "aborted256 38;5;208" "notRun256 38;5;135" "local256 38;5;75" "remote256 38;5;27" "heading256 38;5;141" "term256 38;5;45" "ok 38;2;34;197;94" "warn 38;2;234;179;8" "error 38;2;239;68;68" "info 38;2;6;182;212" "aborted 38;2;249;115;22" "notRun 38;2;168;85;247" "local 38;2;56;189;248" "remote 38;2;37;99;235" "heading 38;2;167;139;250" "term 38;2;34;211;238" "value 38;2;203;213;225"; do set -- \$c; printf '%-9s \033[%sm%s sample text\033[0m\n' "\$1" "\$2" "\$1"; done
sleep 60
Y
chmod +x /tmp/show.command; open -a Terminal /tmp/show.command; sleep 12
sleep 1
lim screencapture -x /tmp/s.png; echo "screencapture $?"; lim sips -Z 1800 -s format jpeg -s formatOptions 60 /tmp/s.png --out /tmp/s.jpg >/dev/null; ls -la /tmp/s.png /tmp/s.jpg
sleep 1
echo BEGINB64; base64 -i /tmp/s.jpg | fold -w 3000; echo ENDB64
