#!/usr/bin/env bash
set -euo pipefail

# Use the same non-root image as Magpie Web. Only loopback traffic to test
# fixtures is permitted. No production data or host credentials are mounted.
image=ghcr.io/yetone/magpie@sha256:a7e700271b9c910d38fc459d2970a363e17c775737e6e109e8b18195af11f537
archive=$(realpath "${1:?usage: bash scripts/docker-check.sh dist/package.tgz}")
test_dir=$(realpath "$(dirname "$0")/../test")
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 --tmpfs /config:rw,nosuid,nodev,mode=1777 \
  --mount "type=bind,src=$archive,dst=/tmp-release.tgz,readonly" \
  --mount "type=bind,src=$test_dir,dst=/fixture,readonly" \
  --entrypoint /bin/sh "$image" -ec '
    test "$(id -u)" != 0
    test "$XDG_CONFIG_HOME" = /config
    dir=/config/magpie/plugin-sources/pelican-eval
    mkdir -p "$dir"
    tar -xzf /tmp-release.tgz -C "$dir" --strip-components=1
    cd "$dir"
    cp -R /fixture test
    node --version
    node --test test/*.test.mjs
  '
