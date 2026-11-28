param(
    [ValidateSet("ask", "review", "edit", "resume")]
    [string]$Mode = "ask",

    [ValidateSet("", "plan", "review", "debug")]
    [string]$Preset = "",

    [string]$Workdir = ".",

    [string]$Prompt = "",

    [string]$PromptFile = "",

    [string]$ThreadId = "",

    [string]$Model = "",

    [ValidateSet("", "low", "medium", "high", "xhigh", "max", "ultra")]
    [string]$Effort = "",

    [switch]$Worktree,

    [switch]$Uncommitted,

    [string]$Base = "",

    [string]$Commit = "",

    [string]$Distro = "",

    [switch]$NativeWindows,

    [string[]]$ScopePaths = @(),

    [string]$Config = "",

    [switch]$DetectScope,

    [switch]$SaveScope,

    [string]$DataDir = "",

    [string[]]$AllowPaths = @(),

    [string[]]$GeminiOnlyPaths = @(),

    [switch]$NarrowWorkdir,

    [switch]$IgnoreLearnedScopes,

    [switch]$Fast,

    [switch]$StrictPreflight
)

$ErrorActionPreference = "Stop"
# The bridge uses nonzero exit codes for routing and refusal results.
$PSNativeCommandUseErrorActionPreference = $false
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$bridgeLocalPath = Join-Path $PSScriptRoot "codex_bridge.py"
if (-not (Test-Path $bridgeLocalPath)) {
    Write-Error "codex_bridge.py not found next to invoke-codex.ps1: $bridgeLocalPath"
    exit 2
}

$tmpPromptFile = $null
try {
    $resolvedPromptFile = $PromptFile
    if (-not $resolvedPromptFile -and $Prompt) {
        $tmpPromptFile = [System.IO.Path]::Combine(
            [System.IO.Path]::GetTempPath(),
            "agy_codex_prompt_" + [Guid]::NewGuid().ToString("N") + ".txt"
        )
        [System.IO.File]::WriteAllText($tmpPromptFile, $Prompt, [System.Text.UTF8Encoding]::new($false))
        $resolvedPromptFile = $tmpPromptFile
    } elseif ($resolvedPromptFile) {
        $resolvedPromptFile = (Resolve-Path $resolvedPromptFile).Path
    }

    $resolvedWorkdir = $Workdir
    if ($Workdir -eq "." -or -not $Workdir) {
        $resolvedWorkdir = (Get-Location).Path
    }

    $bridgeArgs = @(
        "--mode", $Mode
    )

    if ($Preset) { $bridgeArgs += @("--preset", $Preset) }

    if (-not $NativeWindows -and -not $DataDir) {
        $DataDir = if ($env:PLUGIN_DATA) { $env:PLUGIN_DATA } else { $env:CODEX_COLLAB_DATA_DIR }
    }
    if ($NativeWindows) {
        $bridgeArgs += @("--workdir", $resolvedWorkdir)
        if ($resolvedPromptFile) { $bridgeArgs += @("--prompt-file", $resolvedPromptFile) }
        if ($Config) { $bridgeArgs += @("--config", $Config) }
        if ($DataDir) { $bridgeArgs += @("--data-dir", $DataDir) }
    } else {
        $bridgeArgs += @("--workdir", ($resolvedWorkdir -replace '\\', '/'))
        if ($resolvedPromptFile) { $bridgeArgs += @("--prompt-file", ($resolvedPromptFile -replace '\\', '/')) }
        if ($Config) { $bridgeArgs += @("--config", ($Config -replace '\\', '/')) }
        if ($DataDir) { $bridgeArgs += @("--data-dir", ($DataDir -replace '\\', '/')) }
    }
    foreach ($scopePath in $ScopePaths) {
        $bridgeArgs += "--scope-paths=$($scopePath -replace '\\', '/')"
    }

    if ($ThreadId) { $bridgeArgs += @("--thread-id", $ThreadId) }
    if ($Model) { $bridgeArgs += @("--model", $Model) }
    if ($Effort) { $bridgeArgs += @("--effort", $Effort) }
    if ($Fast) { $bridgeArgs += "--fast" }
    if ($StrictPreflight) { $bridgeArgs += "--strict-preflight" }
    if ($Worktree) { $bridgeArgs += @("--worktree") }
    if ($Uncommitted) { $bridgeArgs += @("--uncommitted") }
    if ($Base) { $bridgeArgs += @("--base", $Base) }
    if ($Commit) { $bridgeArgs += @("--commit", $Commit) }
    if ($DetectScope) { $bridgeArgs += "--detect-scope" }
    if ($SaveScope) { $bridgeArgs += "--save-scope" }
    foreach ($scopePath in $AllowPaths) { $bridgeArgs += "--allow-paths=$scopePath" }
    foreach ($scopePath in $GeminiOnlyPaths) { $bridgeArgs += "--gemini-only-paths=$scopePath" }
    if ($PSBoundParameters.ContainsKey("NarrowWorkdir")) {
        $bridgeArgs += $(if ($NarrowWorkdir) { "--narrow-workdir" } else { "--no-narrow-workdir" })
    }
    if ($IgnoreLearnedScopes) { $bridgeArgs += "--ignore-learned-scopes" }

    if ($NativeWindows) {
        $py = Get-Command python -ErrorAction SilentlyContinue
        if (-not $py) { $py = Get-Command python3 -ErrorAction SilentlyContinue }
        if (-not $py) {
            Write-Error "Python 3 not found on Windows PATH."
            exit 127
        }
        & $py.Source -X utf8 $bridgeLocalPath @bridgeArgs
        exit $LASTEXITCODE
    }

    # Default on Windows: run inside WSL2 (uses default WSL distro unless -Distro or $env:CODEX_WSL_DISTRO is set)
    $targetDistro = if ($Distro) { $Distro } elseif ($env:CODEX_WSL_DISTRO) { $env:CODEX_WSL_DISTRO } else { "" }
    $distroPrefix = @()
    if ($targetDistro) {
        $distroPrefix = @("-d", $targetDistro)
    }

    $bridgeWinForward = $bridgeLocalPath -replace '\\', '/'
    $bridgeWslPath = (& wsl.exe @distroPrefix --exec wslpath -u $bridgeWinForward 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $bridgeWslPath) {
        Write-Error "Failed to resolve bridge path inside WSL2. Make sure WSL2 is installed or pass -NativeWindows. Output: $bridgeWslPath"
        exit 1
    }

    & wsl.exe @distroPrefix --exec python3 -X utf8 $bridgeWslPath @bridgeArgs
    exit $LASTEXITCODE
}
finally {
    if ($tmpPromptFile -and (Test-Path $tmpPromptFile)) {
        Remove-Item -Path $tmpPromptFile -Force -ErrorAction SilentlyContinue
    }
}
