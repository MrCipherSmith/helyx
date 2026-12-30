#!/usr/bin/env bash
# Build TinyASR (Telegram's on-device recognizer) into a directory of its own.
# Usage: scripts/compare-asr/setup-tinyasr.sh <empty target dir>
#
# The build runs in a Rust container unless cargo is already installed.
# Pinned: the project moved from GPL-3.0 to Apache-2.0 in ded454f, and this
# commit is after that change.
set -euo pipefail

COMMIT=c2e03f2
DIR=${1:?target directory}
mkdir -p "$DIR"
DIR=$(cd "$DIR" && pwd)
SRC="$DIR/src"

if [ ! -d "$SRC/.git" ]; then
  # Only the models this comparison needs are checked out; the full set is 1.3 GB.
  git clone --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr "$SRC"
fi
git -C "$SRC" sparse-checkout set --no-cone '/*' '!/models/*' \
  '/models/en-ru-uk.tzf.gz' '/models/silero_vad.onnx.gz' '/models/tinylid.bin.gz'
git -C "$SRC" checkout -q "$COMMIT"

BUILD='cargo build --release --features c-api &&
  cc -shared -o target/release/libtinyasr.so -Wl,--whole-archive target/release/libtinyasr.a -Wl,--no-whole-archive -lm -lpthread -ldl'
if command -v cargo >/dev/null; then
  (cd "$SRC" && bash -c "$BUILD")
else
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/tmp/cargo \
    -v "$SRC":/src -w /src rust:1-bookworm bash -c "$BUILD"
fi

cp "$SRC/target/release/libtinyasr.so" "$DIR/"
for f in en-ru-uk.tzf silero_vad.onnx tinylid.bin; do
  gunzip -c "$SRC/models/$f.gz" > "$DIR/$f"
done
ls -la "$DIR"
