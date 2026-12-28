param([switch]$NoOpen)

# Windows PowerShell 5.1 / PowerShell 7；直接运行和双击都默认只写个人题库。
$ErrorActionPreference = 'Stop'
$mode = ''
$alsoCatalog = $false
$strict = $false
foreach ($arg in $args) {
    if ($arg -cin '--local', '--official', '--all') {
        if ($mode -and $mode -cne $arg) { throw 'Choose only one of --local, --official, --all.' }
        $mode = $arg
    } elseif ($arg -cin '--strict', '-Strict') {
        $strict = $true
    } elseif ($arg -cin '--also-catalog', '-AlsoCatalog') {
        $alsoCatalog = $true
    } else {
        throw "Unknown option: $arg"
    }
}
if (-not $mode) { $mode = '--local' }
if ($mode -eq '--local') {
    if ($alsoCatalog) { throw '--also-catalog requires --official or --all.' }
    Write-Host '仅扫描 banks/local/ 个人题库，不修改 Git 跟踪的官方文件。重建官方题库请传入 --official。'
}

$rootDir = Split-Path -Parent $PSScriptRoot
$banksDir = Join-Path $rootDir 'banks'

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
$gbk = [System.Text.Encoding]::GetEncoding(936)

# 两个运行时均保留对象成员顺序和 JSON 数组（包括空数组、单元素数组）。
if ($PSVersionTable.PSEdition -eq 'Desktop') {
    Add-Type -AssemblyName System.Web.Extensions -ErrorAction Stop
    $script:JsonSerializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $script:JsonSerializer.MaxJsonLength = [int]::MaxValue
    $script:JsonSerializer.RecursionLimit = 100
}

function Read-JsonElement($element) {
    switch ($element.ValueKind.ToString()) {
        'Object' {
            $map = [Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
            foreach ($p in $element.EnumerateObject()) { $map[$p.Name] = Read-JsonElement $p.Value }
            return $map
        }
        'Array' {
            $items = [Collections.Generic.List[object]]::new()
            foreach ($item in $element.EnumerateArray()) { $items.Add((Read-JsonElement $item)) }
            return ,$items.ToArray()
        }
        'String' { return $element.GetString() }
        'Number' { return $element.GetDouble() }
        'True' { return $true }
        'False' { return $false }
        'Null' { return $null }
    }
}

function ConvertFrom-BankJson([string]$text) {
    if ($script:JsonSerializer) { return ,$script:JsonSerializer.DeserializeObject($text) }
    $doc = [System.Text.Json.JsonDocument]::Parse($text)
    try { return ,(Read-JsonElement $doc.RootElement) }
    finally { $doc.Dispose() }
}

# 仅需覆盖以 b / f / n / r / t 开头的命令（其余非法转义在解析阶段必然报错，走默认分支）
$LATEX_AMBIGUOUS_COMMANDS = @(
    'frac', 'tfrac', 'forall', 'fbox',
    'beta', 'binom', 'begin', 'bar', 'bmod', 'big', 'Big', 'bigg', 'Bigg',
    'bigl', 'bigr', 'biggl', 'biggr', 'bold', 'boldsymbol', 'boxed', 'bmatrix', 'bm', 'bot',
    'neq', 'ne', 'nabla', 'notin', 'nu', 'neg', 'nexists', 'nsubseteq', 'nsupseteq',
    'nleq', 'ngeq', 'nmid', 'nparallel', 'nsim', 'ncong', 'not', 'nolimits', 'nolinebreak',
    'right', 'rho', 'rightarrow', 'Rightarrow', 'rightleftharpoons', 'rangle', 'rceil', 'rfloor',
    'times', 'to', 'tan', 'tanh', 'text', 'textrm', 'textbf', 'textit', 'textnormal',
    'textsf', 'texttt', 'theta', 'tau', 'triangle', 'therefore', 'top', 'tilde', 'tbinom', 'tiny'
)
$LATEX_AMBIGUOUS_RE = '^(?:' + ($LATEX_AMBIGUOUS_COMMANDS -join '|') + ')(?![a-zA-Z])'
$MAX_CMD_LEN = 24
$HEX4_RE = '^[0-9a-fA-F]{4}$'
$CONTROL_DEFECT_RE = '[\x08\x09\x0c\x0d]'
$NEWLINE_RESIDUE_RE = '\n(?:eq|abla|otin|exists|subseteq|supseteq|leq|geq|mid|parallel|sim|cong|ot|olimits|olinebreak)(?![a-zA-Z])'

function ConvertTo-Base36([uint32]$value) {
    $digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    if ($value -eq 0) { return '0' }
    $out = ''
    $v = [int64]$value
    while ($v -gt 0) {
        $rem = [int]($v % 36)
        $out = $digits[$rem] + $out
        $v = [int64][math]::Floor(($v - $rem) / 36)
    }
    return $out
}

# 与 assets/app.js 的 FNV-1a 32 位短哈希（UTF-16 码元 + base36）完全一致
function Get-ShortHash([string]$text) {
    $h = [uint32]2166136261
    $s = [string]$text
    for ($i = 0; $i -lt $s.Length; $i++) {
        $unit = [uint32][int][char]$s[$i]
        $x = [uint64]($h -bxor $unit)
        $h = [uint32](($x * [uint64]16777619) -band [uint64]4294967295)
    }
    return (ConvertTo-Base36 $h)
}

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
            if ($nx -ceq 'u') {
                $hexLen = [Math]::Min(4, $n - ($i + 2))
                if ($hexLen -eq 4) {
                    $hex = $s.Substring($i + 2, 4)
                    if ([regex]::IsMatch($hex, $HEX4_RE)) {
                        [void]$sb.Append($s.Substring($i, 6))
                        $i += 6
                        continue
                    }
                }
            }
            $tailLen = [Math]::Min($MAX_CMD_LEN, $n - ($i + 1))
            $tail = $s.Substring($i + 1, $tailLen)
            if ([regex]::IsMatch($tail, $LATEX_AMBIGUOUS_RE)) {
                [void]$sb.Append('\\')
                $i++
                continue
            }
            if ($nx -cin 'n', 'r', 't', 'b', 'f') {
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
        if ($ch -eq "`t") {
            [void]$sb.Append('\t')
            $i++
            continue
        }
        [void]$sb.Append($ch)
        $i++
    }
    return $sb.ToString()
}

