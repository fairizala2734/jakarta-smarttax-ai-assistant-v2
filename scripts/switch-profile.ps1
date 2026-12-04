param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("lite", "original", "original-nothink")]
  [string]$Profile
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $root ".env"
if (-not (Test-Path $envPath)) {
  throw ".env tidak ditemukan di $envPath"
}

$updates = if ($Profile -eq "original") {
  @{
    AI_PROFILE          = "original"
    LLM_THINKING        = "true"
    LLM_BASE_URL        = "http://127.0.0.1:8080/v1"
    LLM_MODEL           = "gemma-4-e4b-it"
    EMBEDDING_DIM       = "1024"
    EMBEDDING_MODEL_DIR = "./models/bge-m3-onnx"
    RERANKER_MODEL_DIR  = "./models/bge-reranker-v2-m3-onnx"
  }
} elseif ($Profile -eq "original-nothink") {
  @{
    AI_PROFILE          = "original"
    LLM_THINKING        = "false"
    LLM_BASE_URL        = "http://127.0.0.1:8080/v1"
    LLM_MODEL           = "gemma-4-e4b-it"
    EMBEDDING_DIM       = "1024"
    EMBEDDING_MODEL_DIR = "./models/bge-m3-onnx"
    RERANKER_MODEL_DIR  = "./models/bge-reranker-v2-m3-onnx"
  }
} else {
  @{
    AI_PROFILE          = "lite"
    LLM_THINKING        = "false"
    LLM_BASE_URL        = "http://127.0.0.1:8080/v1"
    LLM_MODEL           = "qwen3-1.7b-q4_k_m"
    EMBEDDING_DIM       = "384"
    EMBEDDING_MODEL_DIR = "./models/multilingual-e5-small-onnx"
    RERANKER_MODEL_DIR  = "./models/reranker-int8-onnx"
  }
}

$lines = Get-Content $envPath
$seen = @{}
$out = foreach ($line in $lines) {
  $matchedKey = $null
  foreach ($k in $updates.Keys) {
    if ($line -match "^$([regex]::Escape($k))=") {
      $matchedKey = $k
      break
    }
  }
  if ($matchedKey) {
    $seen[$matchedKey] = $true
    "$matchedKey=$($updates[$matchedKey])"
  } else {
    $line
  }
}
foreach ($k in $updates.Keys) {
  if (-not $seen.ContainsKey($k)) {
    $out += "$k=$($updates[$k])"
  }
}

Set-Content -Path $envPath -Value $out -Encoding UTF8
Write-Host "Berhasil switch .env ke profil: $Profile" -ForegroundColor Green
foreach ($k in $updates.Keys) {
  Write-Host "  $k=$($updates[$k])"
}
