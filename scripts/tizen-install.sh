#!/usr/bin/env bash
# Builds, packages and installs the nStream Tizen app onto a Samsung TV.
#
# Usage: scripts/tizen-install.sh <tv-ip> [cert-profile]
#
#   <tv-ip>        The TV's IP address on your LAN (Settings > General > Network > Network Status).
#   [cert-profile] Name of the Tizen certificate profile to sign with (see docs/TIZEN.md).
#                   Defaults to "nstream".
set -euo pipefail

TV_IP="${1:-}"
PROFILE="${2:-nstream}"

if [ -z "$TV_IP" ]; then
  echo "Usage: $0 <tv-ip> [cert-profile]" >&2
  exit 1
fi

# Prefer PATH, but fall back to where Tizen Studio installs its CLI by default — `tizen`/`sdb`
# aren't always added to PATH by the installer.
TIZEN_BIN="$(command -v tizen || true)"
[ -z "$TIZEN_BIN" ] && [ -x "$HOME/tizen-studio/tools/ide/bin/tizen" ] && TIZEN_BIN="$HOME/tizen-studio/tools/ide/bin/tizen"
SDB_BIN="$(command -v sdb || true)"
[ -z "$SDB_BIN" ] && [ -x "$HOME/tizen-studio/tools/sdb" ] && SDB_BIN="$HOME/tizen-studio/tools/sdb"

if [ -z "$TIZEN_BIN" ] || [ -z "$SDB_BIN" ]; then
  cat >&2 <<'EOF'
error: the Tizen command-line tools ("tizen" and "sdb") were not found on your PATH or at
~/tizen-studio/tools/.

Install Tizen Studio (with the TV SDK extension) from:
  https://developer.tizen.org/development/tizen-studio/download

Then either let it install to the default ~/tizen-studio location, or add its tools to your
PATH, typically:
  export PATH="$HOME/tizen-studio/tools/ide/bin:$HOME/tizen-studio/tools:$PATH"

See docs/TIZEN.md for the full setup, including creating a Samsung certificate
and putting the TV into Developer Mode.
EOF
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Building the web app for Tizen"
npm run tizen:build

echo "==> Packaging the .wgt (signing with profile '$PROFILE')"
PKG_DIR="$(mktemp -d)"
"$TIZEN_BIN" package -t wgt -s "$PROFILE" -o "$PKG_DIR" -- dist-tizen

# `tizen package` names the .wgt after <name> in tizen/config.xml, which may contain spaces —
# move it to a space-free path before handing it to `tizen install` (which can mishandle spaces
# depending on shell quoting on the Tizen CLI's side).
RAW_WGT="$(find "$PKG_DIR" -maxdepth 1 -name '*.wgt' -print -quit)"
if [ -z "$RAW_WGT" ]; then
  echo "error: 'tizen package' did not produce a .wgt file in $PKG_DIR" >&2
  exit 1
fi
WGT_FILE="$ROOT_DIR/nstream.wgt"
mv "$RAW_WGT" "$WGT_FILE"
rm -rf "$PKG_DIR"
echo "    package: $WGT_FILE"

echo "==> Connecting to the TV at $TV_IP"
"$SDB_BIN" connect "$TV_IP"

DEVICE_NAME="$("$SDB_BIN" devices | awk -v ip="$TV_IP" '$0 ~ ip {print $3}' | head -n1)"
if [ -z "$DEVICE_NAME" ]; then
  echo "error: could not find a connected device for $TV_IP in 'sdb devices' output" >&2
  "$SDB_BIN" devices >&2
  exit 1
fi
echo "    device: $DEVICE_NAME"

echo "==> Installing on the TV"
"$TIZEN_BIN" install -n "$WGT_FILE" -t "$DEVICE_NAME"

echo "==> Done. Launch nStream from the TV's app list (or Apps > Downloaded apps)."
