# One isolated LAN proof. Only run on a trusted Windows peer with an active ordinary owner.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}\z')][string]$Peer,
    [Parameter(Mandatory)][ValidatePattern('^[A-Z0-9][A-Z0-9-]{0,62}\z')][string]$Computer,
    [Parameter(Mandatory)][string]$TestExe,
    [Parameter(Mandatory)][string]$LanIp,
    [Parameter(Mandatory)][ValidatePattern('^C:\\[a-zA-Z0-9._\\-]+\\rustc\.exe\z')][string]$PeerRustc,
    [ValidateRange(1024,65535)][int]$Port=8766,
    [switch]$Forge
)
$ErrorActionPreference='Stop'
$base='C:\Users\Public\nas_home\AI\GameEditor\linshi'
if($LanIp -notmatch '^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)' -or
   $LanIp -cne ([ipaddress]$LanIp).ToString() -or
   $LanIp -notin @(Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred).IPAddress){throw 'expected a local private IPv4 address'}
$installation=[guid]::NewGuid().ToString('N')
$run=[guid]::NewGuid().ToString('N')
$dir="$base\orch-pair-$installation"
$task="OrchNative-$run"
$opts=@('-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes','-o','ForwardAgent=no','-o','ConnectTimeout=8')
function Remote([scriptblock]$Code) {
    $src="`$ErrorActionPreference='Stop';`$ProgressPreference='SilentlyContinue';`$d='$dir';`$id='$run';`$name='$task';`$test='$exeSha';`$peerHash='$peerSha';if(`$env:COMPUTERNAME -cne '$Computer'){throw 'wrong peer'};"+$Code.ToString()
    $src="[Console]::OutputEncoding=[Text.UTF8Encoding]::new(`$false);`$rust='$PeerRustc';`$forgeMode=`$$([bool]$Forge);`$nodeHash='$nodeHash';"+$src
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($src))
    $reply=ssh.exe -T @opts $Peer "powershell.exe -NoProfile -NonInteractive -EncodedCommand $encoded"
    if($LASTEXITCODE){$reply | Where-Object {$_ -match '^fixture failure: [a-z0-9_]+\.rs:\d+:\d+\z'} | Write-Warning;throw 'peer setup or verification failed'}
    $reply
}
$TestExe=(Resolve-Path -LiteralPath $TestExe).Path
if($TestExe -notmatch '^C:\\[^:]+\\debug\\deps\\otter_native-[0-9a-f]+\.exe\z' -or $Computer -eq $env:COMPUTERNAME){throw 'expected distinct peer and native libtest'}
$case='desktop::application::loom_connection::compute::joint::joint_desktop_loom'
$inventory=& $TestExe --list --ignored --exact $case
if($LASTEXITCODE -or $inventory -cnotcontains "${case}: test"){throw 'missing native-ui test'}
$script=Join-Path $PSScriptRoot 'loom-smoke-otter-peer.py'
$exeSha=(Get-FileHash -LiteralPath $TestExe).Hash.ToLowerInvariant()
$peerSha=(Get-FileHash -LiteralPath $script).Hash
$nodeHash=''
if($Forge){$nodePath=(Get-Command node.exe).Source;$nodeHash=(Get-FileHash -LiteralPath $nodePath).Hash}
Write-Host "PC2 isolated fixture: $installation run $run"
Remote {
    $parent=Get-Item -LiteralPath (Split-Path $d)
    while($parent){if($parent.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'unexpected link'};$parent=$parent.Parent}
    if(Test-Path -LiteralPath $d){throw 'not a fresh fixture'}
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl=New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    foreach($who in $sid,([Security.Principal.SecurityIdentifier]'S-1-5-18')){
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    [void][IO.Directory]::CreateDirectory($d,$acl)
}
foreach($file in @(@($script,'peer.py'),@($TestExe,'paired.exe'))){
    scp.exe -q @opts $file[0] "${Peer}:$($dir.Replace('\','/'))/$($file[1])"
    if($LASTEXITCODE){throw 'peer copy failed'}
}
if($Forge){
    scp.exe -q @opts $nodePath "${Peer}:$($dir.Replace('\','/'))/node.exe"
    if($LASTEXITCODE){throw 'peer runtime copy failed'}
}
$started=$false
$oldTemp,$oldTmp=$env:TEMP,$env:TMP
try {
    $env:TEMP=$env:TMP=$base
    Remote {
        if((Get-FileHash -LiteralPath "$d\peer.py").Hash -cne $peerHash -or (Get-FileHash -LiteralPath "$d\paired.exe").Hash -ine $test){throw 'image mismatch'}
        $py=Join-Path (Split-Path (Get-Command python.exe).Source) 'pythonw.exe'
        if(!(Test-Path -LiteralPath $rust) -or $py -notmatch '^C:\\[a-z0-9._\\-]+\\pythonw.exe$' -or !(Test-Path -LiteralPath $py)){throw 'missing local tools'}
        $action=New-ScheduledTaskAction -Execute $py -WorkingDirectory $d -Argument "-I -B -u $d\peer.py native-ui $id $test $rust"
        if($forgeMode){
            if((Get-FileHash -LiteralPath "$d\node.exe").Hash -cne $nodeHash){throw 'runtime mismatch'}
            $action=New-ScheduledTaskAction -Execute $py -WorkingDirectory $d -Argument "-I -B -u $d\peer.py receive $id $test $rust paired"
        }
        $owner=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 14) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $name -Action $action -Principal $owner -Settings $settings | Out-Null
        try {
            Start-ScheduledTask -TaskName $name
            $end=[datetime]::UtcNow.AddSeconds(35)
            while(!(Test-Path -LiteralPath "$d\run-$id\ready.json")){
                if([datetime]::UtcNow -gt $end){throw 'ordinary session did not start'}
                Start-Sleep -Milliseconds 500
            }
        } finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
    }
    $started=$true
    $scenario=if($Forge){'--forge-physical'}else{'--otter-native-ui'}
    node "$PSScriptRoot/loom-three-repo-smoke.mjs" --otter-test-exe $TestExe --otter-proof --otter-ssh $Peer $Computer $installation $run --otter-lan $LanIp $Port $scenario
    if($LASTEXITCODE){throw 'native UI proof incomplete; check receipts before another run'}
} finally {
    $env:TEMP,$env:TMP=$oldTemp,$oldTmp
    if($started){
        Remote {
            $r="$d\run-$id"
            if(!(Test-Path -LiteralPath "$r\stop")){[IO.File]::Open("$r\stop",'OpenOrCreate').Dispose()}
            $end=[datetime]::UtcNow.AddSeconds(40)
            while([datetime]::UtcNow -lt $end -and (!(Test-Path -LiteralPath "$r\result.json") -or (Get-Process paired -ea SilentlyContinue|Where-Object Path -eq "$d\paired.exe"))){Start-Sleep -Milliseconds 500}
            if(Test-Path -LiteralPath "$r\failure.txt"){ $loc=[IO.File]::ReadAllText("$r\failure.txt"); if($loc -match '^[a-z0-9_]+\.rs:\d+:\d+$'){"fixture failure: $loc"} }
            $result=[IO.File]::ReadAllText("$r\result.json") | ConvertFrom-Json
            if((Get-ScheduledTask -TaskName $name -ea SilentlyContinue) -or (Get-Process paired -ea SilentlyContinue|Where-Object Path -eq "$d\paired.exe")){throw 'peer still running'}
            if($result.ok -ne $true -or [IO.File]::ReadAllText("$r\profile\loom-compute.json") -cne 'null'){throw 'missing clean peer receipt'}
            'PASS PC2 isolated receiver stopped, local consent revoked, one-shot unregistered'
        }
    }
}
