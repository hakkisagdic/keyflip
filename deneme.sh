set -x
W=$(mktemp -d); sw_vers
security list-keychains
export KEYFLIP_SIGN_DIR=$W/sign
APP=$W/Keyflip.app
bash scripts/build-keyflip-app.sh --out $APP; echo rc=$?
codesign -dv -r- $APP
R1=$(codesign -d -r- $APP 2>/dev/null); 
security list-keychains
echo '// x' >> src/native/keyflip-app/claude-quit.swift
bash scripts/build-keyflip-app.sh --out $APP; echo rc=$?
R2=$(codesign -d -r- $APP 2>/dev/null); [ "$R1" = "$R2" ] && echo SAME-REQUIREMENT
C=$W/Claude.app; mkdir -p $C/Contents/MacOS
cat > $C/Contents/Info.plist <<X
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string><key>CFBundleExecutable</key><string>Claude</string><key>CFBundleName</key><string>Claude</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
X
swiftc -framework Cocoa test/fixtures/fake-claude/main.swift -o $C/Contents/MacOS/Claude; codesign --force --sign - $C
K=$APP/Contents/MacOS/Keyflip
$K --claude-access; echo direct=$?
open -W -n -g -j --stdout $W/o1 $APP --args --claude-access; echo open=$?; cat $W/o1
for m in sheet dialog field stubborn; do
  echo "=== $m"
  $C/Contents/MacOS/Claude $m > $W/c.log 2>&1 &
  P=$!; sleep 4
  open -W -n -g -j --stdout $W/o $APP --args --claude-quit --pid $P; cat $W/o
  sleep 2
  open -W -n -g -j --stdout $W/o $APP --args --claude-look --pid $P; cat $W/o
  $K --claude-look --pid $P; echo rc=$?
  KIND=sheet; [ $m = dialog ] && KIND=dialog
  N=$($K --claude-look --pid $P | python3 -c "import json,sys; d=json.load(sys.stdin)['dialogs']; print([x['window'] for x in d if x['own'] and x['kind']=='$KIND'][0])")
  $K --claude-press --pid $P --window $N --kind $KIND --button 'Wait for Claude'; echo rc=$?
  $K --claude-press --pid $P --window $N --kind $KIND --button 'Quit Anyway'; echo rc=$?
  sleep 1; cat $W/c.log; kill -0 $P && echo STILL-UP; kill -9 $P
done
screencapture -x $W/s.png; ls -la $W/s.png
