#!/usr/bin/env bash
set -euo pipefail

# Default matches @opencode/plugin in bun.lock; override via OPENCODE_SMOKE_VERSION / OPENCODE_SMOKE_SHA256.
version="${OPENCODE_SMOKE_VERSION:-2.6.6}"
sha256="${OPENCODE_SMOKE_SHA256:-}"

if [[ -z "$sha256" ]]; then
  case "$version" in
    2.6.6) sha256="66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e" ;;
    2.5.1) sha256="44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def" ;;
    *)
      echo "Error: no built-in SHA-256 for OpenCode ${version}; set OPENCODE_SMOKE_SHA256." >&2
      exit 1
      ;;
  esac
fi

echo "Running OpenCode v${version} smoke test..."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
curl --fail --silent --show-error --location --retry 3 \
  "https://opencode.ai/files/bin/${version}/opencode-linux-x64-baseline.tar.gz" -o "$dir/opencode.tar.gz"
echo "${sha256}  $dir/opencode.tar.gz" | sha256sum --check
tar -xzf "$dir/opencode.tar.gz" -C "$dir"
PATH="$dir:$PATH" node test/opencode.mjs
