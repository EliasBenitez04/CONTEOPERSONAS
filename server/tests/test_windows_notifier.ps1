# Prueba con el parser real de Windows PowerShell 5.1, sin mostrar toasts.
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '..\app\notifier\notificador.ps1'
$parseTokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    (Resolve-Path $source).Path, [ref]$parseTokens, [ref]$parseErrors
)
if ($parseErrors.Count -gt 0) {
    throw ($parseErrors | Out-String)
}

# Ejecutar la funcion real de deduplicacion con la UI y la salida reemplazadas.
$functionAst = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Update-CameraState'
}, $true)
if ($null -eq $functionAst) { throw 'No se encontro Update-CameraState.' }
. ([scriptblock]::Create($functionAst.Extent.Text))
$script:Seen = @{}
$script:Notices = [System.Collections.Generic.List[string]]::new()
$script:Tray = [pscustomobject]@{Text = ''}
$script:Blocked = $false
function Set-MonitorStatus([string]$Text, [bool]$IsError) { }
function Save-Incidents { }
function Show-CameraNotice([string]$Title, [string]$Body, [string]$Tag) {
    if ($script:Blocked) { return $false }
    $script:Notices.Add($Title)
    return $true
}

$camera = [pscustomobject]@{
    id = 1; name = 'CAM_SLG_02'; branch_name = 'SAN LORENZO'
    online = $false; last_seen_at = '2026-11-23T15:21:37-03:00'
}
$payload = [pscustomobject]@{cameras = @($camera)}
Update-CameraState $payload
Update-CameraState $payload
if ($script:Notices.Count -ne 1) { throw 'Aviso OFFLINE duplicado.' }
$camera.online = $true
Update-CameraState $payload
if ($script:Seen.Count -ne 0) { throw 'La reconexion no limpio el incidente.' }
$camera.online = $false
Update-CameraState $payload
if ($script:Notices.Count -ne 2) { throw 'No se aviso la segunda caida.' }
$camera.last_seen_at = '2026-11-23T16:21:37-03:00'
$script:Blocked = $true
Update-CameraState $payload
if ($script:Seen['1'] -eq $camera.last_seen_at) { throw 'Se registro una notificacion no enviada.' }
$script:Blocked = $false
Update-CameraState $payload
if ($script:Notices.Count -ne 3) { throw 'No se reintento el aviso.' }
Update-CameraState ([pscustomobject]@{cameras = @()})
if ($script:Seen.Count -ne 0) { throw 'No se quito una camara desactivada.' }
$noticeCount = $script:Notices.Count
try {
    Update-CameraState ([pscustomobject]@{cameras = @([pscustomobject]@{id = 1; online = 'false'})})
    throw 'Se aceptaron datos invalidos.'
} catch {
    if ($_.Exception.Message -eq 'Se aceptaron datos invalidos.') { throw }
}
if ($script:Notices.Count -ne $noticeCount) { throw 'Datos invalidos generaron avisos.' }
Write-Output 'OK: sintaxis PowerShell, caidas, deduplicacion, reconexion, reintento y datos invalidos.'