function Get-Prop($obj, [string]$name) {
    if ($obj -is [Collections.IDictionary]) { return ,$obj[$name] }
}

function Get-Strings($node) {
    if ($node -is [string]) { return $node }
    if ($node -is [Collections.IDictionary]) {
        foreach ($key in $node.Keys) { Get-Strings $node[$key] }
    } elseif ($node -is [Collections.IList]) {
        foreach ($item in $node) { Get-Strings $item }
    }
}

function Test-ControlDefect($node) {
    if ($null -eq $node) { return $false }
    if ($node -is [string]) {
        if ([regex]::IsMatch($node, $CONTROL_DEFECT_RE)) { return $true }
        if ([regex]::IsMatch($node, $NEWLINE_RESIDUE_RE)) { return $true }
        return $false
    }
    foreach ($s in (Get-Strings $node)) {
        if ([regex]::IsMatch($s, $CONTROL_DEFECT_RE)) { return $true }
        if ([regex]::IsMatch($s, $NEWLINE_RESIDUE_RE)) { return $true }
    }
    return $false
}

function Test-BraceImbalance([string]$s) {
    $depth = 0
    for ($i = 0; $i -lt $s.Length; $i++) {
        $ch = $s[$i]
        if ($ch -eq '\') { $i++; continue }
        if ($ch -eq '{') { $depth++ }
        elseif ($ch -eq '}') {
            $depth--
            if ($depth -lt 0) { return $true }
        }
    }
    return ($depth -ne 0)
}

function ConvertTo-JsonString([string]$s) {
    if ($s -cnotmatch '["\\\x00-\x1f]') { return '"' + $s + '"' }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($ch in $s.ToCharArray()) {
        $code = [int][char]$ch
        if ($ch -eq '"') { [void]$sb.Append('\"') }
        elseif ($ch -eq '\') { [void]$sb.Append('\\') }
        elseif ($code -eq 8) { [void]$sb.Append('\b') }
        elseif ($code -eq 12) { [void]$sb.Append('\f') }
        elseif ($code -eq 10) { [void]$sb.Append('\n') }
        elseif ($code -eq 13) { [void]$sb.Append('\r') }
        elseif ($code -eq 9) { [void]$sb.Append('\t') }
        elseif ($code -lt 32) { [void]$sb.Append(('\u{0:x4}' -f $code)) }
        else { [void]$sb.Append($ch) }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Protect-ScriptJson([string]$json) {
    return $json.Replace('</', '<\/').Replace([string][char]0x2028, '\u2028').Replace([string][char]0x2029, '\u2029')
}

# 不依赖 ConvertTo-Json 的平台转义、缩进和日期转换。分片用紧凑 JSON，清单缩进两格。
function ConvertTo-BankJson($value, [int]$indent = -1) {
    if ($null -eq $value) { return 'null' }
    if ($value -is [string]) { return ConvertTo-JsonString $value }
    if ($value -is [bool]) { return $value.ToString().ToLowerInvariant() }
    $isMap = $value -is [Collections.IDictionary]
    if (-not $isMap -and $value -isnot [Collections.IList]) {
        return ([double]$value).ToString('R', [Globalization.CultureInfo]::InvariantCulture)
    }
    $next = -1
    $colon = ':'
    if ($indent -ge 0) { $next = $indent + 2; $colon = ': ' }
    if ($isMap) {
        $left = '{'; $right = '}'
        $parts = foreach ($key in $value.Keys) {
            (ConvertTo-JsonString $key) + $colon + (ConvertTo-BankJson $value[$key] $next)
        }
    } else {
        $left = '['; $right = ']'
        $parts = foreach ($item in $value) { ConvertTo-BankJson $item $next }
    }
    if ($indent -lt 0 -or $null -eq $parts) { return $left + ($parts -join ',') + $right }
    $line = "`n" + (' ' * $next)
    return $left + $line + ($parts -join (',' + $line)) + "`n" + (' ' * $indent) + $right
}

function Get-ContentDigest([string]$json) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($utf8NoBom.GetBytes($json))
        return [BitConverter]::ToString($hash, 0, 4).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Get-SafeChunkName([string]$relPath) {
    $base = [regex]::Replace($relPath, '\.json$', '', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $slug = [regex]::Replace($base, '[^A-Za-z0-9]+', '-').Trim('-').ToLowerInvariant()
    if ($slug.Length -gt 48) { $slug = $slug.Substring(0, 48) }
    if (-not $slug) { $slug = 'bank' }
    return ($slug + '-' + (Get-ShortHash $relPath))
}

function Get-Tally($values) {
    $map = New-Object 'System.Collections.Specialized.OrderedDictionary'
    foreach ($v in $values) {
        if (-not $v) { continue }
        if ($map.Contains($v)) { $map[$v] = [int]$map[$v] + 1 } else { $map[$v] = 1 }
    }
    foreach ($k in $map.Keys) { [ordered]@{ name = $k; count = $map[$k] } }
}

function Test-BankQuality($questions, [string]$relName) {
    $errors = New-Object System.Collections.ArrayList
    $warnings = New-Object System.Collections.ArrayList
    $missingTags = 0
    $unbalanced = 0
    $duplicateStems = 0
    $seenIds = [Collections.Hashtable]::new([StringComparer]::Ordinal)
    $stemSeen = @{}

    for ($idx = 0; $idx -lt $questions.Count; $idx++) {
        $q = $questions[$idx]
        $label = ($relName + ' 第 ' + ($idx + 1) + ' 题')
        if ($q -isnot [Collections.IDictionary]) {
            [void]$errors.Add($label + '：不是对象')
            continue
        }
        $rawId = Get-Prop $q 'id'
        $qId = ''
        if ($null -ne $rawId) { $qId = ([string]$rawId).Trim() }
        if (-not $qId) { $qId = ('Q' + ($idx + 1).ToString('000')) }
        if ($seenIds.ContainsKey($qId)) { [void]$errors.Add($label + '：题号重复 "' + $qId + '"') }
        $seenIds[$qId] = $true

        $stem = Get-Prop $q 'stem'
        if (-not ($stem -is [string]) -or -not $stem.Trim()) {
            [void]$errors.Add($label + '（' + $qId + '）：题干为空')
        } else {
            $key = ([regex]::Replace($stem, '\s+', '')).ToLowerInvariant()
            if ($key) {
                if ($stemSeen.ContainsKey($key)) { $duplicateStems++ } else { $stemSeen[$key] = $qId }
            }
        }

        $kind = Get-Prop $q 'kind'
        if ($kind -cne 'proof') {
            $options = Get-Prop $q 'options'
            $optList = @()
            if ($options -is [System.Collections.IList]) { $optList = @($options) }
            if ($optList.Count -lt 2) { [void]$errors.Add($label + '（' + $qId + '）：选项少于 2 个') }
            $optionIds = [Collections.Hashtable]::new([StringComparer]::Ordinal)
            foreach ($o in $optList) {
                $oid = Get-Prop $o 'id'
                if ($null -ne $oid) {
                    $oidText = ([string]$oid).Trim()
                    if ($oidText) { $optionIds[$oidText] = $true }
                }
            }
            $correct = Get-Prop $q 'correctOptionIds'
            $correctList = @()
            if ($correct -is [System.Collections.IList]) { $correctList = @($correct) }
            if ($correctList.Count -eq 0) {
                [void]$errors.Add($label + '（' + $qId + '）：缺少 correctOptionIds')
            } else {
                foreach ($cid in $correctList) {
                    $cidText = ''
                    if ($null -ne $cid) { $cidText = ([string]$cid).Trim() }
                    if (-not $optionIds.ContainsKey($cidText)) {
                        [void]$errors.Add($label + '（' + $qId + '）：correctOptionIds 含未知选项 "' + $cidText + '"')
                    }
                }
            }
        }

        $tags = Get-Prop $q 'tags'
        $tagCount = 0
        if ($tags -is [System.Collections.IList]) {
            foreach ($t in $tags) {
                if (($t -is [string]) -and $t.Trim()) { $tagCount++ }
            }
        }
        if ($tagCount -eq 0) { $missingTags++ }

        foreach ($s in (Get-Strings $q)) {
            if (Test-BraceImbalance $s) { $unbalanced++ }
        }
    }

    if ($unbalanced) { [void]$warnings.Add($relName + '：' + $unbalanced + ' 处文本 LaTeX 花括号不平衡') }
    if ($duplicateStems) { [void]$warnings.Add($relName + '：' + $duplicateStems + ' 处重复题干') }
    if ($missingTags) { [void]$warnings.Add($relName + '：' + $missingTags + ' 题缺少 tags') }

    return @{
        Errors = $errors
        Warnings = $warnings
        MissingTags = $missingTags
        Unbalanced = $unbalanced
        DuplicateStems = $duplicateStems
    }
}

function Get-BankFiles([string]$dir, [string]$prefix, [bool]$local) {
    foreach ($f in (Get-ChildItem -LiteralPath $dir -Force)) {
        if ($f.Name.StartsWith('.') -or ($f.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        if ($f.PSIsContainer) {
            if ($f.Name -in '_chunks', '_local_chunks', 'backup', 'backups') { continue }
            if (-not $prefix -and (($f.Name -eq 'local') -ne $local)) { continue }
            Get-BankFiles $f.FullName ($prefix + $f.Name + '/') $local
        } elseif (($prefix -or -not $local) -and $f.Extension -eq '.json') {
            $prefix + $f.Name
        }
    }
}

function Read-Bank([string]$relName) {
    $bytes = [IO.File]::ReadAllBytes((Join-Path $banksDir $relName))
    try { $raw = $strictUtf8.GetString($bytes) }
    catch { $raw = $gbk.GetString($bytes) }
    $raw = $raw.TrimStart([char]0xFEFF)
    try { $bank = ConvertFrom-BankJson $raw }
    catch { $bank = $null }
    if ($null -eq $bank -or (Test-ControlDefect $bank)) {
        Write-Host "  [Auto-Fix] 修复 LaTeX：$relName"
        try { $bank = ConvertFrom-BankJson (Repair-LatexJson $raw) }
        catch { throw "JSON 解析失败：$relName - $($_.Exception.Message)" }
    }
    if ($bank -is [Collections.IDictionary] -and $bank.Keys -cnotcontains 'questions' -and
        ($bank.Keys -ccontains 'backupFormat' -or $bank.Keys -ccontains 'stats' -or
         $bank['format'] -match 'backup' -or $bank['type'] -match 'backup')) { return $null }
    if ($bank -isnot [Collections.IDictionary] -or $bank['questions'] -isnot [Collections.IList]) {
        throw "题库结构非法（缺少 questions 数组）：$relName"
    }
    return $bank
}

function Get-BankId($bank, [string]$relName, [bool]$local, $ids) {
    $clean = [string]$bank['bankId']
    if (-not $clean) {
        $clean = $relName.Substring(0, $relName.Length - 5)
        if ($local) { $clean = $clean.Substring($clean.IndexOf('/') + 1) }
    }
    $clean = $clean.Trim()
    if ($local) { $clean = ($clean -replace '^(?:local:)+', '').Trim() }
    if (-not $clean) { $clean = 'bank-' + (Get-ShortHash $relName) }
    $id = $clean
    if ($local) {
        $id = 'local:' + $clean
        if ($ids.ContainsKey($id)) {
            $suffix = $id + '__' + (Get-ShortHash $relName)
            $id = $suffix
            for ($i = 2; $ids.ContainsKey($id); $i++) { $id = $suffix + '__' + $i }
        }
    } elseif ($id -match '^local:') {
        throw "官方 bankId 不可使用保留前缀 local:：$relName"
    } elseif ($ids.ContainsKey($id)) {
        throw "官方 bankId 重复 '$id'：$($ids[$id])、$relName"
    }
    $ids[$id] = $relName
    return $id
}

function New-BankPlan([string]$source) {
    $local = $source -eq 'local'
    $chunkDir = '_chunks'
    $manifest = '_manifest.js'
    if ($local) { $chunkDir = '_local_chunks'; $manifest = '_local_manifest.js' }
    $ids = [Collections.Hashtable]::new([StringComparer]::Ordinal)
    $chunks = [ordered]@{}
    $banks = [Collections.Generic.List[object]]::new()
    $catalog = [Collections.Generic.List[string]]::new()
    $totalErrors = 0
    $totalQuestions = 0
    [string[]]$names = @(Get-BankFiles $banksDir '' $local)
    [Array]::Sort($names, [StringComparer]::Ordinal)
    foreach ($relName in $names) {
        $bank = Read-Bank $relName
        if ($null -eq $bank) { continue }
        $bank['bankId'] = Get-BankId $bank $relName $local $ids
        $questions = $bank['questions']
        $stats = Test-BankQuality $questions $relName
        foreach ($w in $stats.Warnings) { Write-Host "  [WARN] $w" -ForegroundColor Yellow }
        foreach ($e in $stats.Errors) { Write-Host "  [ERROR] $e" -ForegroundColor Red }
        $totalErrors += $stats.Errors.Count
        $totalQuestions += $questions.Count

        $json = ConvertTo-BankJson $bank
        $digest = Get-ContentDigest $json
        $slug = Get-SafeChunkName $relName
        $name = "$slug.$digest.bank.js"
        for ($i = 2; $chunks.Contains($name); $i++) { $name = "$slug-$i.$digest.bank.js" }
        $fileJson = Protect-ScriptJson (ConvertTo-JsonString $relName)
        $bankJson = Protect-ScriptJson $json
        $chunks[$name] = "/* Auto-generated bank chunk - do not edit manually */`n" +
            "window.__PQ_REGISTER_BANK__($fileJson, $bankJson);`n"
        if (-not $local -and $alsoCatalog) {
            $catalog.Add('  {"fileName": ' + $fileJson + ', "bank": ' + $bankJson + '}')
        }

        $categories = [Collections.Generic.List[string]]::new()
        $originTypes = [Collections.Generic.List[string]]::new()
        $tags = [Collections.Generic.List[string]]::new()
        $choiceCount = 0
        $proofCount = 0
        foreach ($q in $questions) {
            if ($q -isnot [Collections.IDictionary]) { continue }
            if ($q['kind'] -ceq 'proof') { $proofCount++ } else { $choiceCount++ }
            if ($q['category'] -is [string]) { $categories.Add($q['category'].Trim()) }
            if ($q['originType'] -is [string]) { $originTypes.Add($q['originType'].Trim()) }
            if ($q['tags'] -is [Collections.IList]) {
                foreach ($t in $q['tags']) { if ($t -is [string]) { $tags.Add($t.Trim()) } }
            }
        }
        $issuesCount = 0
        if ($bank['issues'] -is [Collections.IList]) { $issuesCount = $bank['issues'].Count }
        $title = [string]$bank['title']
        if (-not $title) { $title = $relName.Substring(0, $relName.Length - 5) }
        $banks.Add([ordered]@{
            bankId = $bank['bankId']
            source = $source
            fileName = $relName
            chunkFile = "$chunkDir/$name"
            contentDigest = $digest
            subject = ([string]$bank['subject']).Trim()
            title = $title.Trim()
            description = ([string]$bank['description']).Trim()
            bankVersion = ([string]$bank['bankVersion']).Trim()
            totalCount = $questions.Count
            choiceCount = $choiceCount
            proofCount = $proofCount
            categories = @(Get-Tally $categories)
            originTypes = @(Get-Tally $originTypes)
            tags = @(Get-Tally $tags)
            issuesCount = $issuesCount
        })
    }
    $manifestJson = Protect-ScriptJson (ConvertTo-BankJson ([ordered]@{version = 2; banks = $banks}) 0)
    if ($local) {
        $manifestJs = "/* Auto-generated local bank manifest (gitignored) - do not edit manually */`n" +
            "window.__PORTABLE_QUIZ_LOCAL_MANIFEST__ = $manifestJson;`n"
    } else {
        $manifestJs = "/* Auto-generated bank manifest - do not edit manually */`n" +
            "window.__PORTABLE_QUIZ_MANIFEST__ = $manifestJson;`n"
    }
    $catalogJs = $null
    if (-not $local -and $alsoCatalog) {
        $catalogJs = "/* Auto-generated question bank catalog - do not edit manually */`n" +
            "window.__PORTABLE_QUIZ_CATALOG__ = [`n" + ($catalog -join ",`n") + "`n];`n"
    }
    Write-Host "  [$source] $($banks.Count) 套题库 / $totalQuestions 题 / 校验错误 $totalErrors"
    if ($strict -and $totalErrors) { throw '--strict：存在题级校验错误，构建失败' }
    return @{ChunkDir = $chunkDir; Chunks = $chunks; Manifest = $manifest; ManifestJs = $manifestJs; CatalogJs = $catalogJs}
}

function Add-StagedFile([string]$path, [string]$content, $staged) {
    if (Test-Path -LiteralPath $path) {
        if (-not [IO.File]::Exists($path) -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {
            throw "输出不是普通文件：$path"
        }
        if ([string]::Equals([IO.File]::ReadAllText($path).Replace("`r`n", "`n"), $content, [StringComparison]::Ordinal)) { return }
    }
    $tmp = "$path.$PID.tmp"
    $stream = [IO.File]::Open($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
        $staged[$tmp] = $path
        $bytes = $utf8NoBom.GetBytes($content)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
}

function Publish-BankPlans($plans) {
    $staged = [ordered]@{}
    $stale = [Collections.Generic.List[string]]::new()
    try {
        foreach ($plan in $plans) {
            $dir = Join-Path $banksDir $plan.ChunkDir
            [void][IO.Directory]::CreateDirectory($dir)
            if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) { throw "分片目录非法：$dir" }
            foreach ($f in (Get-ChildItem -LiteralPath $dir -File -Force)) {
                if ($f.Name.EndsWith('.bank.js') -and -not $plan.Chunks.Contains($f.Name) -and
                    -not ($f.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stale.Add($f.FullName) }
            }
            if ($plan.ChunkDir -eq '_chunks' -and -not $plan.CatalogJs) {
                $legacy = Join-Path $banksDir '_catalog.js'
                if ([IO.File]::Exists($legacy) -and -not ([IO.File]::GetAttributes($legacy) -band [IO.FileAttributes]::ReparsePoint)) {
                    $stale.Add($legacy)
                }
            }
            foreach ($name in $plan.Chunks.Keys) {
                Add-StagedFile (Join-Path $dir $name) $plan.Chunks[$name] $staged
            }
            if ($plan.CatalogJs) { Add-StagedFile (Join-Path $banksDir '_catalog.js') $plan.CatalogJs $staged }
            Add-StagedFile (Join-Path $banksDir $plan.Manifest) $plan.ManifestJs $staged
        }
        foreach ($tmp in $staged.Keys) {
            $path = $staged[$tmp]
            if ([IO.File]::Exists($path)) { [IO.File]::Replace($tmp, $path, [NullString]::Value) }
            else { [IO.File]::Move($tmp, $path) }
        }
        foreach ($path in $stale) { [IO.File]::Delete($path) }
    } finally {
        foreach ($tmp in $staged.Keys) { [IO.File]::Delete($tmp) }
    }
}

$plans = @(
    if ($mode -ne '--local') { New-BankPlan 'official' }
    if ($mode -ne '--official') { New-BankPlan 'local' }
)
Publish-BankPlans $plans

if (-not $NoOpen) {
    $indexHtml = Join-Path $rootDir 'index.html'
    if (Test-Path -LiteralPath $indexHtml) {
        Start-Process -FilePath $indexHtml
    }
}
