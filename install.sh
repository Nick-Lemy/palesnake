#!/bin/sh
set -eu

fail() {
  printf 'PaleSnake: %s\n' "$1" >&2
  exit 1
}

step() {
  printf '==> %s\n' "$1" >&2
}

download() {
  curl -q --fail --show-error --location \
    --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 3 \
    --speed-limit 1024 --speed-time 30 \
    "$3" --output "$2" -- "$1"
}

resolve_release_url() {
  if [ -n "${PALESNAKE_RELEASE_URL:-}" ]; then
    printf '%s\n' "${PALESNAKE_RELEASE_URL%/}"
    return
  fi

  release_root=https://github.com/Nick-Lemy/palesnake/releases
  latest=$(curl -q --fail --silent --show-error --proto '=https' \
    --connect-timeout 15 --max-time 30 --retry 3 \
    --output /dev/null --write-out '%{redirect_url}' "$release_root/latest") ||
    fail 'Could not find the latest GitHub release.'
  tag=${latest#"$release_root/tag/"}
  case "$tag" in
    ''|.|..|*[!a-zA-Z0-9._-]*) fail 'GitHub did not return a valid PaleSnake release tag.' ;;
  esac
  step "Selected release $tag."
  printf '%s/download/%s\n' "$release_root" "$tag"
}

