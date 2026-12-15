#!/bin/bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$APP_DIR/.." && pwd)"
DEST="$HOME/Applications"
INSTALL=1
OPEN=0
IDENTIFIER="com.gravitycar.friday"

fail() {
    echo "install-app: $1" >&2
    exit "${2:-1}"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dest)
            [[ $# -ge 2 ]] || fail "--dest needs a folder" 2
            DEST="$2"
            shift 2
            ;;
        --no-install)
            INSTALL=0
            shift
            ;;
        --open)
            OPEN=1
            shift
            ;;
        *)
            fail "unknown option: $1" 2
            ;;
    esac
done

if [[ $EUID -eq 0 ]]; then
    fail "Run this as yourself, not with sudo." 2
fi

for tool in swift codesign plutil ditto git; do
    command -v "$tool" >/dev/null 2>&1 || fail "missing tool: $tool"
done

swift build -c release --package-path "$APP_DIR" --product Friday
BIN="$(swift build -c release --package-path "$APP_DIR" --show-bin-path)"

if compgen -G "$BIN/*.bundle" >/dev/null; then
    fail "unexpected resource bundle in $BIN"
fi

STAGE_ROOT="$APP_DIR/.build/bundle"
STAGE="$STAGE_ROOT/Friday.app"
rm -rf "$STAGE_ROOT"
mkdir -p "$STAGE/Contents/MacOS"
cp "$BIN/Friday" "$STAGE/Contents/MacOS/Friday"
cp "$APP_DIR/Resources/Info.plist" "$STAGE/Contents/Info.plist"
printf 'APPL????' >"$STAGE/Contents/PkgInfo"

VERSION="$(git -C "$REPO" rev-list --count HEAD)"
COMMIT="$(git -C "$REPO" rev-parse --short HEAD)"
if [[ -n "$(git -C "$REPO" status --porcelain -- app)" ]]; then
    COMMIT="$COMMIT-dirty"
fi
plutil -replace CFBundleVersion -string "$VERSION" "$STAGE/Contents/Info.plist"
plutil -replace FridayCommit -string "$COMMIT" "$STAGE/Contents/Info.plist"
plutil -lint "$STAGE/Contents/Info.plist" >/dev/null || fail "Info.plist is not valid"

codesign --force --sign - --timestamp=none --identifier "$IDENTIFIER" \
    --requirements "=designated => identifier \"$IDENTIFIER\"" "$STAGE"
codesign --verify --strict "$STAGE" || fail "the staged app does not verify"

if [[ $INSTALL -eq 0 ]]; then
    echo "Staged $STAGE ($VERSION, $COMMIT)"
    exit 0
fi

mkdir -p "$DEST"
RUNNING_BIN="$DEST/Friday.app/Contents/MacOS/Friday"
if pgrep -f "$RUNNING_BIN" >/dev/null 2>&1; then
    osascript -e "tell application id \"$IDENTIFIER\" to quit" >/dev/null 2>&1 || true
    for _ in $(seq 1 20); do
        pgrep -f "$RUNNING_BIN" >/dev/null 2>&1 || break
        sleep 0.5
    done
    if pgrep -f "$RUNNING_BIN" >/dev/null 2>&1; then
        fail "Friday is still running. Quit Friday and run again."
    fi
fi

if [[ -e "$DEST/Friday.app" ]]; then
    EXISTING="$(plutil -extract CFBundleIdentifier raw "$DEST/Friday.app/Contents/Info.plist" 2>/dev/null || true)"
    [[ "$EXISTING" == "$IDENTIFIER" ]] || fail "$DEST/Friday.app is not Friday ($IDENTIFIER); move it away and run again"
fi

rm -rf "$DEST/Friday.app.installing"
ditto "$STAGE" "$DEST/Friday.app.installing"
rm -rf "$DEST/Friday.app"
mv "$DEST/Friday.app.installing" "$DEST/Friday.app"
codesign --verify --strict "$DEST/Friday.app" || fail "the installed app does not verify"
echo "Installed $DEST/Friday.app ($VERSION, $COMMIT)"

if [[ $OPEN -eq 1 ]]; then
    open "$DEST/Friday.app"
fi
