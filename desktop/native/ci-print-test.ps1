# CI smoke test for the native GDI print helper (runs on windows-latest, Windows PowerShell 5.1).
# Compiles JhGdiPrint.cs via jh-gdi-print.ps1, prints desktop/native/sample-layout.json (2-page HALF
# sales order, SimSun) to "Microsoft Print to PDF" (or the XPS writer), checks the result JSON and that
# the output contains real SimSun text. Keep this file ASCII-only.
param([string]$OutDir = $env:RUNNER_TEMP)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) { $OutDir = [System.IO.Path]::GetTempPath() }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Write-Host '== Installed printers =='
Get-Printer | Format-Table -AutoSize Name, DriverName | Out-String | Write-Host
Write-Host '== SimSun font files =='
Get-ChildItem "$env:WINDIR\Fonts" -Filter 'sims*' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_.Name }

$printer = $null; $ext = 'pdf'
if (Get-Printer -Name 'Microsoft Print to PDF' -ErrorAction SilentlyContinue) { $printer = 'Microsoft Print to PDF' }
elseif (Get-Printer -Name 'Microsoft XPS Document Writer' -ErrorAction SilentlyContinue) { $printer = 'Microsoft XPS Document Writer'; $ext = 'oxps' }
if (-not $printer) {
  Write-Host 'No virtual printer found; trying to enable Printing-PrintToPDFServices-Features'
  try { Enable-WindowsOptionalFeature -Online -FeatureName 'Printing-PrintToPDFServices-Features' -All -NoRestart | Out-Null } catch { Write-Host $_ }
  if (Get-Printer -Name 'Microsoft Print to PDF' -ErrorAction SilentlyContinue) { $printer = 'Microsoft Print to PDF' }
}
if (-not $printer) { throw 'No Microsoft Print to PDF / XPS printer available on this runner' }
Write-Host "Using printer: $printer"

