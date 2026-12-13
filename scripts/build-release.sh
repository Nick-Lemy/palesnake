#!/bin/sh
set -eu

project_dir=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
cd "$project_dir"
mkdir -p dist

for platform in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  bun build ./main.ts --compile --asset ./install.sh --target="bun-$platform" \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --outfile "dist/palesnake-$platform"
done

cd dist
set -- palesnake-darwin-arm64 palesnake-darwin-x64 palesnake-linux-arm64 palesnake-linux-x64
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$@" > SHA256SUMS
else
  shasum -a 256 "$@" > SHA256SUMS
fi

printf 'Release binaries and SHA256SUMS are ready in %s.\n' "$PWD"
