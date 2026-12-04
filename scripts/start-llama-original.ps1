$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root "bin\llama-cpp-gpu\llama-server.exe"
$model  = Join-Path $root "models\gemma-4-E4B-it-Q4_K_M.gguf"

if (-not (Test-Path $server)) {
  throw "llama-server.exe GPU belum ditemukan di $server"
}
if (-not (Test-Path $model)) {
  throw "Model Gemma 4 E4B belum ditemukan di $model"
}

Write-Host "Menjalankan llama-server GPU (Vulkan) + gemma-4-E4B-it di http://127.0.0.1:8080 ..." -ForegroundColor Cyan
& $server `
  -m $model `
  --alias gemma-4-e4b-it `
  --host 127.0.0.1 `
  --port 8080 `
  -ngl 99 `
  -c 24576 `
  --parallel 2 `
  --flash-attn on `
  --cache-type-k q8_0 `
  --cache-type-v q8_0 `
  --jinja
