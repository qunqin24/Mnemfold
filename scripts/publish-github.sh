#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_SHA:?Missing source commit}"
[[ "$GITHUB_REF" == refs/heads/main && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
version=$(jq -er '.version' release/package.json)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]]
tag="v$version"
archive="mnemfold-$version.tgz"
(cd release && sha256sum "$archive" | cmp - SHA256SUMS)
tar -xOf "release/$archive" package/package.json | cmp - release/package.json
tar -xOf "release/$archive" package/CHANGELOG.md | cmp - release/CHANGELOG.md
grep -Fq "## [$version] - " release/CHANGELOG.md

cp release/package.json release/CHANGELOG.md .
git add -- package.json CHANGELOG.md
git diff --cached --check
if git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null; then
  # A retry may resume after an atomic push, but must never move an existing tag.
  [[ "$(git rev-parse "$tag^")" == "$GITHUB_SHA" ]]
  git diff --cached --exit-code "$tag" --
else
  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  git commit -m "Release $tag"
  git tag -a "$tag" -m "Mnemfold $tag"
  git push --atomic origin HEAD:refs/heads/main "refs/tags/$tag"
fi

if draft=$(gh release view "$tag" --json isDraft --jq .isDraft); then
  if [[ "$draft" != true ]]; then
    echo "Release $tag is already public. Refusing to overwrite it."
    exit 1
  fi
else
  gh release create "$tag" --verify-tag --draft --title "Mnemfold $tag" --notes-file release/notes.md
fi
gh release upload "$tag" "release/$archive" release/SHA256SUMS --clobber
if [[ "$version" == *-rc.* ]]; then
  gh release edit "$tag" --draft=false --prerelease --latest=false
else
  gh release edit "$tag" --draft=false --latest
fi
gh release view "$tag" --json url --jq .url >> "$GITHUB_STEP_SUMMARY"
