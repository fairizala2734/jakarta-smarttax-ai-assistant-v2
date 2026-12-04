$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root "bin\llama-cpp\llama-server.exe"
$model  = Join-Path $root "models\qwen3-1.7b-q4_k_m.gguf"

if (-not (Test-Path $server)) {
  throw "llama-server.exe CPU belum ditemukan di $server"
}
if (-not (Test-Path $model)) {
  throw "Model Qwen3 1.7B belum ditemukan di $model"
}

Write-Host "Menjalankan llama-server CPU (Lite) + qwen3-1.7b di http://127.0.0.1:8080 ..." -ForegroundColor Yellow
& $server `
  -m $model `
  --alias qwen3-1.7b-q4_k_m `
  --host 127.0.0.1 `
  --port 8080 `
  -t 10 `
  -tb 12 `
  -c 8192 `
  --flash-attn on `
  --jinja
