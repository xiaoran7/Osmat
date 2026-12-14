#!/usr/bin/env bash
# Runs inside `ghcr.io/termux/package-builder` to compile and verify a custom-prefix
# Termux bootstrap archive for `dev.tanner.osmat` (`/data/data/dev.tanner.osmat/files/usr`).
# Author: Tanner
set -euo pipefail

ARCH="${1:-aarch64}"
EXTRA_PKGS="${2:-git,libcurl,openssh,ca-certificates}"
CLEAN_FLAG="${3:-0}"
EXPORT_ONLY="${4:-0}"
EXPECTED_PACKAGE="dev.tanner.osmat"
EXPECTED_PREFIX="/data/data/${EXPECTED_PACKAGE}/files/usr"
WORK_DIR="/home/builder/termux-packages"
OUT_DIR="/out"

# Named Docker volumes start owned by root; hand ownership to builder before building.
sudo chown -R builder:builder "$WORK_DIR" /data

if [ ! -d "$WORK_DIR/.git" ]; then
  echo "[INFO] Cloning termux/termux-packages (shallow) into $WORK_DIR ..."
  git clone --depth 1 https://github.com/termux/termux-packages.git "$WORK_DIR"
fi

cd "$WORK_DIR"

echo "[INFO] Patching scripts/properties.sh -> TERMUX_APP__PACKAGE_NAME=\"$EXPECTED_PACKAGE\" ..."
python3 - <<PY
from pathlib import Path
import re, sys

p = Path("scripts/properties.sh")
text = p.read_text(encoding="utf-8")
updated, count = re.subn(
    r'^TERMUX_APP__PACKAGE_NAME="[^"]*"$',
    'TERMUX_APP__PACKAGE_NAME="${EXPECTED_PACKAGE}"',
    text,
    flags=re.MULTILINE,
)
if count != 1:
    sys.stderr.write(f"[ERROR] Expected 1 TERMUX_APP__PACKAGE_NAME assignment, found {count}\n")
    sys.exit(1)
p.write_text(updated, encoding="utf-8")
PY

RESOLVED_PREFIX="$(bash -c 'source scripts/properties.sh && printf "%s" "$TERMUX_PREFIX"')"
if [ "$RESOLVED_PREFIX" != "$EXPECTED_PREFIX" ]; then
  echo "[ERROR] Derived TERMUX_PREFIX mismatch: got '$RESOLVED_PREFIX', expected '$EXPECTED_PREFIX'" >&2
  exit 1
fi
echo "[OK] Verified TERMUX_PREFIX=$RESOLVED_PREFIX (nproc=$(nproc))"

if [ -d "/data/data/com.termux" ]; then
  echo "[INFO] Removing stale /data/data/com.termux directory..."
  rm -rf /data/data/com.termux
fi
if [ "$CLEAN_FLAG" = "1" ]; then
  echo "[INFO] Running clean.sh as requested..."
  ./clean.sh
fi

if [ "$EXPORT_ONLY" != "1" ] || [ ! -s "$WORK_DIR/bootstrap-${ARCH}.zip" ]; then
  echo "[INFO] Running build-bootstraps.sh --architectures $ARCH --add $EXTRA_PKGS ..."
  ./scripts/build-bootstraps.sh --architectures "$ARCH" --add "$EXTRA_PKGS"
else
  echo "[INFO] ExportOnly=1: reusing freshly built $WORK_DIR/bootstrap-${ARCH}.zip"
fi

ARCHIVE_PATH="$WORK_DIR/bootstrap-${ARCH}.zip"
if [ ! -f "$ARCHIVE_PATH" ]; then
  ARCHIVE_PATH="$(find "$WORK_DIR" -maxdepth 3 -name "bootstrap-${ARCH}.zip" | head -n 1)"
fi
if [ -z "$ARCHIVE_PATH" ] || [ ! -f "$ARCHIVE_PATH" ]; then
  echo "[ERROR] bootstrap-${ARCH}.zip not found after build." >&2
  exit 1
fi

echo "[INFO] Verifying ELF RUNPATH and contents inside $ARCHIVE_PATH ..."
VERIFY_DIR="$(mktemp -d /tmp/osmat-bootstrap-verify.XXXXXX)"
trap 'rm -rf "$VERIFY_DIR"' EXIT
unzip -q "$ARCHIVE_PATH" \
  bin/bash bin/git bin/curl bin/ssh bin/apt \
  SYMLINKS.txt \
  etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh \
  -d "$VERIFY_DIR"

READELF_BIN="$(command -v readelf || command -v llvm-readelf || true)"
for bin_rel in bin/bash bin/git bin/curl bin/ssh bin/apt; do
  if [ -n "$READELF_BIN" ]; then
    RUNPATH_OUT="$("$READELF_BIN" -d "$VERIFY_DIR/$bin_rel" | grep -E 'RUNPATH|RPATH' || true)"
    echo "[INFO] $bin_rel dynamic section: $RUNPATH_OUT"
    if ! echo "$RUNPATH_OUT" | grep -q "$EXPECTED_PREFIX/lib"; then
      echo "[ERROR] $bin_rel RUNPATH does not contain $EXPECTED_PREFIX/lib!" >&2
      exit 1
    fi
  fi
  if grep -aFq "/data/data/com.termux/" "$VERIFY_DIR/$bin_rel"; then
    echo "[ERROR] $bin_rel still contains /data/data/com.termux/ reference!" >&2
    exit 1
  fi
done
if ! grep -aFq "$EXPECTED_PREFIX" "$VERIFY_DIR/bin/bash"; then
  echo "[ERROR] bin/bash does not contain expected prefix $EXPECTED_PREFIX!" >&2
  exit 1
fi
echo "[OK] Verified all core ELF binaries (bash/git/curl/ssh/apt) use $EXPECTED_PREFIX/lib with zero com.termux contamination"

mkdir -p "$OUT_DIR"
cp -f "$ARCHIVE_PATH" "$OUT_DIR/bootstrap-${ARCH}.zip"
if [ -f "/tmp/osmat-prune-bootstrap.py" ]; then
  echo "[INFO] Pruning non-runtime bloat and verifying ELF64 DT_NEEDED closure..."
  python3 /tmp/osmat-prune-bootstrap.py "$OUT_DIR/bootstrap-${ARCH}.zip" "$EXTRA_PKGS"
else
  (cd "$OUT_DIR" && sha256sum bootstrap-*.zip > SHA256SUMS)
fi
ls -lh "$OUT_DIR/bootstrap-${ARCH}.zip"
cat "$OUT_DIR/SHA256SUMS"
