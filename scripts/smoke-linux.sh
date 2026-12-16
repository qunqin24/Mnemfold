#!/usr/bin/env bash
set -euo pipefail
# The pinned OpenCode v2 binary matches @opencode/plugin in bun.lock.
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
curl --fail --silent --show-error --location --retry 3 \
  https://opencode.ai/files/bin/2.5.1/opencode-linux-x64-baseline.tar.gz -o "$dir/opencode.tar.gz"
echo "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def  $dir/opencode.tar.gz" | sha256sum --check
tar -xzf "$dir/opencode.tar.gz" -C "$dir"
PATH="$dir:$PATH" node test/opencode.mjs
