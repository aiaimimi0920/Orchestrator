#requires -Version 7.2
# Stage only the evaluator on a trusted Windows peer. No grants, node pairing,
# system installation, PATH change, task registration or controller credentials.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}\z')][string]$Peer,
    [Parameter(Mandatory)][ValidatePattern('^[A-Z0-9][A-Z0-9-]{0,62}\z')][string]$Computer,
    [Parameter(Mandatory)][string]$ForgeRoot,
    [Parameter(Mandatory)][ValidatePattern('^sha256:[a-f0-9]{64}\z')][string]$Image
)
$ErrorActionPreference='Stop'
if (!$IsWindows -or $Computer -eq $env:COMPUTERNAME -or $ForgeRoot -notmatch '^C:[\\/]' -or $PSScriptRoot -notmatch '^C:\\') {
    throw 'Expected local sources and a distinct Windows peer'
}
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ($node -notmatch '^C:\\') { throw 'Local Node required' }
$signature=Get-AuthenticodeSignature -LiteralPath $node
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN=OpenJS Foundation,*') { throw 'Expected signed Node' }
$digest=(Get-FileHash -LiteralPath $node).Hash
$files=@{}
foreach ($name in 'task.mjs','engine.py','wire.mjs','calibrate.py') { $files[$name]=Join-Path $PSScriptRoot $name }
foreach ($name in '__init__','guest','judge','sandbox','verify') { $files["evaluator/$name.py"]=Join-Path $ForgeRoot "evaluator\$name.py" }
$files['probe']=Join-Path $PSScriptRoot 'tests\check-personal-install.mjs'
foreach ($name in @($files.Keys)) { $files[$name]=[Convert]::ToBase64String([IO.File]::ReadAllBytes($files[$name])) }
$temp='C:\Users\Public\nas_home\AI\GameEditor\linshi\otter-forge-'+[guid]::NewGuid().ToString('N')
$bundle="$temp.json"
[IO.File]::WriteAllText($bundle,($files | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
$bundleHash=(Get-FileHash -LiteralPath $bundle).Hash
$opts=@('-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes','-o','ForwardAgent=no','-o','ConnectTimeout=8')
function Remote([scriptblock]$Code,[switch]$Create) {
    $guards=${function:Guard}.ToString()
    if ($Create) { $guards+=${function:CreateGuard}.ToString() }
    $src="`$ErrorActionPreference='Stop';`$ProgressPreference='SilentlyContinue';if(`$env:COMPUTERNAME -cne '$Computer'){throw 'Wrong peer'};" +
        "`$d='$temp';`$image='$Image';`$digest='$digest';`$hash='$bundleHash';`$base=Join-Path `$env:LOCALAPPDATA 'Orchestrator';`$root=Join-Path `$base 'OtterForge';" +
        $guards + $Code.ToString()
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($src))
    if ($encoded.Length -gt 7900) { throw 'Peer command too long' }
    ssh.exe -T @opts $Peer "powershell.exe -NoProfile -NonInteractive -EncodedCommand $encoded"
    if ($LASTEXITCODE) { throw 'Otter evaluator staging failed' }
}
function Guard {
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    function Physical($path) {
        if ($path -notmatch '^C:\\') { throw 'Local path required' }
        $p=Get-Item -LiteralPath $path -Force
        while ($p) {
            if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
            $p=if ($p.PSIsContainer) { $p.Parent } else { $p.Directory }
        }
    }
}
function CreateGuard {
    function PrivateDir($path) {
        Physical (Split-Path $path)
        if (Test-Path -LiteralPath $path) { throw 'Refusing to replace existing installation' }
        $acl=New-Object Security.AccessControl.DirectorySecurity
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($who in $sid,([Security.Principal.SecurityIdentifier]'S-1-5-18')) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        }
        [void][IO.Directory]::CreateDirectory($path,$acl)
        Physical $path
        $actual=Get-Acl -LiteralPath $path
        if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,'S-1-5-32-544')) { throw 'Unexpected owner' }
        foreach ($rule in $actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $sid.Value,'S-1-5-18') { throw 'Unexpected access' }
        }
    }
}
Remote {
    Physical $env:LOCALAPPDATA
    if (Test-Path -LiteralPath $root) { throw 'Existing OtterForge' }
    # Windows PowerShell treats WSL's UTF-16 proxy notice on stderr as an error.
    $ErrorActionPreference='Continue'
    $actual=& C:\Windows\System32\wsl.exe -d ForgeNode --cd / --exec docker image inspect --format '{{.Id}}' $image 2>$null
    $ErrorActionPreference='Stop'
    if ($LASTEXITCODE -or $actual -cne $image) { throw 'Pinned image missing' }
    PrivateDir $d
} -Create
foreach ($file in @(@($node,'node.exe'),@($bundle,'adapter.json'))) {
    scp.exe -q @opts $file[0] "${Peer}:$($temp.Replace('\','/'))/$($file[1])"
    if ($LASTEXITCODE) { throw 'Peer copy failed' }
}
Remote {
    Physical "$d\node.exe"; Physical "$d\adapter.json"
    if ((Get-FileHash -LiteralPath "$d\node.exe").Hash -cne $digest -or (Get-FileHash -LiteralPath "$d\adapter.json").Hash -cne $hash) { throw 'Transfer mismatch' }
    if (!(Test-Path -LiteralPath $base)) { PrivateDir $base }
    PrivateDir $root
    [void][IO.Directory]::CreateDirectory("$root\candidate")
    [IO.File]::Copy("$d\node.exe","$root\candidate\node.exe",$false)
} -Create
Remote {
    $node="$root\candidate\node.exe"
    Physical $node
    if ((Get-FileHash -LiteralPath $node).Hash -cne $digest -or (Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') { throw 'Untrusted candidate' }
    $bytes=[IO.File]::ReadAllBytes("$d\adapter.json")
    if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','') -cne $hash) { throw 'Adapter mismatch' }
    $data=[Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    $judge="$root\projects\Judge"
    foreach ($dir in "$judge\evaluator","$root\tests") { [void][IO.Directory]::CreateDirectory($dir) }
    function NewFile($path,[byte[]]$body) {
        $f=[IO.File]::Open($path,'CreateNew','Write','None')
        try { $f.Write($body,0,$body.Length) } finally { $f.Dispose() }
    }
    foreach ($item in $data.PSObject.Properties) {
        $path=if ($item.Name -eq 'probe') { "$root\tests\check-personal-install.mjs" } else { Join-Path $judge $item.Name }
        NewFile $path ([Convert]::FromBase64String($item.Value))
    }
    [IO.File]::Copy("$judge\wire.mjs","$root\wire.mjs",$false)
    $secret=New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($secret)
    $cfg=@{key=[BitConverter]::ToString($secret).Replace('-','').ToLowerInvariant();profiles=@{standard=$image};dependencies=@{};
        python='C:\Windows\System32\wsl.exe';wslDistro='ForgeNode';dataOrigin='https://orch.yamiyu.com'}
    $slots=@{binary='C:\Program Files\nodejs\node.exe';slots=1}
    NewFile "$root\evaluator.json" ([Text.Encoding]::UTF8.GetBytes(($cfg | ConvertTo-Json -Depth 4)))
    NewFile "$judge\compute.slots" ([Text.Encoding]::UTF8.GetBytes(($slots | ConvertTo-Json -Compress)))
    NewFile "$judge\compute.path" ([Text.Encoding]::UTF8.GetBytes("$root\evaluator.json"))
}
Remote {
    $node="$root\candidate\node.exe"
    Physical $node
    if ((Get-FileHash -LiteralPath $node).Hash -cne $digest) { throw 'Candidate changed' }
    & $node "$root\tests\check-personal-install.mjs" --otter-candidate
    if ($LASTEXITCODE) { throw 'Offline probe failed' }
    'PASS private candidate only; pinned production runtime and owner authorization still required'
}
