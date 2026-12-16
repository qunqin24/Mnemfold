#!/usr/bin/env bash
set -euo pipefail
version=$(jq -er '.version' release/package.json)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]]
tag="v$version"
[[ "$GITHUB_REF" == "refs/tags/$tag" ]]
commit=$(git rev-parse HEAD)
[[ "$(git rev-parse "refs/tags/$tag^{commit}")" == "$commit" ]]
git merge-base --is-ancestor "$commit" origin/main
archive="mnemfold-$version.tgz"
(cd release && sha256sum "$archive" | cmp - SHA256SUMS)
tar -xOf "release/$archive" package/package.json | cmp - release/package.json
tar -xOf "release/$archive" package/CHANGELOG.md | cmp - release/CHANGELOG.md
grep -Fq "## [$version] - " release/CHANGELOG.md

if draft=$(gh release view "$tag" --json isDraft --jq .isDraft); then
  if [[ "$draft" != true ]]; then
    # A rerun may retry npm, but must never replace public release assets.
    gh release download "$tag" --pattern "$archive" --output - | cmp - "release/$archive"
    gh release download "$tag" --pattern SHA256SUMS --output - | cmp - release/SHA256SUMS
  fi
else
  gh release create "$tag" --verify-tag --draft --title "Mnemfold $tag" --notes-file release/notes.md
  draft=true
fi
if [[ "$draft" == true ]]; then
  gh release upload "$tag" "release/$archive" release/SHA256SUMS --clobber
  if [[ "$version" == *-rc.* ]]; then
    gh release edit "$tag" --draft=false --prerelease --latest=false
  else
    gh release edit "$tag" --draft=false --latest
  fi
fi
gh release view "$tag" --json url --jq .url >> "$GITHUB_STEP_SUMMARY"

# A raw Git tag can name a new version without a preceding manifest edit.
# Only fast-forward main if it still points to the tested commit.
if [[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$commit" ]]; then
  cp release/package.json release/CHANGELOG.md .
  git add -- package.json CHANGELOG.md
  if ! git diff --cached --quiet; then
    git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m "Release $tag"
    git push origin HEAD:refs/heads/main || echo "::warning::Sync package.json and CHANGELOG.md from the release artifact."
  fi
else
  echo "::notice::main has advanced. Check version metadata against the release artifact."
fi
