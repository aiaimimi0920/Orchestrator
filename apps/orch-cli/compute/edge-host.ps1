[CmdletBinding(DefaultParameterSetName='Check')]
param(
    [Parameter(ParameterSetName='Register', Mandatory=$true)]
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [Parameter(ParameterSetName='Check')][switch]$Check
)
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'OrchCompute\scheduler'
if ($root -notmatch '^C:\\' -or !(Test-Path -LiteralPath $root -PathType Container) -or
    ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid scheduler directory' }
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl=Get-Acl -LiteralPath $root
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid -or !$acl.AreAccessRulesProtected) { throw 'Private scheduler directory required' }
foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid,'S-1-5-18','S-1-5-32-544')) { throw 'Unexpected scheduler principal' }
}
if ($PSCmdlet.ParameterSetName -eq 'Check') { return }
$name='com.yamiyu.orch'
$key="HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$name"
$cmd=Join-Path $root 'edge-native.cmd'
$manifest=Join-Path $root 'edge-native.json'
if ((Test-Path -LiteralPath $key) -or (Test-Path -LiteralPath $cmd) -or (Test-Path -LiteralPath $manifest)) { throw 'Host already exists' }
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$entry=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'edge-native.cjs')).Path
if (!$entry.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -or $node -notmatch '^C:\\' -or
    ($node+$entry) -match '[^\x20-\x7e]|[%!"&^|<>]') { throw 'Use the private local package and a safe Node installation path' }
$utf8=New-Object System.Text.UTF8Encoding($false)
# Edge checks the exact origin. Never expand browser arguments in the shell.
[IO.File]::WriteAllText($cmd,"@echo off`r`n`"$node`" `"$entry`"`r`n",$utf8)
$data=@{name=$name;description='Orch session scheduler';path=$cmd;type='stdio';allowed_origins=@("chrome-extension://$ExtensionId/")}
[IO.File]::WriteAllText($manifest,($data|ConvertTo-Json),$utf8)
New-Item -Path $key -Value $manifest -ErrorAction Stop | Out-Null
if ((Get-Item -LiteralPath $key).GetValue('') -ne $manifest) { throw 'Host registration not confirmed' }
