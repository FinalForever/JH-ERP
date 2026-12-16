# JH-ERP Windows client - native GDI print launcher (v2.1.21).
# Compiles JhGdiPrint.cs with the Add-Type compiler built into Windows PowerShell 5.1 (.NET Framework 4),
# caches the DLL, then runs the print job. JhGdiPrint writes the result JSON to the job's resultPath;
# this script only writes it on failure. Keep this file ASCII-only (PowerShell 5.1 reads BOM-less files as ANSI).
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Job,
  [string]$Cache = '',
  [string]$Result = ''
)
$ErrorActionPreference = 'Stop'
try {
  if (-not ('JhGdiPrint' -as [type])) {
    $refs = @('System.Drawing')
    $loadedFromCache = $false
    # v2.1.93: verify the cached DLL against its compiled SHA-256 stamp before loading; rebuild on mismatch.
    if ($Cache -and (Test-Path -LiteralPath $Cache)) {
      $stamp = $Cache + '.sha256'
      try {
        $expected = ''
        if (Test-Path -LiteralPath $stamp) { $expected = ([System.IO.File]::ReadAllText($stamp)).Trim().ToLowerInvariant() }
        $actual = (Get-FileHash -LiteralPath $Cache -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($expected -match '^[0-9a-f]{64}$' -and $actual -eq $expected) {
          Add-Type -LiteralPath $Cache
          $loadedFromCache = $true
        }
      } catch { $loadedFromCache = $false }
      if (-not $loadedFromCache) {
        Remove-Item -LiteralPath $Cache -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $stamp -Force -ErrorAction SilentlyContinue
      }
    }
    if (-not $loadedFromCache) {
      $code = [System.IO.File]::ReadAllText($Source, [System.Text.Encoding]::UTF8)
      $compiled = $false
      if ($Cache) {
        try {
          $dir = Split-Path -Parent $Cache
          if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
          Add-Type -TypeDefinition $code -ReferencedAssemblies $refs -OutputAssembly $Cache -OutputType Library
          $dllHash = (Get-FileHash -LiteralPath $Cache -Algorithm SHA256).Hash.ToLowerInvariant()
          [System.IO.File]::WriteAllText($Cache + '.sha256', $dllHash, (New-Object System.Text.UTF8Encoding($false)))
          Add-Type -LiteralPath $Cache
          $compiled = $true
        } catch { $compiled = $false }
      }
      if (-not $compiled -and -not ('JhGdiPrint' -as [type])) {
        Add-Type -TypeDefinition $code -ReferencedAssemblies $refs
      }
    }
  }
  $out = [JhGdiPrint]::Run($Job)
  [Console]::Out.Write($out)
  exit 0
} catch {
  $msg = $_.Exception.Message
  $json = '{"ok":false,"error":' + (ConvertTo-Json -InputObject ([string]$msg) -Compress) + '}'
  if ($Result) { [System.IO.File]::WriteAllText($Result, $json, (New-Object System.Text.UTF8Encoding($false))) }
  [Console]::Out.Write($json)
  exit 1
}
