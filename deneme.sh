set -x
W=$(mktemp -d)
export KEYFLIP_SIGN_DIR=$W/sign
APP=$W/Keyflip.app
security list-keychains > $W/l1
bash scripts/build-keyflip-app.sh --out $APP; echo rc=$?
codesign -dv -r- $APP
R1=$(codesign -d -r- $APP 2>/dev/null); 
echo 'let xyz = 1' >> src/native/keyflip-app/claude-quit.swift
bash scripts/build-keyflip-app.sh --out $APP; echo rc=$?
codesign -dv -r- $APP
R2=$(codesign -d -r- $APP 2>/dev/null); [ "$R1" = "$R2" ] && echo SAME-REQUIREMENT
security list-keychains > $W/l2; diff $W/l1 $W/l2 && echo SAME-LIST
ls -la $W/sign ~/Library/Preferences | grep -i -E "security|key|new"
spctl --status; csrutil status
open -n -g -j --stdout $W/o1 $APP --args --claude-access; echo open=$?; sleep 3; cat $W/o1
echo ==== default keychain untouched; security find-identity -p codesigning
