#!/usr/bin/env bash
# Builds the SIMD128 and scalar WASM binaries from the same Blood source, then the manifest.
# Set BLOOD to use a compiler that is neither on PATH nor in ~/.blood/bin.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -d "/c/Program Files/LLVM/bin" ]; then
  export PATH="/c/Program Files/LLVM/bin:$PATH"
fi

blood="${BLOOD:-}"
if [ -z "$blood" ]; then
  if command -v blood >/dev/null 2>&1; then
    blood="$(command -v blood)"
  elif [ -x "$HOME/.blood/bin/blood.exe" ]; then
    blood="$HOME/.blood/bin/blood.exe"
  elif [ -x "$HOME/.blood/bin/blood" ]; then
    blood="$HOME/.blood/bin/blood"
  else
    echo "[build_wasm] blood compiler not found (set BLOOD=/path/to/blood)" >&2
    exit 1
  fi
fi

mkdir -p web/wasm

build() {
  (cd bloodglow && "$blood" build . --target wasm32-unknown-unknown --emit cdylib \
    --release --opt 3 --lto thin -o "../web/wasm/$1")
}

(unset BLOOD_CPU && build bloodglow_simd.wasm)
(export BLOOD_CPU=-mno-simd128 && build bloodglow_scalar.wasm)

node -e '
const fs = require("fs"), zlib = require("zlib"), crypto = require("crypto")
const manifest = {}
for (const kind of ["simd", "scalar"]) {
  const file = `bloodglow_${kind}.wasm`
  const bytes = fs.readFileSync(`web/wasm/${file}`)
  manifest[kind] = {
    file,
    rawBytes: bytes.length,
    gzipBytes: zlib.gzipSync(bytes, { level: 9 }).length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  }
}
fs.writeFileSync("web/wasm/manifest.json", JSON.stringify(manifest, null, 2) + "\n")
console.log(manifest)
'
