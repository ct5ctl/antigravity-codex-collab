param(
    [Parameter(Mandatory = $true)]
    [string]$TasksFile,

    [string]$Workdir = "",

    [string]$MaxWorkers,

    [string]$Config = "",

    [string]$DataDir = "",

    [switch]$Json,

    [string]$Distro = "",

    [switch]$NativeWindows,

    [switch]$Fast,

    [switch]$IncludeRaw
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$dispatcher = Join-Path $PSScriptRoot "codex_parallel.py"
if (-not (Test-Path -LiteralPath $dispatcher -PathType Leaf)) {
    [Console]::Error.WriteLine("codex_parallel.py not found next to this launcher.")
    exit 2
}

$onWindows = $env:OS -eq "Windows_NT"
$useWsl = $onWindows -and -not $NativeWindows
$distroArgs = @()
if ($useWsl) {
    $targetDistro = if ($Distro) { $Distro } else { $env:CODEX_WSL_DISTRO }
    if ($targetDistro) { $distroArgs = @("-d", $targetDistro) }
    if (-not $DataDir) {
        $DataDir = if ($env:PLUGIN_DATA) { $env:PLUGIN_DATA } else { $env:CODEX_COLLAB_DATA_DIR }
    }
}

function Convert-ToWslPath([string]$Path) {
    if ($Path -eq "-") { return $Path }
    $forwardPath = $Path -replace '\\', '/'
    if ($forwardPath -match '^//(?:wsl\.localhost|wsl\$)/[^/]+(/.*)?$') {
        if ($Matches[1]) { return $Matches[1] }
        return "/"
    }
    if ($forwardPath -match '^/(?!/)|^~(?:/|$)') { return $forwardPath }
    $absolute = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path) -replace '\\', '/'
    $translated = (& wsl.exe @distroArgs --exec wslpath -u $absolute | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $translated) {
        throw "Failed to translate path for WSL2: $Path"
    }
    return $translated
}

try {
    if ($useWsl) {
        $dispatcher = Convert-ToWslPath $dispatcher
        $TasksFile = Convert-ToWslPath $TasksFile
        if ($Workdir) { $Workdir = Convert-ToWslPath $Workdir }
        if ($Config) { $Config = Convert-ToWslPath $Config }
        if ($DataDir) { $DataDir = Convert-ToWslPath $DataDir }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 2
}

$dispatchArgs = @("--tasks-file=$TasksFile")
if ($Workdir) { $dispatchArgs += "--workdir=$Workdir" }
if ($PSBoundParameters.ContainsKey("MaxWorkers")) { $dispatchArgs += "--max-workers=$MaxWorkers" }
if ($Config) { $dispatchArgs += "--config=$Config" }
if ($DataDir) { $dispatchArgs += "--data-dir=$DataDir" }
if ($Json) { $dispatchArgs += "--json" }
if ($IncludeRaw) { $dispatchArgs += "--include-raw" }
if ($Fast) { $dispatchArgs += "--fast" }

$runnerArgs = @("-X", "utf8", $dispatcher) + $dispatchArgs
if ($useWsl) {
    $runner = "wsl.exe"
    $runnerArgs = $distroArgs + @("--exec", "python3") + $runnerArgs
} else {
    $commands = if ($onWindows) { @("python", "python3") } else { @("python3", "python") }
    $python = Get-Command -Name $commands -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $python) {
        [Console]::Error.WriteLine("Python 3 was not found on PATH.")
        exit 127
    }
    $runner = $python.Source
}

# Windows PowerShell 5.1 turns redirected native stderr into a terminating error under Stop.
$ErrorActionPreference = "Continue"
$pipedManifest = if ($TasksFile -eq "-") { @($input) -join "`n" }
if ($pipedManifest) {
    $pipedManifest | & $runner @runnerArgs
} else {
    & $runner @runnerArgs
}
exit $LASTEXITCODE
