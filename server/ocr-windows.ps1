# 途灵 OCR：Windows.Media.Ocr（系统内置，离线，无需第三方依赖）
# 用法：powershell.exe -NoProfile -ExecutionPolicy Bypass -File ocr-windows.ps1 -ImagePath <图片绝对路径> [-Language zh-Hans-CN]
# 输出：JSON { ok, text, language, lines:[{text,bounds}], engine }
param(
  [Parameter(Mandatory=$true)][string]$ImagePath,
  [string]$Language = 'zh-Hans-CN'
)
$ErrorActionPreference = 'Stop'
# T10/D9：stdout 统一用 UTF-8，避免 Windows PowerShell 默认按控制台代码页（GBK）输出导致 Node 按 UTF-8 解码乱码
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$result = [ordered]@{ ok = $false; text = ''; language = $Language; lines = @(); engine = 'Windows.Media.Ocr'; error = '' }
try {
  if (-not (Test-Path -LiteralPath $ImagePath)) { throw "图片不存在：$ImagePath" }

  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and `
    $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1
  })[0]
  function Await($op, $resultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
    $netTask = $asTask.Invoke($null, $op)
    return $netTask.GetAwaiter().GetResult()
  }

  # 加载 WinRT 类型
  [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
  [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.IRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrResult,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null

  $engine = $null
  $langTag = $Language
  try {
    $engine = [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime]::TryCreateFromLanguage(
      (New-Object Windows.Globalization.Language $Language))
  } catch { $engine = $null }
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
    $langTag = 'user-profile'
  }
  if ($null -eq $engine) { throw '系统未提供可用的 OCR 识别引擎' }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $ocr = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $result.text = [string]$ocr.Text
  $result.language = $langTag
  $lines = @()
  foreach ($line in $ocr.Lines) {
    $lineText = [string]$line.Text
    $words = @()
    foreach ($w in $line.Words) { $words += [string]$w.Text }
    $bounds = @()
    try {
      $b = $line.BoundingRect
      $bounds = @([math]::Round($b.X), [math]::Round($b.Y), [math]::Round($b.Width), [math]::Round($b.Height))
    } catch {}
    $lines += [ordered]@{ text = $lineText; words = $words; bounds = $bounds }
  }
  $result.lines = $lines
  try { $stream.Dispose() } catch {}
  $result.ok = $true
} catch {
  $result.error = $_.Exception.Message
  $result.ok = $false
}
$result | ConvertTo-Json -Depth 8 -Compress
