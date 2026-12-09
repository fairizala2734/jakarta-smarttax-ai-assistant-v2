param(
  [int]$Threads = 0,
  [int]$BatchThreads = 0
)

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

$logicalCores = [Math]::Max(1, [Environment]::ProcessorCount)
$physicalCores = 0
try {
  $procs = Get-CimInstance Win32_Processor -ErrorAction Stop
  foreach ($p in $procs) {
    $physicalCores += [int]$p.NumberOfCores
  }
} catch {
  $physicalCores = [Math]::Max(1, [Math]::Floor($logicalCores / 2))
}
if ($physicalCores -le 0) {
  $physicalCores = [Math]::Max(1, [Math]::Floor($logicalCores / 2))
}

if ($Threads -le 0) {
  $Threads = [Math]::Max(1, [Math]::Min(10, $physicalCores))
}
if ($BatchThreads -le 0) {
  $BatchThreads = [Math]::Max($Threads, [Math]::Min(12, $logicalCores))
}

Write-Host "Menjalankan llama-server CPU (Lite) + qwen3-1.7b di http://127.0.0.1:8080 (CPU ${physicalCores}C/${logicalCores}T -> -t $Threads -tb $BatchThreads) ..." -ForegroundColor Yellow
& $server `
  -m $model `
  --alias qwen3-1.7b-q4_k_m `
  --host 127.0.0.1 `
  --port 8080 `
  -t $Threads `
  -tb $BatchThreads `
  -c 8192 `
  --flash-attn on `
  --jinja
