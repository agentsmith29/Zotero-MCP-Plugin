#!/usr/bin/env bash
# CI on Linux: downloads Zotero and Better BibTeX (cached), unpacks Zotero and runs the
# end-to-end suite headless under Xvfb. Needs: curl, xz, python3, xvfb-run and Zotero's
# GTK libraries (see .github/workflows/ci.yml).
#
#   ZOTERO_VERSION   e.g. 10.0.6        [required]
#   BBT_VERSION      e.g. 9.0.71        [required]
#   CI_CACHE         download cache     (default ~/zmcp-ci-cache)
#   CI_WORK          scratch directory  (default $RUNNER_TEMP/zmcp-ci or /tmp/zmcp-ci)
#   NO_NETWORK=1     skip the tests that need online lookups
#   CI_RESOLVE_ONLY=1  only print the Zotero version that would be used
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${ZOTERO_VERSION:?set ZOTERO_VERSION}"
: "${BBT_VERSION:?set BBT_VERSION}"
CACHE="${CI_CACHE:-$HOME/zmcp-ci-cache}"
WORK="${CI_WORK:-${RUNNER_TEMP:-/tmp}/zmcp-ci}"

case "$(uname -m)" in
	x86_64) PLATFORM=linux-x86_64 ;;
	aarch64 | arm64) PLATFORM=linux-arm64 ;;
	*) echo "Unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

download() {
	local url="$1" target="$2"
	if [[ ! -s "$target" ]]; then
		echo "Downloading $url"
		curl -fsSL --retry 3 -o "$target.part" "$url"
		mv "$target.part" "$target"
	fi
}

tarball_url() {
	echo "https://download.zotero.org/client/release/$1/Zotero-$1_${PLATFORM}.tar.xz"
}

# Zotero sometimes ships a patch release for macOS only (10.0.4, 10.0.9): then use the
# nearest earlier patch release that has a Linux build, and say so
resolve_version() {
	local version="$1" major_minor patch
	major_minor="${version%.*}"
	patch="${version##*.}"
	while [[ "$patch" -ge 0 ]]; do
		local candidate="${major_minor}.${patch}"
		if [[ -s "$CACHE/Zotero-${candidate}_${PLATFORM}.tar.xz" ]] \
				|| [[ "$(curl -sS -o /dev/null -w '%{http_code}' -r 0-0 "$(tarball_url "$candidate")")" =~ ^20[06]$ ]]; then
			if [[ "$candidate" != "$version" ]]; then
				echo "::warning::Zotero $version has no ${PLATFORM} build; testing with Zotero $candidate" >&2
			fi
			echo "$candidate"
			return 0
		fi
		patch=$((patch - 1))
	done
	echo "No ${PLATFORM} build found for Zotero ${version} or earlier ${major_minor}.x releases" >&2
	return 1
}

mkdir -p "$CACHE" "$WORK"
RESOLVED="$(resolve_version "$ZOTERO_VERSION")"
if [[ -n "${CI_RESOLVE_ONLY:-}" ]]; then
	echo "$RESOLVED"
	exit 0
fi
TARBALL="$CACHE/Zotero-${RESOLVED}_${PLATFORM}.tar.xz"
BBT_XPI="$CACHE/zotero-better-bibtex-${BBT_VERSION}.xpi"
download "$(tarball_url "$RESOLVED")" "$TARBALL"
download "https://github.com/retorquere/zotero-better-bibtex/releases/download/v${BBT_VERSION}/zotero-better-bibtex-${BBT_VERSION}.xpi" "$BBT_XPI"

rm -rf "$WORK/zotero"
mkdir -p "$WORK/zotero"
tar -xJf "$TARBALL" -C "$WORK/zotero"
ZOTERO_APP="$(find "$WORK/zotero" -mindepth 1 -maxdepth 1 -type d | head -1)"

export ZOTERO_APP BBT_XPI TEST_BASE="$WORK/test"
exec xvfb-run -a -s "-screen 0 1600x1200x24" "$ROOT/tests/run-tests.sh"
