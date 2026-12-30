[CmdletBinding()]
param([Parameter(Mandatory)][string]$Config,[switch]$CheckOnly)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
function LocalFile([string]$Path) {
    if($Path -notmatch '^C:[\\/]' -or $Path -match '["\r\n]'){throw 'Expected an absolute C: path'}
    $item=Get-Item -LiteralPath $Path
    if($item.PSIsContainer){throw 'Expected a file'}
    $file=$item.FullName
    while($item){
        if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Use a physical local path'}
        $item=if($item.PSIsContainer){$item.Parent}else{$item.Directory}
    }
    return $file
}
function PrivateFile([string]$Path){
    $file=LocalFile $Path
    $acl=Get-Acl -LiteralPath $file
    foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($identity.User.Value,'S-1-5-18','S-1-5-32-544')){throw 'Restrict access to the operator, SYSTEM and Administrators'}
    }
    return $file
}
$Config=PrivateFile $Config
try {$rows=Get-Content -Raw -LiteralPath $Config -Encoding UTF8 | ConvertFrom-Json} catch {throw 'Invalid private configuration'}
foreach($row in $rows){$null=PrivateFile $row.hubTokenFile}
$runtime=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if($runtime -notmatch '^C:[\\/]'){throw 'Expected a local Node installation'}
$node=LocalFile (& $runtime -p "require('node:fs').realpathSync(process.execPath)")
$entry=LocalFile (Join-Path $PSScriptRoot 'controller.js')
& $node (Join-Path $PSScriptRoot 'preflight.mjs') $Config
if($LASTEXITCODE -ne 0){throw 'Controller preflight failed'}
$name='Orch-Compute-'+$identity.User.Value
$run='& ''{0}'' ''{1}'' ''{2}''; exit $LASTEXITCODE' -f $node.Replace("'","''"),$entry.Replace("'","''"),$Config.Replace("'","''")
$encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($run))
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded" -WorkingDirectory $PSScriptRoot
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal=New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
if($CheckOnly){
    $task=New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
    if($task.Settings.RestartCount -ne 999 -or $task.Principal.RunLevel -ne 'Limited'){throw 'Invalid scheduled task policy'}
    'PASS limited user logon task and restart policy (not registered)'
    return
}
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -ErrorAction Stop | Out-Null
Start-ScheduledTask -TaskName $name
Get-ScheduledTask -TaskName $name | Select-Object TaskName,State
