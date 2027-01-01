#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
export BLOOD_TOOLCHAIN=local
bin=${MAIL_BLOOD_BIN:-"$HOME/.blood/toolchains/v0.0.30/blood"}
export PATH="${bin%/*}:$PATH"
case "$bin" in
  /*) ;;
  *) echo "MAIL_BLOOD_BIN must be an absolute path" >&2; exit 1 ;;
esac
case "$("$bin" --version)" in
  "blood 0.0.30 ("*) ;;
  *) echo "Mail requires Blood 0.0.30" >&2; exit 1 ;;
esac
case "$(uname -s)" in
  Darwin) suffix=dylib ;;
  Linux) suffix=so ;;
  *) echo "Unsupported platform" >&2; exit 1 ;;
esac
cd "$root/native"
mkdir -p ../build
"$bin" build mail --emit cdylib -o "../build/mail.$suffix"
