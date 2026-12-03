#!/bin/sh
set -eu

OWNER_REPO="Krish-006-19/vaulter"
CONTROL_URL="http://127.0.0.1:6061"
RELEASE_BASE="https://github.com/${OWNER_REPO}/releases/latest/download"
INSTALL_DIR="${HOME}/.local/bin/vaulter"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vaulter-lan.XXXXXX")"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT HUP INT TERM

say() {
  printf '%s\n' "$*"
}

fail() {
  say "ERROR: $*" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || fail "curl is required. Install curl and run this command again."
command -v uname >/dev/null 2>&1 || fail "uname is required to detect this computer's architecture."

say ""
say "VAULTER - HOST LAN HELPER"
say "This runs on the host computer, outside Docker."
say ""

say "[1/4] Checking the local Vaulter control panel..."
HEALTH_RESPONSE="$(curl --connect-timeout 3 --max-time 5 -fsS "${CONTROL_URL}/healthz" 2>/dev/null)" ||
  fail "Cannot reach ${CONTROL_URL}. Start the Vaulter Docker container and publish -p 127.0.0.1:6061:6061 first."

case "$HEALTH_RESPONSE" in
  *'"ok":true'*) ;;
  *) fail "The control panel health endpoint did not return ok: true." ;;
esac

OS_NAME="$(uname -s)"
MACHINE="$(uname -m)"

case "$OS_NAME" in
  Darwin) GOOS="darwin" ;;
  Linux) GOOS="linux" ;;
  *) fail "Unsupported operating system '$OS_NAME'. This script supports macOS and Linux." ;;
esac

case "$MACHINE" in
  x86_64|amd64) GOARCH="amd64" ;;
  arm64|aarch64) GOARCH="arm64" ;;
  *) fail "Unsupported CPU architecture '$MACHINE'. Vaulter provides amd64 and arm64 helper binaries." ;;
esac

ASSET="vaulter-lan-agent-${GOOS}-${GOARCH}"
say "[2/4] Detected ${OS_NAME} / ${MACHINE}; selecting ${ASSET}..."

say "[3/4] Downloading and verifying the helper..."
curl --connect-timeout 10 --max-time 120 --fail --location --silent --show-error \
  "${RELEASE_BASE}/${ASSET}" -o "${TMP_DIR}/${ASSET}" ||
  fail "Could not download ${ASSET}. Check https://github.com/${OWNER_REPO}/releases/latest and confirm that the latest release contains this asset."

curl --connect-timeout 10 --max-time 30 --fail --location --silent --show-error \
  "${RELEASE_BASE}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS" ||
  fail "Could not download SHA256SUMS from the latest Vaulter Release."

EXPECTED_HASH="$(awk -v name="$ASSET" '$2 == name { print $1; found = 1; exit } END { if (!found) exit 1 }' "${TMP_DIR}/SHA256SUMS")" ||
  fail "SHA256SUMS does not contain an entry for ${ASSET}."

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
else
  fail "Neither sha256sum nor shasum is available to verify the download."
fi

[ "$EXPECTED_HASH" = "$ACTUAL_HASH" ] ||
  fail "SHA-256 verification failed. The downloaded helper will not be executed."

mkdir -p "$INSTALL_DIR"
HELPER_PATH="${INSTALL_DIR}/${ASSET}"
install -m 0755 "${TMP_DIR}/${ASSET}" "$HELPER_PATH"

say "Verified SHA-256: ${ACTUAL_HASH}"
say "[4/4] Starting the LAN helper. Keep this terminal open."
say "When registered, the host IP appears in http://localhost:6061 and the QR code is generated."
say ""
say "Press Ctrl+C to stop the helper. This does not stop the Docker container."
say ""

rm -rf "$TMP_DIR"
trap - EXIT HUP INT TERM
exec "$HELPER_PATH"
