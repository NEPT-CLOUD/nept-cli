#!/bin/sh
# Installs the nept CLI (macOS and Linux):
#
#   curl -fsSL https://github.com/NEPT-CLOUD/nept-cli/releases/latest/download/install.sh | sh
#
# It picks the build for this machine, verifies it against the release's
# checksums.txt and installs it into ~/.local/bin, a folder you can write,
# so nept can update itself later. Settings (all optional):
#   NEPT_INSTALL_DIR   where to put nept (default: ~/.local/bin)
#   NEPT_VERSION       a version such as 0.0.1 (default: the latest release)
#   NEPT_UPDATE_URL    releases base URL (default: https://github.com/NEPT-CLOUD/nept-cli/releases)
set -eu

RELEASES="${NEPT_UPDATE_URL:-https://github.com/NEPT-CLOUD/nept-cli/releases}"
RELEASES="${RELEASES%/}"
INSTALL_DIR="${NEPT_INSTALL_DIR:-$HOME/.local/bin}"

fail() { echo "nept install: $*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"

os=$(uname -s)
arch=$(uname -m)
case "$os-$arch" in
  Darwin-arm64) platform=darwin_arm64 ;;
  Darwin-x86_64) platform=darwin_x64 ;;
  Linux-x86_64 | Linux-amd64) platform=linux_x64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux_arm64 ;;
  *) fail "no build for $os-$arch. On Windows, download nept_<version>_windows_x64.zip from $RELEASES" ;;
esac
if [ "$os" = Linux ]; then
  if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then
    platform="${platform}-musl"
    echo "nept install: musl (Alpine) build; it needs: apk add libgcc libstdc++" >&2
  fi
  # x64 CPUs without AVX2 (before ~2013) need the baseline build.
  if [ "$arch" = x86_64 ] && [ -r /proc/cpuinfo ] && ! grep -qw avx2 /proc/cpuinfo; then
    platform="${platform}-baseline"
  fi
fi

version="${NEPT_VERSION:-}"
if [ -z "$version" ]; then
  # .../releases/latest redirects to .../releases/tag/vX.Y.Z (no API rate limit).
  final=$(curl -sS -o /dev/null -w '%{redirect_url}' "$RELEASES/latest") || fail "could not reach $RELEASES/latest"
  case "$final" in
    */tag/*) version="${final##*/tag/}" ;;
    *) fail "no release published at $RELEASES yet" ;;
  esac
fi
version="${version#v}"

archive="nept_${version}_${platform}.tar.gz"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

echo "Installing nept $version ($platform)" >&2
curl -fsSL -o "$tmp/$archive" "$RELEASES/download/v$version/$archive" || fail "could not download $archive"
curl -fsSL -o "$tmp/checksums.txt" "$RELEASES/download/v$version/checksums.txt" || fail "could not download checksums.txt"

expected=$(awk -v f="$archive" '$2 == f || $2 == "*" f { print $1 }' "$tmp/checksums.txt")
[ -n "$expected" ] || fail "checksums.txt has no entry for $archive"
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$archive" | awk '{ print $1 }')
else
  actual=$(shasum -a 256 "$tmp/$archive" | awk '{ print $1 }')
fi
[ "$actual" = "$expected" ] || fail "checksum mismatch for $archive; not installing"

tar -xzf "$tmp/$archive" -C "$tmp"
mkdir -p "$INSTALL_DIR"
# Write next to the target, then rename: a running nept is never left half-written.
cp "$tmp/nept_${version}_${platform}/nept" "$INSTALL_DIR/.nept-install.$$"
chmod 0755 "$INSTALL_DIR/.nept-install.$$"
mv -f "$INSTALL_DIR/.nept-install.$$" "$INSTALL_DIR/nept"

installed=$("$INSTALL_DIR/nept" --version) || fail "the installed nept did not run"
echo "Installed nept $installed to $INSTALL_DIR/nept" >&2
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Add it to your PATH:  export PATH=\"$INSTALL_DIR:\$PATH\"" >&2 ;;
esac
