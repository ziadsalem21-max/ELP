param(
    [ValidateSet('docker', 'podman')]
    [string]$Engine = 'podman',
    [switch]$InfrastructureOnly,
    [switch]$Smoke,
    [string]$WebPort,
    [string]$MailPort
)

$ErrorActionPreference = 'Stop'
$launchArguments = @('--engine', $Engine)
if ($InfrastructureOnly) { $launchArguments += '--infra-only' }
if ($Smoke) { $launchArguments += '--smoke' }
if ($WebPort) { $launchArguments += @('--web-port', $WebPort) }
if ($MailPort) { $launchArguments += @('--mail-port', $MailPort) }
& node (Join-Path $PSScriptRoot 'start-local.mjs') @launchArguments
if ($LASTEXITCODE -ne 0) { throw "ZIAD launch exited with code $LASTEXITCODE." }
