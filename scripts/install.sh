#!/bin/sh
# Cerebriline standalone installer (Linux, macOS): the CLI and its hub, no
# VS Code needed. Run locally or over ssh:
#
#   curl -fsSL https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.sh | sh
#   ssh host 'curl -fsSL https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.sh | sh -s -- --service'
#
# Options:
#   --version V      a release (default: the latest)
#   --archive PATH   install this cerebriline-cli-<platform>-<arch>.tar.gz instead of downloading
#   --sha256 HEX     the archive's expected SHA-256 (with --archive)
#   --prefix DIR     where versions live (default: ~/.local/share/cerebriline)
#   --bin DIR        where the `cline` link goes (default: ~/.local/bin)
#   --service        run the hub as a service (systemd / launchd: coming; Windows uses install.ps1)
#   --auto           with --service: start at boot
#   --no-path        do not mention PATH (for scripted installs)
set -eu

REPO="mann1x/cline"
VERSION=""
ARCHIVE=""
SHA256=""
PREFIX="${HOME}/.local/share/cerebriline"
BIN="${HOME}/.local/bin"
SERVICE=0
AUTO=0
NOPATH=0

die() { echo "install: $*" >&2; exit 1; }
say() { echo "install: $*"; }

while [ $# -gt 0 ]; do
	case "$1" in
		--version) VERSION="${2:?}"; shift 2 ;;
		--archive) ARCHIVE="${2:?}"; shift 2 ;;
		--sha256) SHA256="${2:?}"; shift 2 ;;
		--prefix) PREFIX="${2:?}"; shift 2 ;;
		--bin) BIN="${2:?}"; shift 2 ;;
		--service) SERVICE=1; shift ;;
		--auto) AUTO=1; shift ;;
		--no-path) NOPATH=1; shift ;;
		-h|--help) echo "usage: install.sh [--version V] [--archive PATH [--sha256 HEX]] [--prefix DIR] [--bin DIR] [--service [--auto]]"; exit 0 ;;
		*) die "unknown option $1" ;;
	esac
done

case "$(uname -s)" in
	Linux) PLATFORM=linux ;;
	Darwin) PLATFORM=darwin ;;
	*) die "$(uname -s) is not supported here; on Windows use install.ps1" ;;
esac
case "$(uname -m)" in
	x86_64|amd64) ARCH=x64 ;;
	aarch64|arm64) ARCH=arm64 ;;
	*) die "no build for $(uname -m)" ;;
esac
ASSET="cerebriline-cli-${PLATFORM}-${ARCH}.tar.gz"

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
	else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
fetch() {
	if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$2" "$1"
	elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
	else die "needs curl or wget"; fi
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cerebriline-install.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

if [ -n "$ARCHIVE" ]; then
	[ -f "$ARCHIVE" ] || die "$ARCHIVE does not exist"
	cp "$ARCHIVE" "$WORK/$ASSET"
	if [ -n "$SHA256" ]; then
		[ "$(sha256_of "$WORK/$ASSET")" = "$SHA256" ] || die "$ARCHIVE does not match the given SHA-256"
	fi
else
	if [ -n "$VERSION" ]; then BASE="https://github.com/${REPO}/releases/download/v${VERSION#v}"
	else BASE="https://github.com/${REPO}/releases/latest/download"; fi
	say "downloading ${ASSET}…"
	fetch "${BASE}/cerebriline-cli-SHA256SUMS.txt" "$WORK/sums.txt" || die "the release has no CLI list (cerebriline-cli-SHA256SUMS.txt)"
	EXPECTED="$(grep " \*\{0,1\}${ASSET}\$" "$WORK/sums.txt" | cut -d' ' -f1)"
	[ -n "$EXPECTED" ] || die "the release has no CLI for ${PLATFORM}-${ARCH}"
	fetch "${BASE}/${ASSET}" "$WORK/$ASSET" || die "downloading ${ASSET} failed"
	[ "$(sha256_of "$WORK/$ASSET")" = "$EXPECTED" ] || die "${ASSET} does not match the release's SHA-256; nothing installed"
fi

mkdir -p "$WORK/pkg"
tar -xzf "$WORK/$ASSET" -C "$WORK/pkg"
[ -x "$WORK/pkg/bin/cline" ] || die "${ASSET} holds no bin/cline; nothing installed"
INSTALLED="$("$WORK/pkg/bin/cline" --version 2>/dev/null | head -n1 | tr -cd '0-9A-Za-z.+-')"
[ -n "$INSTALLED" ] || INSTALLED="${VERSION:-unknown}"

mkdir -p "$PREFIX" "$BIN"
TARGET="$PREFIX/$INSTALLED"
rm -rf "$TARGET.partial"
mv "$WORK/pkg" "$TARGET.partial"
rm -rf "$TARGET"
mv "$TARGET.partial" "$TARGET"
ln -sfn "$TARGET" "$PREFIX/current"
ln -sfn "$PREFIX/current/bin/cline" "$BIN/cline"
say "installed cline ${INSTALLED} in ${TARGET}; ${BIN}/cline points at it"

case ":${PATH}:" in
	*":${BIN}:"*) ;;
	*) [ "$NOPATH" = 1 ] || say "add ${BIN} to your PATH (for example in ~/.profile: export PATH=\"${BIN}:\$PATH\")" ;;
esac

if [ "$SERVICE" = 1 ]; then
	set -- hub service install
	[ "$AUTO" = 1 ] && set -- "$@" --auto
	if "$BIN/cline" "$@"; then
		say "the hub runs as a service"
	else
		say "the hub service is Windows-only so far (systemd and launchd units are next); start it with: cline hub start"
	fi
fi
