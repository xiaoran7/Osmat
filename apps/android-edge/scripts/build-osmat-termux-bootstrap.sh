#!/usr/bin/env bash
# Builds a custom-prefix Termux bootstrap archive compiled specifically for
# `dev.tanner.osmat` (`/data/data/dev.tanner.osmat/files/usr`) using the official
# `termux/termux-packages` Docker toolchain.
#
# Verified against upstream `termux/termux-packages` `scripts/properties.sh`:
# updating `TERMUX_APP__PACKAGE_NAME="dev.tanner.osmat"` automatically derives
# `TERMUX_APP__DATA_DIR`, `TERMUX__ROOTFS`, `TERMUX__PREFIX`, and `TERMUX__HOME`.
#
# Usage (on a Linux host with Docker and >= 20 GB free disk, e.g. build-host /srv):
#   ./apps/android-edge/scripts/build-osmat-termux-bootstrap.sh aarch64
#   ./apps/android-edge/scripts/build-osmat-termux-bootstrap.sh x86_64
#
# Output:
#   apps/android-edge/app/termux-bootstrap/bootstrap-<arch>.zip
#   apps/android-edge/app/termux-bootstrap/SHA256SUMS
# Author: Tanner
set -euo pipefail

ARCH="${1:-aarch64}"
EXTRA_PKGS="${OSMAT_TERMUX_EXTRA_PKGS:-git,libcurl,openssh,ca-certificates}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)/app/termux-bootstrap"
DEFAULT_WORK_DIR="/tmp/osmat-termux-packages"
if [ -d "/www" ] && [ -w "/www" ]; then
  DEFAULT_WORK_DIR="/srv/osmat-termux-packages"
fi
WORK_DIR="${OSMAT_TERMUX_BUILD_DIR:-$DEFAULT_WORK_DIR}"

if ! command -v docker >/dev/null 2>&1; then
  echo "[ERROR] Docker is required to run termux-packages build-bootstraps.sh." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

if [ ! -d "$WORK_DIR/.git" ]; then
  echo "[INFO] Cloning termux/termux-packages into $WORK_DIR ..."
  git clone --depth 1 https://github.com/termux/termux-packages.git "$WORK_DIR"
fi

cd "$WORK_DIR"

echo "[INFO] Patching scripts/properties.sh TERMUX_APP__PACKAGE_NAME -> dev.tanner.osmat ..."
python3 - <<'PY'
from pathlib import Path
import re, sys

p = Path("scripts/properties.sh")
text = p.read_text(encoding="utf-8")
updated, count = re.subn(
    r'^TERMUX_APP__PACKAGE_NAME="[^"]*"$',
    'TERMUX_APP__PACKAGE_NAME="dev.tanner.osmat"',
    text,
    flags=re.MULTILINE,
)
if count != 1:
    sys.stderr.write(f"[ERROR] Expected exactly 1 TERMUX_APP__PACKAGE_NAME assignment in scripts/properties.sh, found {count}\n")
    sys.exit(1)
p.write_text(updated, encoding="utf-8")
PY

# Verify derived prefix BEFORE burning Docker build time
RESOLVED_PREFIX="$(bash -c 'source scripts/properties.sh && printf "%s" "$TERMUX_PREFIX"')"
if [ "$RESOLVED_PREFIX" != "/data/data/dev.tanner.osmat/files/usr" ]; then
  echo "[ERROR] Derived TERMUX_PREFIX mismatch: got '$RESOLVED_PREFIX', expected '/data/data/dev.tanner.osmat/files/usr'" >&2
  exit 1
fi
echo "[OK] Verified upstream TERMUX_PREFIX=$RESOLVED_PREFIX"

echo "[INFO] Running termux-packages clean + build-bootstraps.sh (--architectures $ARCH --add $EXTRA_PKGS) ..."
./scripts/run-docker.sh ./clean.sh
./scripts/run-docker.sh ./scripts/build-bootstraps.sh --architectures "$ARCH" --add "$EXTRA_PKGS"

ARCHIVE_PATH="$(find "$WORK_DIR" -maxdepth 3 -name "bootstrap-${ARCH}.zip" | head -n 1)"
if [ -z "$ARCHIVE_PATH" ] || [ ! -f "$ARCHIVE_PATH" ]; then
  echo "[ERROR] bootstrap-${ARCH}.zip not found after build." >&2
  exit 1
fi

cp -f "$ARCHIVE_PATH" "$OUT_DIR/bootstrap-${ARCH}.zip"
(cd "$OUT_DIR" && sha256sum bootstrap-*.zip > SHA256SUMS)
echo "[OK] Bundled $OUT_DIR/bootstrap-${ARCH}.zip"
cat "$OUT_DIR/SHA256SUMS"
