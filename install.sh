#!/bin/sh
set -eu

fail() {
  printf 'PaleSnake: %s\n' "$1" >&2
  exit 1
}

download() {
  curl -q --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 3 \
    --output "$2" -- "$1"
}

# Run only after the shell has read the whole installer from the pipe.
main() {
  command -v curl >/dev/null 2>&1 || fail 'Install curl first.'

  system=$(uname -s)
  machine=$(uname -m)
  case "$system" in
    Darwin) platform=darwin ;;
    Linux) platform=linux ;;
    *) fail "Unsupported operating system: $system." ;;
  esac
  case "$machine" in
    arm64|aarch64) architecture=arm64 ;;
    x86_64|amd64) architecture=x64 ;;
    *) fail "Unsupported processor: $machine." ;;
  esac

  asset="palesnake-$platform-$architecture"
  release_url=${PALESNAKE_RELEASE_URL:-https://github.com/Nick-Lemy/palesnake/releases/latest/download}
  install_dir=${PALESNAKE_INSTALL_DIR:-"${HOME:?Set HOME or PALESNAKE_INSTALL_DIR}/.local/bin"}
  case "$install_dir" in
    /*) ;;
    *) install_dir="$PWD/$install_dir" ;;
  esac
  destination="$install_dir/palesnake"

  if command -v sha256sum >/dev/null 2>&1; then
    checksum() { sha256sum < "$1"; }
  elif command -v shasum >/dev/null 2>&1; then
    checksum() { shasum -a 256 < "$1"; }
  else
    fail 'Install sha256sum or shasum to verify downloads.'
  fi

  mkdir -p "$install_dir" || fail "Could not create $install_dir."
  [ ! -d "$destination" ] || fail "$destination is a directory."
  staging_dir=$(mktemp -d "$install_dir/.palesnake.XXXXXXXX") ||
    fail "Could not stage the download in $install_dir."
  trap 'rm -rf "$staging_dir"' EXIT
  trap 'exit 1' HUP INT TERM

  download "${release_url%/}/SHA256SUMS" "$staging_dir/SHA256SUMS" ||
    fail 'Could not download the release checksums.'
  expected=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1 }' "$staging_dir/SHA256SUMS")
  case "$expected" in
    ''|*[!0-9a-f]*) fail "The release has no valid checksum for $asset." ;;
  esac
  [ "${#expected}" -eq 64 ] || fail "The release has no valid checksum for $asset."

  binary="$staging_dir/palesnake"
  download "${release_url%/}/$asset" "$binary" || fail "Could not download $asset."
  actual=$(checksum "$binary") || fail "Could not verify $asset."
  [ "${actual%% *}" = "$expected" ] || fail "Checksum mismatch for $asset."

  if [ -x "$destination" ] && cmp -s "$binary" "$destination"; then
    printf 'PaleSnake is already up to date at %s.\n' "$destination"
  else
    chmod 755 "$binary" || fail "Could not make the download executable."
    mv -f "$binary" "$destination" || fail "Could not install PaleSnake at $destination."
    printf 'Installed the latest PaleSnake at %s.\n' "$destination"
  fi

  case ":${PATH:-}:" in
    *":$install_dir:"*) ;;
    *) printf 'Add %s to your PATH to run palesnake.\n' "$install_dir" ;;
  esac
}

main