write_zsh_completion() {
  cat <<'ZSH'
if (( ! $+functions[compdef] )); then
  autoload -Uz compinit
  compinit -i
fi

_palesnake() {
  local help
  local -a choices
  case "$CURRENT/$words[2]" in
    2/*)
      help=$(command palesnake --help 2>/dev/null)
      choices=('migrate:Migrate a saved session' '-h:Show help' '--help:Show help')
      if grep -Fqx '  palesnake switch' <<< "$help"; then
        choices+=('switch:Choose a conversation to continue in the other CLI')
      fi
      if grep -Fqx '  palesnake list' <<< "$help"; then
        choices+=('list:List conversations in this directory')
      fi
      if grep -Fqx '  palesnake update' <<< "$help"; then
        choices+=('update:Install the latest release')
      fi
      if grep -Fqx '  palesnake sample <codex|claude>' <<< "$help"; then
        choices+=('sample:Create a test conversation')
      elif grep -Fqx '  palesnake sync <codex|claude>' <<< "$help"; then
        choices+=('sync:Create a test conversation')
      fi
      _describe 'PaleSnake command or option' choices
      ;;
    3/migrate|3/sample|3/sync) _values 'provider' codex claude ;;
    4/migrate)
      case "$words[3]" in
        codex) _values 'destination provider' claude ;;
        claude) _values 'destination provider' codex ;;
      esac
      ;;
    5/migrate) _files -g '*.jsonl' ;;
  esac
}

compdef _palesnake palesnake
ZSH
}

write_bash_completion() {
  cat <<'BASH'
_palesnake() {
  local current choices candidate help
  current=${COMP_WORDS[COMP_CWORD]-}
  COMPREPLY=()
  case "$COMP_CWORD/${COMP_WORDS[1]-}" in
    1/*)
      help=$(command palesnake --help 2>/dev/null)
      choices='migrate -h --help'
      if grep -Fqx '  palesnake switch' <<< "$help"; then
        choices="$choices switch"
      fi
      if grep -Fqx '  palesnake list' <<< "$help"; then
        choices="$choices list"
      fi
      if grep -Fqx '  palesnake update' <<< "$help"; then
        choices="$choices update"
      fi
      if grep -Fqx '  palesnake sample <codex|claude>' <<< "$help"; then
        choices="$choices sample"
      elif grep -Fqx '  palesnake sync <codex|claude>' <<< "$help"; then
        choices="$choices sync"
      fi
      ;;
    2/migrate|2/sample|2/sync) choices='codex claude' ;;
    3/migrate)
      case "${COMP_WORDS[2]}" in
        codex) choices=claude ;;
        claude) choices=codex ;;
        *) return ;;
      esac
      ;;
    4/migrate)
      while IFS= read -r candidate; do
        if [[ -d "$candidate" || "$candidate" == *.jsonl ]]; then
          COMPREPLY+=("$candidate")
        fi
      done < <(compgen -f -- "$current")
      return
      ;;
    *) return ;;
  esac
  while IFS= read -r candidate; do
    COMPREPLY+=("$candidate")
  done < <(compgen -W "$choices" -- "$current")
}

complete -o filenames -F _palesnake palesnake
BASH
}

add_completion_hook() {
  startup_file=$1
  completion_shell=$2
  if [ -f "$startup_file" ] && grep -Fqx "# PaleSnake $completion_shell completion" "$startup_file"; then
    return 0
  fi
  case "$completion_shell" in
    zsh)
      cat >> "$startup_file" <<'ZSH'

# PaleSnake zsh completion
if [ -r "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.zsh" ]; then
  . "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.zsh"
fi
ZSH
      ;;
    bash)
      cat >> "$startup_file" <<'BASH'

# PaleSnake bash completion
if [ -n "${BASH_VERSION:-}" ] && [ -r "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.bash" ]; then
  case $- in
    *i*) . "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.bash" ;;
  esac
fi
BASH
      ;;
  esac
}

install_completion() (
  completion_shell=$1
  completion_dir="${XDG_DATA_HOME:-$HOME/.local/share}/palesnake"
  completion_file="$completion_dir/completion.$completion_shell"
  mkdir -p "$completion_dir" || exit 1
  [ ! -d "$completion_file" ] || exit 1
  completion_temp=$(mktemp "$completion_dir/.completion.XXXXXXXX") || exit 1
  trap 'rm -f "$completion_temp"' EXIT

  case "$completion_shell" in
    zsh) write_zsh_completion > "$completion_temp" || exit 1 ;;
    bash) write_bash_completion > "$completion_temp" || exit 1 ;;
  esac
  mv -f "$completion_temp" "$completion_file" || exit 1

  if [ "$completion_shell" = zsh ]; then
    zsh_dir=${ZDOTDIR:-$HOME}
    mkdir -p "$zsh_dir" || exit 1
    add_completion_hook "$zsh_dir/.zshrc" zsh || exit 1
  else
    add_completion_hook "$HOME/.bashrc" bash || exit 1
    login_file="$HOME/.profile"
    if [ -f "$HOME/.bash_profile" ]; then
      login_file="$HOME/.bash_profile"
    elif [ -f "$HOME/.bash_login" ]; then
      login_file="$HOME/.bash_login"
    fi
    add_completion_hook "$login_file" bash || exit 1
  fi
)

# Run only after the shell has read the whole installer from the pipe.
main() {
  printf 'PaleSnake installer\n' >&2
  command -v curl >/dev/null 2>&1 || fail 'Install curl first.'

  system=$(uname -s)
  machine=$(uname -m)
  case "$system" in
    Darwin) platform=darwin; platform_label=macOS ;;
    Linux) platform=linux; platform_label=Linux ;;
    *) fail "Unsupported operating system: $system." ;;
  esac
  case "$machine" in
    arm64|aarch64) architecture=arm64 ;;
    x86_64|amd64) architecture=x64 ;;
    *) fail "Unsupported processor: $machine." ;;
  esac

  asset="palesnake-$platform-$architecture"
  install_dir=${PALESNAKE_INSTALL_DIR:-"${HOME:?Set HOME or PALESNAKE_INSTALL_DIR}/.local/bin"}
  case "$install_dir" in
    /*) ;;
    *) install_dir="$PWD/$install_dir" ;;
  esac
  destination="$install_dir/palesnake"
  step "Selected $platform_label ($architecture)."

  if command -v sha256sum >/dev/null 2>&1; then
    checksum() { sha256sum < "$1"; }
  elif command -v shasum >/dev/null 2>&1; then
    checksum() { shasum -a 256 < "$1"; }
  else
    fail 'Install sha256sum or shasum to verify downloads.'
  fi

  release_url=$(resolve_release_url) || exit 1
  mkdir -p "$install_dir" || fail "Could not create $install_dir."
  [ ! -d "$destination" ] || fail "$destination is a directory."
  staging_dir=$(mktemp -d "$install_dir/.palesnake.XXXXXXXX") ||
    fail "Could not stage the download in $install_dir."
  trap 'rm -rf "$staging_dir"' EXIT
  trap 'exit 1' HUP INT TERM

  step 'Fetching release checksums...'
  download "$release_url/SHA256SUMS" "$staging_dir/SHA256SUMS" --silent ||
    fail 'Could not download the release checksums.'
  expected=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1 }' "$staging_dir/SHA256SUMS")
  case "$expected" in
    ''|*[!0-9a-f]*) fail "The release has no valid checksum for $asset." ;;
  esac
  [ "${#expected}" -eq 64 ] || fail "The release has no valid checksum for $asset."

  if [ -x "$destination" ] && [ -r "$destination" ] &&
    current=$(checksum "$destination") && [ "${current%% *}" = "$expected" ]; then
    printf 'PaleSnake is already up to date at %s.\n' "$destination"
  else
    binary="$staging_dir/palesnake"
    progress=--silent
    if [ -t 2 ]; then progress=--progress-bar; fi
    step "Downloading $asset..."
    download "$release_url/$asset" "$binary" "$progress" || fail "Could not download $asset."
    step 'Verifying SHA-256 checksum...'
    actual=$(checksum "$binary") || fail "Could not verify $asset."
    [ "${actual%% *}" = "$expected" ] || fail "Checksum mismatch for $asset."

    action=Installed
    if [ -f "$destination" ]; then action=Updated; fi
    chmod 755 "$binary" || fail "Could not make the download executable."
    mv -f "$binary" "$destination" || fail "Could not install PaleSnake at $destination."
    printf '%s PaleSnake at %s.\n' "$action" "$destination"
  fi

  case ":${PATH:-}:" in
    *":$install_dir:"*) printf 'Run palesnake --help to get started.\n' ;;
    *) printf 'Add %s to your PATH, then run palesnake --help.\n' "$install_dir" ;;
  esac

  if [ -n "${HOME:-}" ] && [ "${PALESNAKE_SKIP_COMPLETIONS:-0}" != 1 ]; then
    login_shell=${SHELL:-}
    login_shell=${login_shell##*/}
    case "$login_shell" in
      zsh|bash)
        if install_completion "$login_shell"; then
          step "Tab completion is ready for new $login_shell terminals."
          step "To enable it in this terminal now, run the command below."
          printf '    source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.%s"\n' "$login_shell" >&2
        else
          printf 'PaleSnake: could not set up %s completion. The binary is installed.\n' "$login_shell" >&2
        fi
        ;;
    esac
  fi
}

main
