# JH-ERP Windows client - native GDI print launcher (v2.1.21).
# Compiles JhGdiPrint.cs with the Add-Type compiler built into Windows PowerShell 5.1 (.NET Framework 4),
# caches the DLL, then runs the print job. JhGdiPrint writes the result JSON to the job's resultPath;
# this script only writes it on failure. Keep this file ASCII-only (PowerShell 5.1 reads BOM-less files as ANSI).
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Job,
  [string]$Cache = '',
  [string]$Result = '',
  [string]$ExpectedCacheHash = '',
  [string]$HashOut = ''
)
$ErrorActionPreference = 'Stop'
try {
  if (-not ('JhGdiPrint' -as [type])) {
    $refs = @('System.Drawing', 'System.Windows.Forms')
    $loadedFromCache = $false
    # v2.1.93: the cached DLL is loaded only when its SHA-256 equals the anchor the desktop main process keeps in
    # Windows safeStorage and passes in as -ExpectedCacheHash. The old side-by-side .sha256 file lived in the same
    # user-writable folder as the DLL, so anyone able to swap the DLL could rewrite the stamp too; it proved nothing.
    if ($Cache -and (Test-Path -LiteralPath $Cache)) {
      $cacheTrusted = $false
      if ($ExpectedCacheHash -match '^[0-9a-fA-F]{64}$') {
        try {
          $actual = (Get-FileHash -LiteralPath $Cache -Algorithm SHA256).Hash.ToLowerInvariant()
          if ($actual -eq $ExpectedCacheHash.ToLowerInvariant()) {
            Add-Type -LiteralPath $Cache
            $cacheTrusted = $true
          }
        } catch { $cacheTrusted = $false }
      }
      if ($cacheTrusted) { $loadedFromCache = $true }
      else { Remove-Item -LiteralPath $Cache -Force -ErrorAction SilentlyContinue }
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
          if ($HashOut) { [System.IO.File]::WriteAllText($HashOut, $dllHash, (New-Object System.Text.UTF8Encoding($false))) }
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
