[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}$')][string]$Version,
    [switch]$InitializePublisher
)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'Orchestrator'
$root = Join-Path $base 'LoomPublisher'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Assert-PrivateDirectory($dir) {
    if ($dir -notmatch '^C:\\' -or !(Test-Path -LiteralPath $dir -PathType Container)) { throw 'Missing private directory' }
    for ($d = Get-Item -LiteralPath $dir; $d; $d = $d.Parent) {
        if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
    }
    $acl = Get-Acl -LiteralPath $dir
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { throw 'Unexpected directory owner' }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid,'S-1-5-18')) { throw 'Publisher directory must be private' }
    }
}
Assert-PrivateDirectory $base
$bin = (Resolve-Path -LiteralPath "$PSScriptRoot\..\target\release\orch-node.exe").Path
foreach ($mode in 'loom','otter') {
    $probe = & $bin "--$mode-probe"
    if ($LASTEXITCODE -or $probe -cne "orch.$mode-node.v1 windows-x86_64") { throw 'Executor probe failed' }
}
$node = (Get-Command node.exe).Source
$key = Join-Path $root 'publisher.dpapi'
$pin = Join-Path $root 'publisher.pub'
if ($InitializePublisher) {
    $null = New-Item -ItemType Directory -Path $root
    Assert-PrivateDirectory $root
    $pair = & $node -e 'const c=require("node:crypto"),k=c.generateKeyPairSync("ed25519");console.log(JSON.stringify([k.privateKey.export({format:"pem",type:"pkcs8"}),Buffer.from(k.publicKey.export({format:"jwk"}).x,"base64url").toString("base64")]))' | ConvertFrom-Json
    if ($LASTEXITCODE -or $pair.Count -ne 2) { throw 'Key generation failed' }
    $sealed = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($pair[0]),$null,'CurrentUser')
    [IO.File]::WriteAllBytes($key,$sealed)
    [IO.File]::WriteAllText($pin,$pair[1],[Text.Encoding]::ASCII)
    $pair = $null
    $null = New-Item -ItemType Directory -Path "$root\site"
}
Assert-PrivateDirectory $root
foreach ($file in $key,$pin) {
    if ((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected key link' }
}
$output = Join-Path $root "windows-x86_64-$Version"
$old = $env:LOOM_ORCH_PACKAGE_KEY
try {
    $env:LOOM_ORCH_PACKAGE_KEY = [IO.File]::ReadAllText($pin)
    $raw = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($key),$null,'CurrentUser')
    [Text.Encoding]::ASCII.GetString($raw) | & $node "$PSScriptRoot\loom-package.mjs" $bin windows-x86_64 $Version $output
    if ($LASTEXITCODE) { throw 'Signing failed' }
    & $node "$PSScriptRoot\loom-publish.mjs" publish $output windows-x86_64 "$root\site"
    if ($LASTEXITCODE) { throw 'Publisher or release conflict' }
} finally {
    if ($raw) { [Array]::Clear($raw,0,$raw.Length) }
    $env:LOOM_ORCH_PACKAGE_KEY = $old
}
