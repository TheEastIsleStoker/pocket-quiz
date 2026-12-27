param(
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions

$rootDir = Split-Path -Parent $PSScriptRoot
$banksDir = Join-Path $rootDir 'banks'
if (-not (Test-Path -LiteralPath $banksDir)) {
    New-Item -ItemType Directory -Path $banksDir | Out-Null
}

Write-Host '================================================================' -ForegroundColor Cyan
Write-Host '  Scanning banks\*.json and updating banks\_catalog.js ...' -ForegroundColor Cyan
Write-Host '================================================================' -ForegroundColor Cyan

function Repair-LatexJson([string]$s) {
    $sb = New-Object System.Text.StringBuilder
    $inStr = $false
    $n = $s.Length
    $i = 0
    while ($i -lt $n) {
        $ch = $s[$i]
        if (-not $inStr) {
            if ($ch -eq '"') { $inStr = $true }
            [void]$sb.Append($ch)
            $i++
            continue
        }
        if ($ch -eq '"') {
            $inStr = $false
            [void]$sb.Append($ch)
            $i++
            continue
        }
        if ($ch -eq '\') {
            if ($i + 1 -ge $n) {
                [void]$sb.Append('\\')
                $i++
                continue
            }
            $nx = $s[$i + 1]
            if ($nx -eq '"' -or $nx -eq '\' -or $nx -eq '/') {
                [void]$sb.Append('\').Append($nx)
                $i += 2
                continue
            }
            if ($nx -eq 'u' -and ($i + 6 -le $n) -and ($s.Substring($i + 2, 4) -match '^[0-9a-fA-F]{4}$')) {
                [void]$sb.Append($s.Substring($i, 6))
                $i += 6
                continue
            }
            $remLen = [Math]::Min(13, $n - ($i + 1))
            $tail = $s.Substring($i + 1, $remLen)
            if ($tail -match '^(frac|forall|beta|binom|begin|bar|mathbf|bmod|big|times|theta|vartheta|tau|text|textrm|textbf|tan|tanh|tfrac|triangle|therefore|to(?![a-zA-Z])|rightarrow|right|rho|varrho|neq|ne(?![a-zA-Z])|nabla|notin|nu(?![a-zA-Z])|neg|nexists|nsubseteq|nolimits)') {
                [void]$sb.Append('\\')
                $i++
                continue
            }
            if ($nx -eq 'n' -or $nx -eq 'r' -or $nx -eq 't') {
                [void]$sb.Append('\').Append($nx)
                $i += 2
                continue
            }
            [void]$sb.Append('\\')
            $i++
            continue
        }
        if ($ch -eq "`n") {
            [void]$sb.Append('\n')
            $i++
            continue
        }
        if ($ch -eq "`r") {
            $i++
            continue
        }
        [void]$sb.Append($ch)
        $i++
    }
    return $sb.ToString()
}

$files = @(Get-ChildItem -LiteralPath $banksDir -Filter '*.json' -File -Recurse | Sort-Object FullName)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
$gbk = [System.Text.Encoding]::GetEncoding(936)

$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = [int]::MaxValue

$entries = New-Object System.Collections.ArrayList
$totalQ = 0

foreach ($f in $files) {
    $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
    try {
        $raw = $strictUtf8.GetString($bytes)
    } catch {
        $raw = $gbk.GetString($bytes)
    }
    $raw = $raw.TrimStart([char]0xFEFF).Trim()

    $parsed = $null
    try {
        $parsed = $ser.DeserializeObject($raw)
        $reSerialized = $ser.Serialize($parsed)
        if ($reSerialized.IndexOf('\u000c') -ge 0 -or $reSerialized.IndexOf('\u0008') -ge 0 -or $reSerialized.IndexOf('\t') -ge 0 -or $reSerialized.IndexOf([char]12) -ge 0 -or $reSerialized.IndexOf([char]8) -ge 0 -or $reSerialized.IndexOf([char]9) -ge 0) {
            throw 'Control char detected from unescaped LaTeX command'
        }
    } catch {
        Write-Host ('  [Auto-Fix] Repaired LaTeX backslash escapes in: ' + $f.Name) -ForegroundColor Yellow
        $raw = Repair-LatexJson $raw
        $parsed = $ser.DeserializeObject($raw)
    }

    if ($null -eq $parsed -or -not ($parsed -is [System.Collections.IDictionary]) -or -not $parsed.ContainsKey('questions') -or -not ($parsed['questions'] -is [System.Collections.IList])) {
        throw ('Invalid bank object or missing questions array in file: ' + $f.Name)
    }

    $qCount = @($parsed['questions']).Count
    $totalQ += $qCount
    $relName = $f.FullName.Substring($banksDir.Length).TrimStart('\', '/').Replace('\', '/')
    $safeName = $ser.Serialize($relName)
    [void]$entries.Add('  {"fileName": ' + $safeName + ', "bank": ' + $raw + '}')
    Write-Host ('  [OK] ' + $relName + ' (' + $qCount + ' questions)') -ForegroundColor Green
}

$body = ($entries -join ",`n").Replace('</', '<\/')
$headerComment = "/* Auto-generated question bank catalog - do not edit manually */`n"
$outJs = $headerComment + "window.__PORTABLE_QUIZ_CATALOG__ = [`n" + $body + "`n];`n"
$outPath = Join-Path $banksDir '_catalog.js'
$tmpPath = Join-Path $banksDir '_catalog.js.tmp'
[System.IO.File]::WriteAllText($tmpPath, $outJs, $utf8NoBom)
Move-Item -LiteralPath $tmpPath -Destination $outPath -Force

Write-Host ''
Write-Host ('Done! Indexed ' + $files.Count + ' bank(s), total ' + $totalQ + ' questions -> banks\_catalog.js') -ForegroundColor Cyan

if (-not $NoOpen) {
    $indexHtml = Join-Path $rootDir 'index.html'
    if (Test-Path -LiteralPath $indexHtml) {
        Start-Process -FilePath $indexHtml
    }
}
