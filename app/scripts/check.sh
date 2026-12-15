#!/bin/bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

swift format lint --strict --recursive --configuration "$APP_DIR/.swift-format" Sources Tests Package.swift

FLAGS=()
DEVELOPER_DIR_PATH="$(xcode-select -p)"
FRAMEWORKS="$DEVELOPER_DIR_PATH/Library/Developer/Frameworks"
if [[ -d "$FRAMEWORKS/Testing.framework" ]]; then
    FLAGS+=(
        -Xswiftc -F"$FRAMEWORKS"
        -Xlinker -F"$FRAMEWORKS"
        -Xlinker -rpath -Xlinker "$FRAMEWORKS"
        -Xlinker -rpath -Xlinker "$DEVELOPER_DIR_PATH/Library/Developer/usr/lib"
    )
fi

swift test --package-path "$APP_DIR" ${FLAGS[@]+"${FLAGS[@]}"}
