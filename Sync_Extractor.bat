@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Wifran Extractor - GitHub Sync
set "WIFRAN_SYNC_SELF=%~f0"
powershell.exe -NoLogo -NoProfile -Command "$s=[IO.File]::ReadAllText($env:WIFRAN_SYNC_SELF); $m=[regex]::Match($s,'(?m)^# === POWERSHELL PAYLOAD ===\r?$'); if(-not $m.Success){exit 1}; & ([scriptblock]::Create($s.Substring($m.Index+$m.Length)))"
set "RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %RESULT%
# === POWERSHELL PAYLOAD ===

$ErrorActionPreference = 'Stop'
$repo = 'F:\Work\AI Projects\wifran-offers-extractor'
$expected = 'https://github.com/ahmed2000ai/WifranExtractor.git'
$remote = 'deployment'

function Confirm-Step([string]$message) {
    return ((Read-Host "$message [Y/N]") -match '^(y|yes)$')
}

function Read-Git {
    $result = @(& git @args)
    if ($LASTEXITCODE -ne 0) { throw 'Git command failed. See the preceding error.' }
    return $result
}

function Run-Git {
    & git @args
    if ($LASTEXITCODE -ne 0) { throw 'Git command failed. See the preceding error.' }
}

function Check-Ignore {
    foreach ($path in @('.env', '.env.local', '.env.production',
                        '.env.development.local', 'keys/', '.next/', 'node_modules/')) {
        & git check-ignore --quiet --no-index -- $path
        if ($LASTEXITCODE -ne 0) {
            throw "Required ignore rule missing or not effective: $path"
        }
    }
    $ignoredTracked = @(Read-Git ls-files -ci --exclude-standard)
    if ($ignoredTracked.Count -gt 0) {
        $ignoredTracked | Write-Host
        throw 'Ignored files are already tracked. Resolve this before pushing.'
    }
}

function Check-Paths($paths) {
    $bad = @($paths | Where-Object {
        $_ -and (
            ($_ -match '(?i)(^|/)\.env[^/]*(/|$)' -and
             $_ -notmatch '(?i)(^|/)\.env\.(example|sample|template)$') -or
            $_ -match '(?i)(^|/)(keys|node_modules|\.next|chrome-profile[^/]*|browser-profile[^/]*|\.auth)(/|$)' -or
            $_ -match '(?i)(^|/)(credentials\.json|service[-_]account[^/]*\.json|secrets(?:\.local)?\.json)$' -or
            $_ -match '(?i)\.(pem|key|p12|pfx|jks|dump|backup|sqlite3?)$'
        )
    } | Sort-Object -Unique)
    if ($bad.Count -gt 0) {
        $bad | Write-Host
        throw 'Potentially sensitive or generated paths found in the index or outgoing history.'
    }
}

function Check-KnownSecrets($values, [string]$revision) {
    # Pass patterns via stdin, not as process arguments, and print filenames only.
    if ($values.Count -eq 0) { return }
    if ($revision -eq 'INDEX') {
        $hits = @($values | & git grep --cached -I -l -F -f -)
    } else {
        $hits = @($values | & git grep -I -l -F -f - $revision)
    }
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        $hits | Write-Host
        throw "Known local credential value found in $revision. Do not push."
    }
    if ($code -ne 1) { throw 'Credential scan failed. Do not push.' }
}