$out = Join-Path $OutDir "jh-native-sample.$ext"
if (Test-Path $out) { Remove-Item $out -Force }
$jobPath = Join-Path $OutDir 'jh-native-job.json'
$resultPath = Join-Path $OutDir 'jh-native-job.result.json'
$cache = Join-Path $OutDir 'jh-gdi-cache\JhGdiPrint.dll'
$hashPath = Join-Path $OutDir 'jh-gdi-cache\JhGdiPrint.dll.sha256'
if (Test-Path $hashPath) { Remove-Item $hashPath -Force }
$layout = [System.IO.File]::ReadAllText((Join-Path $here 'sample-layout.json'), [System.Text.Encoding]::UTF8)
function Esc([string]$s) { return $s.Replace('\', '\\').Replace('"', '\"') }
$job = '{"printer":"' + (Esc $printer) + '","copies":1,"widthMm":241,"heightMm":139.7,"dpi":0,"color":false,' +
  '"outputFile":"' + (Esc $out) + '","docName":"JH-ERP native CI","resultPath":"' + (Esc $resultPath) + '","layout":' + $layout + '}'
[System.IO.File]::WriteAllText($jobPath, $job, (New-Object System.Text.UTF8Encoding($false)))

$sw = [System.Diagnostics.Stopwatch]::StartNew()
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $here 'jh-gdi-print.ps1') -Source (Join-Path $here 'JhGdiPrint.cs') -Job $jobPath -Cache $cache -HashOut $hashPath -Result $resultPath
$code = $LASTEXITCODE
Write-Host ''
Write-Host "helper exit code $code in $($sw.ElapsedMilliseconds) ms"
$result = [System.IO.File]::ReadAllText($resultPath, [System.Text.Encoding]::UTF8)
Write-Host "result: $result"
$r = $result | ConvertFrom-Json
if ($code -ne 0 -or -not $r.ok) { throw "native print failed: $($r.error) $($r.detail)" }
if ($r.pages -ne 2) { throw "expected 2 pages, got $($r.pages)" }
if (-not (Test-Path -LiteralPath $cache)) { throw 'compiled DLL cache was not written' }
if (-not (Test-Path -LiteralPath $hashPath)) { throw 'compiled DLL hash was not written' }
$dllHash = [System.IO.File]::ReadAllText($hashPath, [System.Text.Encoding]::UTF8).Trim()
if ($dllHash -notmatch '^[0-9a-fA-F]{64}$') { throw "invalid DLL cache hash: $dllHash" }
$cacheMtimeBefore = (Get-Item -LiteralPath $cache).LastWriteTimeUtc

# The spooler finishes the file asynchronously: wait until it exists and its size is stable.
$deadline = (Get-Date).AddSeconds(90); $last = -1
while ((Get-Date) -lt $deadline) {
  if (Test-Path -LiteralPath $out) {
    $len = (Get-Item -LiteralPath $out).Length
    if ($len -gt 0 -and $len -eq $last) { break }
    $last = $len
  }
  Start-Sleep -Seconds 2
}
if (-not (Test-Path -LiteralPath $out)) { throw "output file not produced: $out" }
$len = (Get-Item -LiteralPath $out).Length
Write-Host "output $out ($len bytes)"
if ($len -lt 1000) { throw 'output file too small' }

# Second run uses the cached DLL (no recompilation).
$sw.Restart()
Remove-Item $resultPath -Force
$out2 = Join-Path $OutDir "jh-native-sample-cached.$ext"
$job2 = $job.Replace((Esc $out), (Esc $out2))
[System.IO.File]::WriteAllText($jobPath, $job2, (New-Object System.Text.UTF8Encoding($false)))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $here 'jh-gdi-print.ps1') -Source (Join-Path $here 'JhGdiPrint.cs') -Job $jobPath -Cache $cache -ExpectedCacheHash $dllHash -Result $resultPath
$code2 = $LASTEXITCODE
Write-Host ''
Write-Host "cached run exit code $code2 in $($sw.ElapsedMilliseconds) ms"
$r2 = [System.IO.File]::ReadAllText($resultPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($code2 -ne 0 -or -not $r2.ok) { throw "cached native print failed: $($r2.error)" }
if ((Get-Item -LiteralPath $cache).LastWriteTimeUtc -ne $cacheMtimeBefore) { throw 'cached run recompiled DLL instead of loading cache' }

if ($ext -eq 'pdf') {
  $bytes = [System.IO.File]::ReadAllBytes($out)
  $latin = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
  $fonts = [regex]::Matches($latin, '/BaseFont\s*/([A-Za-z0-9+#_-]+)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
  Write-Host "PDF /BaseFont entries: $($fonts -join ', ')"
  # Microsoft Print to PDF renames embedded fonts (CIDFont+F1); the helper result 'faces' proves GDI used SimSun.
  if (-not $r.faces.SimSun) { throw 'helper did not report the SimSun face' }
  Write-Host "GDI face for SimSun: $($r.faces.SimSun)"
}
# Third run: listFonts action (verifies InstalledFontCollection and no @-prefixed vertical fonts).
$fontsJobPath = Join-Path $OutDir 'jh-native-fonts-job.json'
$fontsResultPath = Join-Path $OutDir 'jh-native-fonts.result.json'
if (Test-Path $fontsResultPath) { Remove-Item $fontsResultPath -Force }
$fontsJob = '{"action":"listFonts","resultPath":"' + (Esc $fontsResultPath) + '"}'
[System.IO.File]::WriteAllText($fontsJobPath, $fontsJob, (New-Object System.Text.UTF8Encoding($false)))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $here 'jh-gdi-print.ps1') -Source (Join-Path $here 'JhGdiPrint.cs') -Job $fontsJobPath -Cache $cache -ExpectedCacheHash $dllHash -Result $fontsResultPath
$code3 = $LASTEXITCODE
$r3 = [System.IO.File]::ReadAllText($fontsResultPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($code3 -ne 0 -or -not $r3.ok -or -not $r3.fonts -or $r3.fonts.Count -lt 5) { throw "listFonts failed: $($r3.error)" }
foreach ($fn in $r3.fonts) { if ($fn.StartsWith('@')) { throw "vertical font leaked in listFonts: $fn" } }
Write-Host "listFonts ok: $($r3.fonts.Count) fonts"

# Fourth run: landscape=true print smoke test.
$landJobPath = Join-Path $OutDir 'jh-native-landscape-job.json'
$landResultPath = Join-Path $OutDir 'jh-native-landscape.result.json'
$outLand = Join-Path $OutDir "jh-native-landscape.$ext"
if (Test-Path $outLand) { Remove-Item $outLand -Force }
if (Test-Path $landResultPath) { Remove-Item $landResultPath -Force }
$landJob = '{"action":"print","printer":"' + (Esc $printer) + '","copies":1,"widthMm":241,"heightMm":139.7,"landscape":true,"dpi":0,"color":false,' +
  '"outputFile":"' + (Esc $outLand) + '","docName":"JH-ERP native CI landscape","resultPath":"' + (Esc $landResultPath) + '","layout":' + $layout + '}'
[System.IO.File]::WriteAllText($landJobPath, $landJob, (New-Object System.Text.UTF8Encoding($false)))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $here 'jh-gdi-print.ps1') -Source (Join-Path $here 'JhGdiPrint.cs') -Job $landJobPath -Cache $cache -ExpectedCacheHash $dllHash -Result $landResultPath
$code4 = $LASTEXITCODE
$r4 = [System.IO.File]::ReadAllText($landResultPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($code4 -ne 0 -or -not $r4.ok -or $r4.pages -ne 2) { throw "landscape print failed: $($r4.error)" }
if ($r4.actualWidthMm -le 0 -or $r4.actualHeightMm -le 0) { throw "landscape actual dimensions missing" }
Write-Host "landscape print ok: $($r4.actualWidthMm)x$($r4.actualHeightMm)mm"

# Fifth run: registerForms action (verifies OpenPrinterW SERVER_ACCESS_ADMINISTER / AddFormW or needsAdmin response).
$formsJobPath = Join-Path $OutDir 'jh-native-forms-job.json'
$formsResultPath = Join-Path $OutDir 'jh-native-forms.result.json'
if (Test-Path $formsResultPath) { Remove-Item $formsResultPath -Force }
$formsJob = '{"action":"registerForms","printer":"' + (Esc $printer) + '","resultPath":"' + (Esc $formsResultPath) + '"}'
[System.IO.File]::WriteAllText($formsJobPath, $formsJob, (New-Object System.Text.UTF8Encoding($false)))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $here 'jh-gdi-print.ps1') -Source (Join-Path $here 'JhGdiPrint.cs') -Job $formsJobPath -Cache $cache -ExpectedCacheHash $dllHash -Result $formsResultPath
$code5 = $LASTEXITCODE
$r5 = [System.IO.File]::ReadAllText($formsResultPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($code5 -ne 0 -or (-not $r5.ok -and -not $r5.needsAdmin)) { throw "registerForms failed: $($r5.error)" }
if ($r5.ok -and (($r5.added + $r5.existed) -lt 3)) { throw "registerForms incomplete: added=$($r5.added) existed=$($r5.existed)" }
Write-Host "registerForms ok=$($r5.ok) added=$($r5.added) existed=$($r5.existed) needsAdmin=$($r5.needsAdmin)"

Write-Host 'native GDI print smoke test passed'
