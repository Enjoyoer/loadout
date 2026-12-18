# Exercise the inventory only, without starting the updater or querying the host.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$source = "$PSScriptRoot/../skills/orchestration/personal-skills/scripts/auto-update/update.ps1"
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -in 'Node-ImageVersion', 'Check-NodeRuntime' }, $false)) {
  . ([scriptblock]::Create($fn.Extent.Text))
}
$NodeExe = 'C:\Managed\node.exe'
$St = 'fixture'
function Get-CimInstance($ClassName, $Filter, $Property, $OperationTimeoutSec, $Namespace) {
  switch ($ClassName) {
    Win32_LogicalDisk { [pscustomobject]@{ DeviceID = 'C:' } }
    Win32_Process { [pscustomobject]@{ ProcessId = 42; ExecutablePath = 'C:\Program Files\WindowsApps\Vendor\node.exe' } }
  }
}
function Get-Item($LiteralPath, $ErrorAction) {
  if ($LiteralPath -eq $NodeExe) {
    return @{ CreationTimeUtc = 1; LastWriteTimeUtc = 1; VersionInfo = @{ ProductVersion = '26.2.0'; FileVersion = '' } }
  }
  if (!$alternate) { throw 'access denied' }
  @{ VersionInfo = @{ ProductVersion = ''; FileVersion = $alternate } }
}
function Test-Path { $false }
function Set-Content($path, $value) { $result.state = $value }
function Log($message) { $result.log += $message }
function Say($message) { $result.alert += $message }
foreach ($alternate in '24.24.0', '26.1.0', $null) {
  $result = @{ log = ''; alert = ''; state = @() }
  Check-NodeRuntime
  if ($alternate -eq '24.24.0') {
    if ($result.log -notlike '*PID 42 alternate Node 24.24.0 *' -or $result.alert -or $result.state.Count) { throw 'vendor major must only log' }
  } else {
    $expected = if ($alternate) { 'PID 42 alternate Node 26.1.0 older than managed 26.2.0' } else { 'PID 42 alternate Node path, version unknown' }
    if ($result.alert -notlike "*$expected*" -or $result.state -notcontains $expected) { throw "missing alert or state: $expected" }
  }
}
