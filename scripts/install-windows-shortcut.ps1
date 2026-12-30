# Run from the project root. Add --startup for service-only launch at sign-in.
param([Alias('-startup')][switch]$Startup)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'launch-silent.vbs'
$icon = Join-Path $root 'public\favicon.ico'
$hostExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
foreach ($file in @($launcher, $icon, $hostExe, (Join-Path $PSScriptRoot 'start-windows.bat'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $file" }
}

$shell = New-Object -ComObject WScript.Shell
function Install-RelayLink([string]$folder, [string]$options = '') {
    $directory = [Environment]::GetFolderPath($folder, 'Create')
    if (-not $directory) { throw "Cannot locate $folder" }
    $path = Join-Path $directory 'Triad Relay.lnk'
    $link = $shell.CreateShortcut($path)
    $link.TargetPath = $hostExe
    $link.Arguments = '"' + $launcher + '"' + $options
    $link.WorkingDirectory = $root
    $link.IconLocation = "$icon,0"
    $link.Description = 'Triad Relay'
    $link.Save()
    Write-Output "Installed $path"
}

Install-RelayLink 'DesktopDirectory'
Install-RelayLink 'Programs'
if ($Startup) { Install-RelayLink 'Startup' ' --startup' }
