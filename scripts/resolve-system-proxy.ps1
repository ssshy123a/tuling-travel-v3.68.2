param([string]$Raw)

$ErrorActionPreference = "SilentlyContinue"

$validateOnly = $PSBoundParameters.ContainsKey('Raw')
if (-not $validateOnly) {
  try {
    $settings = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
  } catch {
    return
  }
  if ($settings.ProxyEnable -ne 1 -or -not $settings.ProxyServer) {
    return
  }
  $Raw = [string]$settings.ProxyServer
}

$raw = [string]$Raw
if ($raw.Contains('=')) {
  $candidate = ''
  $parts = $raw.Split(';') | Where-Object { $_ -match '^(https?|socks)=' }
  $httpsPart = $parts | Where-Object { $_ -match '^https=' } | Select-Object -First 1
  $httpPart = $parts | Where-Object { $_ -match '^http=' } | Select-Object -First 1
  $selected = if ($httpsPart) { $httpsPart } elseif ($httpPart) { $httpPart } else { $parts | Select-Object -First 1 }
  if ($selected) { $raw = ($selected -replace '^[^=]+=', '') }
}

$raw = $raw.Trim()
if ($raw -match '^[a-zA-Z][a-zA-Z0-9+.-]*:/*$') { return }
$raw = $raw.TrimEnd('/')
if (-not $raw) { return }
if ($raw -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') {
  $raw = "http://$raw"
}

try {
  $uri = [Uri]$raw
  if (($uri.Scheme -eq 'http' -or $uri.Scheme -eq 'https') -and $uri.Host) {
    [Console]::Out.Write($uri.GetLeftPart([UriPartial]::Authority))
  }
} catch {
}