try {
    Write-Host '============================================================'
    Write-Host ' WIFRAN EXTRACTOR - GITHUB SYNC'
    Write-Host '============================================================'
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'Git is not installed or is not on PATH.' }
    if (-not (Test-Path -LiteralPath $repo -PathType Container)) {
        $repo = (Read-Host 'Enter the full local Extractor project folder').Trim().Trim('"')
    }
    Set-Location -LiteralPath $repo
    $root = (Read-Git rev-parse --show-toplevel | Select-Object -First 1)
    $actual = [IO.Path]::GetFullPath($root).TrimEnd([char[]]'\/')
    $selected = [IO.Path]::GetFullPath((Get-Location).Path).TrimEnd([char[]]'\/')
    if ($actual -ne $selected) { throw 'Selected folder must be the Git repository root.' }
    foreach ($required in @('package.json', '.gitignore', '.env.local')) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
            throw "Required local file not found: $required"
        }
    }
    $branch = (Read-Git symbolic-ref --quiet --short HEAD | Select-Object -First 1)
    Write-Host "Local folder: $selected"
    Write-Host "Local branch: $branch"
    Write-Host "Destination:  $expected (main)"
    Check-Ignore

    $remotes = @(Read-Git remote)
    if ($remotes -notcontains $remote) {
        if (-not (Confirm-Step 'Create the deployment remote for WifranExtractor?')) {
            Write-Host 'Cancelled. Nothing pushed.'
            exit 0
        }
        Run-Git remote add $remote $expected
    }
    $fetchUrls = @(Read-Git remote get-url --all $remote)
    $pushUrls = @(Read-Git remote get-url --push --all $remote)
    if ($fetchUrls.Count -ne 1 -or $pushUrls.Count -ne 1 -or
        $fetchUrls[0] -ne $expected -or $pushUrls[0] -ne $expected) {
        throw 'Deployment remote URL does not match the expected repository. No push attempted.'
    }

    # Inspect remote refs; also supports a newly created empty repository.
    $refs = @(Read-Git ls-remote --refs $remote)
    $main = @($refs | Where-Object { $_ -match '\srefs/heads/main$' })
    $base = $null
    if ($main.Count -gt 0) {
        Run-Git fetch --no-tags $remote refs/heads/main
        $base = (Read-Git rev-parse FETCH_HEAD | Select-Object -First 1)
        & git merge-base --is-ancestor $base HEAD
        if ($LASTEXITCODE -ne 0) {
            throw 'Remote main is not an ancestor of local HEAD. Resolve manually; no force push.'
        }
    } elseif ($refs.Count -gt 0) {
        throw 'Remote has refs but no main branch. Inspect the repository manually before publishing.'
    } else {
        Write-Host 'Remote is empty; the first push will create main and publish local history.'
    }

    Write-Host "`nLocal changes:"
    Run-Git status --short
    Write-Host "`nCommits not yet on deployment main:"
    if ($base) { Run-Git log --oneline "$base..HEAD" }
    else { Run-Git log --oneline -10 HEAD }

    if (-not (Confirm-Step 'Stage all non-ignored changes for review?')) {
        Write-Host 'Cancelled. Nothing pushed.'
        exit 0
    }
    Run-Git add -A
    Check-Ignore
    Check-Paths @(Read-Git -c core.quotepath=false ls-files)

    # Read only credential values from the local .env; never print or embed them.
    $secretNames = '^(GEMINI_DEVELOPER_API_KEY|MISTRAL_API_KEY|(?:DEV_)?(?:NEXT_PUBLIC_)?SUPABASE_(?:DB_PASSWORD|ANON_KEY|SERVICE_ROLE_KEY))$'
    $values = @(Get-Content -LiteralPath '.env.local' | ForEach-Object {
        if ($_ -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $name = $Matches[1]
            $value = $Matches[2].Trim()
            if ($name -match $secretNames) {
                if ($value -match '^"([^"]*)"\s*(?:#.*)?$' -or $value -match "^'([^']*)'\s*(?:#.*)?$") {
                    $value = $Matches[1]
                } else {
                    $value = ($value -replace '\s+#.*$', '').Trim()
                }
                if ($value.Length -ge 8) { $value }
            }
        }
    } | Sort-Object -Unique)
    if ($values.Count -eq 0) { throw 'No recognizable credential values in .env.local; review configuration.' }

    $oldEncoding = $OutputEncoding
    try {
        $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
        Check-KnownSecrets $values 'INDEX'
        $range = if ($base) { "$base..HEAD" } else { 'HEAD' }
        $commits = @(Read-Git rev-list $range)
        Write-Host "Checking $($commits.Count) outgoing existing commits for sensitive paths and known local credentials..."
        if ($commits.Count -gt 0) {
            foreach ($commit in $commits) {
                Check-Paths @(Read-Git -c core.quotepath=false ls-tree -r --name-only $commit)
                Check-KnownSecrets $values $commit
            }
        }
    } finally {
        $OutputEncoding = $oldEncoding
        Remove-Variable values -ErrorAction SilentlyContinue
    }

    Write-Host "`nStaged changes:"
    Run-Git diff --cached --stat
    Run-Git diff --cached --name-status
    Write-Host "`nReview the files above. This is not a comprehensive secret audit."
    if (-not (Confirm-Step 'Commit and push to WifranExtractor main?')) {
        Write-Host 'Cancelled. Any staged changes remain staged locally. Nothing pushed.'
        exit 0
    }

    & git diff --cached --quiet
    $diffCode = $LASTEXITCODE
    if ($diffCode -eq 1) {
        Run-Git commit -m ("Wifran Extractor update " + (Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'))
    } elseif ($diffCode -ne 0) {
        throw 'Unable to inspect staged changes.'
    } else {
        Write-Host 'No new staged changes; checking for unpublished commits.'
    }

    Run-Git push --no-follow-tags --recurse-submodules=no $remote HEAD:refs/heads/main
    Write-Host "`nSUCCESS: WifranExtractor GitHub sync completed." -ForegroundColor Green
    Write-Host 'If a Northflank service is connected to this repository/main with CI/CD enabled, it will build and deploy new commits.'
    exit 0
} catch {
    Write-Host "`nERROR: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Sync stopped. No further commands will run.'
    exit 1
}
