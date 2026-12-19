#!/bin/bash
set -euo pipefail

packaging_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
project_dir="$(dirname -- "$packaging_dir")"
cache_dir="$packaging_dir/.cache"
output_dir="$project_dir/发布"
node_version=24.24.0

mkdir -p "$cache_dir"

function fetch_node_archive() {
    local name="$1" expected="$2" target temporary actual
    target="$cache_dir/$name"
    if [[ -f "$target" ]]; then
        actual="$(shasum -a 256 "$target" | cut -d ' ' -f 1)"
        if [[ "$actual" == "$expected" ]]; then
            printf '%s\n' "$target"
            return
        fi
    fi

    temporary="$(mktemp "$cache_dir/download.XXXXXXXX")"
    if ! curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 \
        --connect-timeout 20 --max-time 360 --retry 2 \
        "https://nodejs.org/dist/v$node_version/$name" --output "$temporary"; then
        rm -f -- "$temporary"
        return 1
    fi
    actual="$(shasum -a 256 "$temporary" | cut -d ' ' -f 1)"
    if [[ "$actual" != "$expected" ]]; then
        rm -f -- "$temporary"
        printf 'Node.js 文件校验失败：%s\n' "$name" >&2
        return 1
    fi
    mv -f -- "$temporary" "$target"
    printf '%s\n' "$target"
}

function mac_archive() {
    case "$1" in
        arm64) fetch_node_archive "node-v$node_version-darwin-arm64.tar.xz" b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960 ;;
        x64) fetch_node_archive "node-v$node_version-darwin-x64.tar.xz" 9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862 ;;
        *) printf '未支持的 Mac 架构：%s\n' "$1" >&2; return 1 ;;
    esac
}

function windows_archive() {
    case "$1" in
        x64) fetch_node_archive "node-v$node_version-win-x64.zip" 97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc ;;
        arm64) fetch_node_archive "node-v$node_version-win-arm64.zip" e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f ;;
        *) printf '未支持的 Windows 架构：%s\n' "$1" >&2; return 1 ;;
    esac
}

function copy_backend() {
    local target="$1" file
    mkdir -p "$target/web"

    for file in server.mjs companion-service.mjs auto-memory.mjs history-store.mjs model.mjs chat.mjs wechat.mjs \
      wechat-media.mjs group-chat.mjs project-delivery.mjs project-preview.mjs \
      project-service.mjs project-agent.mjs project-files.mjs project-check.mjs project-review.mjs package.json package-lock.json; do
        cp -p -- "$project_dir/$file" "$target/"
    done
    for file in index.html styles.css app.mjs project-commands.mjs line-diff.mjs favicon.svg; do
        cp -p -- "$project_dir/web/$file" "$target/web/"
    done
    (
        cd -- "$target"
        npm ci --omit=dev --ignore-scripts --no-fund --no-audit >&2
    )
}

function build_mac() {
    local architecture="$1" archive swift_arch app destination node_tree
    archive="$(mac_archive "$architecture")"
    swift_arch=arm64
    if [[ "$architecture" == x64 ]]; then swift_arch=x86_64; fi
    destination="$output_dir/微信陪聊-macOS-$architecture.zip"

    app="$stage/微信陪聊.app"
    node_tree="$stage/node-v$node_version-darwin-$architecture"
    mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/runtime"
    tar -xJf "$archive" -C "$stage" \
        "node-v$node_version-darwin-$architecture/bin/node" \
        "node-v$node_version-darwin-$architecture/LICENSE"
    cp -p -- "$packaging_dir/Info.plist" "$app/Contents/Info.plist"
    cp -p -- "$node_tree/bin/node" "$node_tree/LICENSE" "$app/Contents/Resources/runtime/"
    copy_backend "$app/Contents/Resources/companion"

    swiftc -parse-as-library -O -target "$swift_arch-apple-macos13.5" \
        "$packaging_dir/MacLauncher.swift" -o "$app/Contents/MacOS/WechatCompanion"
    swiftc -O -target "$swift_arch-apple-macos13.5" \
        "$packaging_dir/ProjectPreview.swift" -o "$app/Contents/Resources/runtime/ProjectPreview"
    plutil -lint "$app/Contents/Info.plist"
    xattr -cr "$app"
    codesign --force --sign - "$app"
    codesign --verify --deep --strict "$app"
    ditto -c -k --norsrc --keepParent "$app" "$stage/companion.zip"
    unzip -tq "$stage/companion.zip"
    mv -f -- "$stage/companion.zip" "$destination"
    printf '%s\n' "$destination"
}

function build_windows() {
    local architecture="$1" archive directory destination node_tree
    archive="$(windows_archive "$architecture")"
    directory="$stage/Wechat-Companion"
    destination="$output_dir/微信陪聊-Windows-$architecture.zip"
    node_tree="$stage/node-v$node_version-win-$architecture"
    mkdir -p "$directory/runtime"
    unzip -q "$archive" \
        "node-v$node_version-win-$architecture/node.exe" \
        "node-v$node_version-win-$architecture/LICENSE" -d "$stage"
    cp -p -- "$node_tree/node.exe" "$node_tree/LICENSE" "$directory/runtime/"
    awk '{printf "%s\r\n", $0}' "$packaging_dir/Start-Wechat-Companion.cmd" > "$directory/Start-Wechat-Companion.cmd"
    cp -p -- "$project_dir/README.md" "$directory/README.md"
    copy_backend "$directory/companion"

    (cd -- "$stage" && zip -q -r -X companion.zip Wechat-Companion)
    unzip -tq "$stage/companion.zip"
    mv -f -- "$stage/companion.zip" "$destination"
    printf '%s\n' "$destination"
}

case "${1:-}" in
    prepare)
        mac_archive arm64
        windows_archive x64
        exit
        ;;
    mac|mac-x64|win|win-arm64) ;;
    *) printf '用法：%s [prepare|mac|mac-x64|win|win-arm64]\n' "$0" >&2; exit 2 ;;
esac

mkdir -p "$output_dir"
stage="$(mktemp -d "${TMPDIR:-/tmp}/wechat-companion-build.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT

case "$1" in
    mac) build_mac arm64 ;;
    mac-x64) build_mac x64 ;;
    win) build_windows x64 ;;
    win-arm64) build_windows arm64 ;;
esac
