#!/bin/sh
# Install the latest released eden-local binary for this machine, verifying its release checksum first.
set -eu

base=${EDEN_RELEASE_BASE:-https://github.com/Knihalani/Eden/releases/latest/download}
out=${EDEN_LOCAL_INSTALL_DIR:-$HOME/.local/bin}
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$os" in
  linux|darwin) ;;
  *) echo "unsupported OS: $os (use the release archive directly on Windows)" >&2; exit 2 ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "unsupported architecture: $arch" >&2; exit 2 ;;
esac

target="$os-$arch"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
manifest="$tmp/manifest.json"
curl -fsSL "$base/manifest.json" -o "$manifest"
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -n 1)
[ -n "$version" ] || { echo "could not read release version" >&2; exit 1; }
asset="eden-local-$version-$target.tar.gz"
curl -fsSL "$base/$asset" -o "$tmp/$asset"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
expected=$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || { echo "release checksum missing for $asset" >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$asset" | awk '{ print $1 }')
else
  actual=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
fi
[ "$actual" = "$expected" ] || { echo "checksum mismatch for $asset" >&2; exit 1; }
tar -xzf "$tmp/$asset" -C "$tmp"
mkdir -p "$out"
install -m 0755 "$tmp/eden-local-$version-$target/bin/eden-local" "$out/eden-local"
if ! installed_version=$("$out/eden-local" --version 2>/dev/null); then
  echo "eden-local installed but could not run on this machine" >&2
  exit 1
fi
[ "$installed_version" = "eden-local $version" ] || {
  echo "eden-local version mismatch after install: $installed_version" >&2
  exit 1
}
echo "installed and verified eden-local $version at $out/eden-local"
case ":$PATH:" in
  *":$out:"*) ;;
  *) echo "note: add $out to PATH to run eden-local directly" ;;
esac
# One command finishes the install: setup detects the model endpoint, generates the token and asks
# which folders Eden may read. The questions need the terminal even when this script arrived through
# a pipe, so they are asked on /dev/tty; without one the same setup runs when `eden-local proxy`
# first starts. A missing model runtime ends setup non-zero — the install itself is already done.
# -r/-w lie on some containers: the device node exists with no controlling terminal behind it.
# Opening it is the only honest test.
if (exec 3</dev/tty) 2>/dev/null; then
  exec 3<&-
  echo "running first-time setup (asks which folders Eden may read)…"
  "$out/eden-local" setup </dev/tty >/dev/tty 2>&1 || true
else
  echo "next: '$out/eden-local' proxy   # first run sets everything up itself"
fi
