import { assetUrl, INSTALLER_ASSET, SHA256_HEX, STABLE_TAG } from "./release.js";

const RELEASES_URL = "https://github.com/nteract/nteract/releases";

/**
 * The bootstrap for a verified release. `tag` and `sha256` are interpolated
 * into shell, so both must match their strict patterns or this throws.
 */
export function installerScript({ tag, sha256 } = {}) {
  if (typeof tag !== "string" || !STABLE_TAG.test(tag)) {
    throw new TypeError(`refusing to render a script for tag ${JSON.stringify(tag)}`);
  }
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
    throw new TypeError(`refusing to render a script for sha256 ${JSON.stringify(sha256)}`);
  }
  const installerUrl = assetUrl(tag, INSTALLER_ASSET);

  return `#!/bin/sh
{
# nteract ${tag}
# ${INSTALLER_ASSET} sha256 ${sha256}, from the release's signed SHA256SUMS.
#
# The whole script is one brace group, opened on the line after the
# shebang. The shell runs none of it until it has read the closing brace,
# so a download cut short after the shebang line is a syntax error instead
# of a partial run. A cut inside the shebang line leaves only a comment,
# which runs nothing and exits 0. Under \`curl | sh\` the shell has also
# read to the end of the pipe before the installer starts, so an installer
# that reads stdin does not see the rest of this script.
set -eu

tag="${tag}"
expected_sha256="${sha256}"
installer_url="${installerUrl}"

tmp=""

download_url() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$dest" "$url"
  else
    echo "curl or wget is required to install nteract." >&2
    exit 1
  fi
}

# shellcheck disable=SC2329 # runs from the EXIT trap
cleanup() {
  if [ -n "$tmp" ]; then
    rm -rf "$tmp"
  fi
}

main() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64|Linux:amd64|Darwin:arm64|Darwin:x86_64)
      ;;
    *)
      echo "nteract installer supports Linux x64 and macOS (Apple silicon, Intel)." >&2
      echo "Windows users: download the installer from ${RELEASES_URL}" >&2
      exit 1
      ;;
  esac

  if command -v sha256sum >/dev/null 2>&1; then
    sha256_cmd="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then
    sha256_cmd="shasum -a 256"
  else
    echo "sha256sum or shasum is required to verify the nteract installer." >&2
    exit 1
  fi

  # Until exec, a signal ends the script and the EXIT trap removes the temp
  # dir. Nothing runs after the temp dir is gone.
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  tmp="$(mktemp -d)"
  installer="$tmp/${INSTALLER_ASSET}"
  download_url "$installer_url" "$installer"

  # Hash stdin, so the temp path never shows up in the tool's output.
  actual_sha256="$($sha256_cmd < "$installer")"
  actual_sha256="\${actual_sha256%% *}"
  if [ "$actual_sha256" != "$expected_sha256" ]; then
    echo "The nteract installer for $tag does not match its signed checksum. Not running it." >&2
    echo "  expected sha256: $expected_sha256" >&2
    echo "  actual sha256:   $actual_sha256" >&2
    echo "Report this at https://github.com/nteract/nteract/issues" >&2
    exit 1
  fi
  echo "Verified ${INSTALLER_ASSET} for $tag." >&2

  chmod 0755 "$installer"
  # exec gives the installer this process: signals reach it directly and
  # its exit status is the script's. Traps do not survive exec, so the
  # temp dir stays in the temp folder after this point.
  exec "$installer" "$@"
}

main "$@"
exit $?
}
`;
}

/**
 * Served when the latest release cannot be verified. It installs nothing.
 */
export function failureScript() {
  return `#!/bin/sh
{
# One brace group, like the verified script: a cut response is a syntax
# error, never a message followed by exit 0.
echo "sh.nteract.io could not verify the latest nteract release, so it will not install it." >&2
echo "Try again in a few minutes, or download a release from ${RELEASES_URL}" >&2
exit 1
}
`;
}
