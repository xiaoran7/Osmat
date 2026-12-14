# Builds Osmat's custom-prefix Termux bootstrap archive (`dev.tanner.osmat`)
# directly on a local Windows host via Docker Desktop using named Linux ext4 volumes.
# Author: Tanner
[CmdletBinding()]
param(
    [ValidateSet("aarch64", "x86_64", "arm", "i686")]
    [string]$Arch = "aarch64",
    [string]$ExtraPkgs = "git,libcurl,openssh,ca-certificates",
    [int]$CpuCount = 8,
    [switch]$Clean,
    [switch]$Pull,
    [switch]$ExportOnly,
    [switch]$KeepDockerRunning
)

$ErrorActionPreference = "Continue"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$androidRoot = Split-Path -Parent $scriptDir
$outDir = Join-Path $androidRoot "app\termux-bootstrap"
$innerScript = Join-Path $scriptDir "container-build-termux-bootstrap.sh"
$pruneScript = Join-Path $scriptDir "prune-termux-bootstrap.py"
$image = "ghcr.io/termux/package-builder:latest"
$repoVolume = "osmat-termux-packages-src"
$dataVolume = "osmat-termux-packages-data"

if (-not (Test-Path $innerScript)) {
    throw "Missing container build script: $innerScript"
}
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$startedDocker = $false
docker info --format "{{.ServerVersion}}" *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Host "[INFO] Starting Docker Desktop..."
    docker desktop start
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start Docker Desktop."
    }
    $startedDocker = $true
}

try {
    $cpuSet = "0-$([Math]::Max(0, $CpuCount - 1))"
    docker image inspect $image *> $null
    if ($Pull -or $LASTEXITCODE -ne 0) {
        Write-Host "[INFO] Pulling $image ..."
        docker pull $image
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to pull $image"
        }
    } else {
        Write-Host "[INFO] Using cached local image $image"
    }

    docker volume create $repoVolume *> $null
    docker volume create $dataVolume *> $null

    $cleanFlag = if ($Clean) { "1" } else { "0" }
    $exportFlag = if ($ExportOnly) { "1" } else { "0" }
    Write-Host "[INFO] Building Termux bootstrap ($Arch) with ExtraPkgs=$ExtraPkgs, cpuset=$cpuSet, exportOnly=$exportFlag ..."
    docker run --rm `
        --init `
        --name "osmat-termux-bootstrap-builder" `
        --cap-add CAP_SYS_ADMIN `
        --device /dev/fuse `
        --security-opt seccomp=unconfined `
        --cpuset-cpus $cpuSet `
        -e "TERMUX_PKG_MAKE_PROCESSES=$CpuCount" `
        -v "${repoVolume}:/home/builder/termux-packages" `
        -v "${dataVolume}:/data" `
        -v "${outDir}:/out" `
        -v "${innerScript}:/tmp/osmat-container-build.sh:ro" `
        -v "${pruneScript}:/tmp/osmat-prune-bootstrap.py:ro" `
        $image `
        bash /tmp/osmat-container-build.sh $Arch $ExtraPkgs $cleanFlag $exportFlag

    if ($LASTEXITCODE -ne 0) {
        throw "Termux bootstrap build failed with exit code $LASTEXITCODE"
    }

    Write-Host "[OK] Local bootstrap build finished: $outDir\bootstrap-$Arch.zip"
} finally {
    docker rm -f "osmat-termux-bootstrap-builder" *> $null
    if ($startedDocker -and -not $KeepDockerRunning) {
        Write-Host "[INFO] Stopping Docker Desktop to release local RAM..."
        docker desktop stop *> $null
    }
}
