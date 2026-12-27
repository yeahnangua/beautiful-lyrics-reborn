#!/usr/bin/env bash
# Run once against a dedicated volume. The server mounts its parent read-only.
set -euo pipefail
root=${1:?Usage: SyncRelease.sh <release-volume>}
repository=${RELEASE_REPOSITORY:-https://github.com/yeahnangua/beautiful-lyrics-reborn.git}
mkdir -p "$root"
exec 9>"$root/.sync.lock"
flock -n 9 || exit 0

export GIT_DIR="$root/.git-cache" GIT_TERMINAL_PROMPT=0
git init --bare --quiet
timeout 180 git fetch --quiet --no-tags --depth=1 "$repository" +refs/heads/releases:refs/heads/releases
commit=$(git rev-parse refs/heads/releases)
previous=$(readlink "$root/current" || true)
if [[ "$previous" == "release-$commit" && -f "$root/current/latest.json" ]]; then
  exit 0
fi

# Export a single snapshot so the loader, pointer and all dependencies switch together.
stage=$(mktemp -d "$root/.stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git archive "$commit:Extension/Builds/Release" | tar -x -C "$stage"
RELEASE_DIR="$stage" node "$(dirname "$0")/VerifyAssets.mjs"
chmod 755 "$stage"
rm -rf -- "$root/release-$commit"
mv "$stage" "$root/release-$commit"
ln -sfn "release-$commit" "$root/.next"
mv -Tf "$root/.next" "$root/current"
echo "Serving extension release $commit"

# Retain the preceding snapshot for in-flight reads. Each tree also contains older bundles.
for path in "$root"/release-*; do
  name=$(basename "$path")
  if [[ "$name" =~ ^release-[a-f0-9]{40}$ && "$name" != "release-$commit" && "$name" != "$previous" ]]; then
    rm -rf -- "$path"
  fi
done
