#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$NodeExe,
    [Parameter(Mandatory)][string]$ForgeRoot,
    [Parameter(Mandatory)][ValidatePattern('^sha256:[a-f0-9]{64}$')][string]$Image,
    [ValidateRange(1,16)][int]$Slots=2,
    [string]$Project,
    [string]$Workspace,
    [switch]$StageOtterController
)
$ErrorActionPreference='Stop'
if (!$IsWindows -or $env:LOCALAPPDATA -notmatch '^C:[\\/]') { throw 'Local Windows profile required' }
if ($Project -or $Workspace) {
    if ($Project -cnotmatch '\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z' -or $Workspace -cnotmatch '\A[a-f0-9]{64}\z') {
        throw 'Supply both the confirmed Forge project and Orch workspace'
    }
}
$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
function CheckPath([string]$Path,[switch]$Private) {
    if ($Path -notmatch '^C:[\\/]') { throw 'Expected local C: path' }
    $item=Get-Item -LiteralPath $Path -Force
    if ($Private) {
        $acl=Get-Acl -LiteralPath $item.FullName
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { throw 'Unexpected owner' }
        foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'Expected a private directory or file' }
        }
    }
    while ($item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Expected a physical local path' }
        $item=if ($item.PSIsContainer) { $item.Parent } else { $item.Directory }
    }
}
function Secret([int]$Size) {
    [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes($Size)).ToLowerInvariant()
}
function WriteNew([string]$Path,[string]$Text) {
    $stream=[IO.File]::Open($Path,'CreateNew','Write','None')
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($Text)) } finally { $stream.Dispose() }
    CheckPath $Path -Private
}
$base=Join-Path $env:LOCALAPPDATA 'Orchestrator'
CheckPath $base -Private
$root=Join-Path $base 'PersonalForge'
$judge=Join-Path $root 'projects\Judge'
$controller=if ($StageOtterController) { 'controller-otter' } else { 'controller' }
$runtime=Join-Path $root $controller
if ($StageOtterController) {
    if ($Project -or $Workspace) { throw 'Staging cannot issue a new operator' }
    CheckPath $root -Private
    foreach ($name in 'operator.json','grant','node-state.json','controller') { CheckPath (Join-Path $root $name) -Private }
}
$config=Join-Path $root 'evaluator.json'
$operator=Join-Path $root 'operator.json'
$binary=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ($binary -notmatch '^C:\\(?:Program Files\\nodejs|Users\\[\w-]+\\scoop\\apps\\nodejs\d*\\current)\\node\.exe$') { throw 'Unsupported evaluator Node path' }
$python=(Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
$docker=(Get-Command docker.exe -CommandType Application | Select-Object -First 1).Source
foreach ($exe in @($binary,$python,$docker)) {
    if ($exe -notmatch '^C:[\\/]') { throw 'Local toolchain required' }
    $physical=& $binary -p "require('node:fs').realpathSync(process.argv[1])" $exe
    if ($LASTEXITCODE -ne 0) { throw 'Toolchain resolution failed' }
    CheckPath $physical
}
& $binary -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(major<22||(major===22&&minor<19))process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Node 22.19 or newer required' }
& $python -I -B -c 'import sys;sys.exit(sys.version_info[:2] != (3,12))'
if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 required' }
$endpoint=& $docker context inspect --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -notmatch '^npipe:////\./pipe/[\w.-]+$' -or ($env:DOCKER_HOST -and $env:DOCKER_HOST -ne $endpoint)) { throw 'Expected local Docker' }
$actual=& $docker --host $endpoint image inspect --format '{{.Os}} {{.Id}}' $Image
if ($LASTEXITCODE -ne 0 -or $actual -cne "linux $Image") { throw 'Pinned Linux image missing' }
$files=@{'orch-node.exe'=$NodeExe}
foreach ($name in 'task.mjs','engine.py','wire.mjs','calibrate.py') { $files["projects\Judge\$name"]=Join-Path $PSScriptRoot $name }
foreach ($name in '__init__','guest','judge','sandbox','verify') { $files["projects\Judge\evaluator\$name.py"]=Join-Path $ForgeRoot "evaluator\$name.py" }
foreach ($name in 'package.json','controller.js','hub.js','history.mjs','plan.js','placement.js','gce.js','budget.js','managed.mjs','personal.mjs','personal-policy.mjs','wire.mjs','preflight.mjs','Install-Controller.ps1') {
    $files["$controller\$name"]=Join-Path $PSScriptRoot $name
}
foreach ($src in $files.Values) { CheckPath $src }
$fresh=!(Test-Path -LiteralPath $root)
if ($fresh) { $null=New-Item -ItemType Directory -Path $root }
CheckPath $root -Private
foreach ($dir in 'projects','projects\Judge','projects\Judge\evaluator',$controller,'scratch') {
    $path=Join-Path $root $dir
    if ($fresh -or ($StageOtterController -and $dir -eq $controller -and !(Test-Path -LiteralPath $path))) {
        $null=New-Item -ItemType Directory -Path $path
    }
    CheckPath $path -Private
}
foreach ($name in $files.Keys) {
    $dest=Join-Path $root $name
    if (!(Test-Path -LiteralPath $dest) -and (!$StageOtterController -or $name.StartsWith("$controller\"))) {
        [IO.File]::Copy($files[$name],$dest,$false)
    }
    CheckPath $dest -Private
    if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $files[$name]).Hash) { throw "Installed file differs: $name" }
}
& $binary --input-type=module -e 'import {pathToFileURL} from "node:url";await import(pathToFileURL(process.argv[1]))' (Join-Path $runtime 'preflight.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Private controller dependencies incomplete' }
$marker=Join-Path $judge 'compute.path'
$capacity=Join-Path $judge 'compute.slots'
if ($fresh) {
    $settings=@{key=Secret 32;python=$python;docker=$docker;profiles=@{standard=$Image};dependencies=@{};dataOrigin='https://orch.yamiyu.com';sandboxPool=$Slots}
    WriteNew $config ($settings | ConvertTo-Json -Depth 5)
    WriteNew $marker $config
    WriteNew $capacity (@{binary=$binary;slots=$Slots} | ConvertTo-Json -Compress)
}
foreach ($file in $config,$marker,$capacity) { CheckPath $file -Private }
try {
    $settings=[IO.File]::ReadAllText($config) | ConvertFrom-Json
    $policy=[IO.File]::ReadAllText($capacity) | ConvertFrom-Json
} catch { throw 'Invalid installed private settings' }
if ([IO.File]::ReadAllText($marker) -cne $config -or $settings.key -cnotmatch '\A[a-f0-9]{64}\z' -or
    $settings.profiles.standard -cne $Image -or $settings.python -cne $python -or $settings.docker -cne $docker -or
    $settings.dataOrigin -cne 'https://orch.yamiyu.com' -or $policy.binary -cne $binary -or $policy.slots -ne $Slots) { throw 'Installed evaluator mismatch' }
if ($StageOtterController) { 'PASS side-by-side controller verified; live task, pairing and grant unchanged'; return }
if (!$Project) { 'PASS private evaluator staged and verified; no authorization requested'; return }
foreach ($file in 'operator.json','grant','node-state.json') {
    if (Test-Path -LiteralPath (Join-Path $root $file)) { throw 'Existing operator or pairing; refusing to replace' }
}
$unit=@{node='personal-'+(Secret 8);workspace='Judge';name='Personal Forge';location='local';memoryMB=512;paused=$false;slots=$Slots;
    nodeBinary=$binary;profiles=$settings.profiles;dependencies=$settings.dependencies;languages=@('python','cpp','rust');key=$settings.key;approveEvaluator=$true}
$data=@{personal=$true;hub='https://orch.yamiyu.com/auth/application';forge='https://forge.aiaimimi.com';project=$Project;
    binding=Secret 32;hubTokenFile=(Join-Path $root 'grant');application=@{workspace=$Workspace;limit=$Slots};policies=@($unit)}
WriteNew $operator ($data | ConvertTo-Json -Depth 8)
'PASS private operator created; binding, pairing and authorization still required'
