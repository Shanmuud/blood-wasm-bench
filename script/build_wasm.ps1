# Builds the SIMD128 and scalar WASM binaries from the same Blood source, then the manifest.
# Set $env:BLOOD to use a compiler that is neither on PATH nor in ~\.blood\bin.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$llvm = 'C:\Program Files\LLVM\bin'
if (Test-Path $llvm) { $env:PATH = "$llvm;$env:PATH" }

$blood = $env:BLOOD
if (-not $blood) {
    $found = Get-Command blood -ErrorAction SilentlyContinue
    if ($found) { $blood = $found.Source }
    else { $blood = Join-Path $env:USERPROFILE '.blood\bin\blood.exe' }
}
if (-not (Test-Path $blood)) {
    Write-Error "[build_wasm] blood compiler not found (set `$env:BLOOD to its path)"
    exit 1
}

New-Item -ItemType Directory -Force (Join-Path $root 'web\wasm') | Out-Null

function Invoke-BloodBuild([string]$outFile, [string]$cpu) {
    $previous = $env:BLOOD_CPU
    $env:BLOOD_CPU = $cpu
    Push-Location (Join-Path $root 'bloodglow')
    try {
        & $blood build . --target wasm32-unknown-unknown --emit cdylib --release --opt 3 --lto thin -o "../web/wasm/$outFile"
        if ($LASTEXITCODE -ne 0) { throw "[build_wasm] blood build failed for $outFile" }
    } finally {
        Pop-Location
        $env:BLOOD_CPU = $previous
    }
}

Invoke-BloodBuild 'bloodglow_simd.wasm' $null
Invoke-BloodBuild 'bloodglow_scalar.wasm' '-mno-simd128'

# Single quotes only: Windows PowerShell drops embedded double quotes in native arguments.
$manifest = @'
const fs = require('fs'), zlib = require('zlib'), crypto = require('crypto')
const manifest = {}
for (const kind of ['simd', 'scalar']) {
  const file = `bloodglow_${kind}.wasm`
  const bytes = fs.readFileSync(`web/wasm/${file}`)
  manifest[kind] = {
    file,
    rawBytes: bytes.length,
    gzipBytes: zlib.gzipSync(bytes, { level: 9 }).length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }
}
fs.writeFileSync('web/wasm/manifest.json', JSON.stringify(manifest, null, 2) + '\n')
console.log(manifest)
'@

Push-Location $root
try {
    node -e $manifest
    if ($LASTEXITCODE -ne 0) { throw '[build_wasm] writing manifest.json failed' }
} finally {
    Pop-Location
}
