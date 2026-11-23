#requires -Version 5.1
# Notificador local: HTTP/HTTPS -> estado de camaras -> avisos de Windows.
# El ZIP agrega config.json con acceso limitado, sin guardar la clave del usuario.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:OwnMutex = $false
$script:Mutex = $null
$script:Tray = $null
$script:Timer = $null
$script:Http = $null
$script:Pending = $null
$script:ToastNotifier = $null
$script:ToastAppId = $null
$script:AuthExpired = $false

function Set-MonitorStatus([string]$Text, [bool]$IsError = $false) {
    $script:StatusLabel.Text = $Text
    $script:StatusLabel.ForeColor = if ($IsError) { [System.Drawing.Color]::Firebrick } else { [System.Drawing.Color]::DarkGreen }
}

function Save-Incidents {
    $temporary = $script:StateFile + '.tmp'
    [System.IO.File]::WriteAllText($temporary, ($script:Seen | ConvertTo-Json -Compress), [System.Text.Encoding]::UTF8)
    Move-Item -LiteralPath $temporary -Destination $script:StateFile -Force
}

function Initialize-Toasts {
    try {
        # Usar la identidad del propio proceso Windows PowerShell, cuyo acceso
        # directo ya esta registrado por Windows. No se modifica el registro.
        $entry = Get-StartApps | Where-Object {
            $_.AppID -match 'WindowsPowerShell\\v1\.0\\powershell\.exe$' -or
            ($_.Name -eq 'Windows PowerShell')
        } | Select-Object -First 1
        if ($null -eq $entry) { return }
        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
        $script:ToastAppId = [string]$entry.AppID
        $script:ToastNotifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($script:ToastAppId)
    } catch {
        $script:ToastNotifier = $null
    }
}

function Show-CameraNotice([string]$Title, [string]$Body, [string]$Tag) {
    if ($null -ne $script:ToastNotifier) {
        if ($script:ToastNotifier.Setting.ToString() -ne 'Enabled') {
            Set-MonitorStatus 'Windows bloquea los avisos. Habilitá las notificaciones de Windows PowerShell en Configuración de Windows.' $true
            return $false
        }
        $safeTitle = [System.Security.SecurityElement]::Escape($Title)
        $safeBody = [System.Security.SecurityElement]::Escape($Body)
        $safeUrl = [System.Security.SecurityElement]::Escape($script:DashboardUrl)
        $xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
        $xml.LoadXml("<toast activationType=`"protocol`" launch=`"$safeUrl`" duration=`"long`"><visual><binding template=`"ToastGeneric`"><text>$safeTitle</text><text>$safeBody</text></binding></visual></toast>")
        $notice = [Windows.UI.Notifications.ToastNotification]::new($xml)
        $notice.Tag = $Tag
        $notice.Group = $script:NoticeGroup
        $notice.ExpirationTime = [DateTimeOffset]::Now.AddDays(1)
        $script:ToastNotifier.Show($notice)
    } else {
        # Respaldo del icono de Windows si la API de toasts no esta disponible.
        $script:Tray.ShowBalloonTip(10000, $Title, $Body, [System.Windows.Forms.ToolTipIcon]::Warning)
    }
    return $true
}

function Show-TestNotice {
    try {
        $shown = Show-CameraNotice 'SISTEMA CÁMARA - Prueba de alerta OFFLINE' 'Esta es una prueba. No modifica cámaras ni conteos. Los avisos se reciben en esta PC usando la dirección IP del sistema.' 'prueba'
        if ($shown) {
            Set-MonitorStatus 'Prueba enviada. Revisá las notificaciones de Windows; si no aparece, habilitá Windows PowerShell y revisá No molestar.'
        }
    } catch {
        Set-MonitorStatus 'No se pudo enviar la prueba. Revisá las notificaciones de Windows PowerShell y No molestar.' $true
    }
}

function Update-CameraState($Payload) {
    if ($null -eq $Payload -or $null -eq $Payload.PSObject.Properties['cameras']) {
        throw 'Respuesta de estado inválida.'
    }
    $cameras = @($Payload.cameras)
    $activeIds = @{}
    foreach ($camera in $cameras) {
        if ($null -eq $camera -or $camera.online -isnot [bool] -or [int]$camera.id -le 0) {
            throw 'Datos de cámara inválidos.'
        }
        $activeIds[[string]$camera.id] = $true
    }
    foreach ($key in @($script:Seen.Keys)) {
        if (-not $activeIds.ContainsKey($key)) { $script:Seen.Remove($key) }
    }
    $offlineCount = 0
    $notificationBlocked = $false
    foreach ($camera in $cameras) {
        $id = [string]$camera.id
        if ($camera.online) {
            $script:Seen.Remove($id)
            continue
        }
        $offlineCount++
        $incident = if ($camera.last_seen_at) { [string]$camera.last_seen_at } else { 'never' }
        if ($script:Seen[$id] -eq $incident) { continue }
        $lastSeen = if ($camera.last_seen_at) {
            'Última comunicación: ' + [DateTimeOffset]::Parse($camera.last_seen_at).ToLocalTime().ToString('dd/MM/yyyy HH:mm:ss')
        } else { 'Sin comunicación previa.' }
        $body = [string]$camera.branch_name + "`n" + $lastSeen + "`nVerificá la cámara, el cliente y la conexión."
        if (Show-CameraNotice ('Cámara OFFLINE: ' + $camera.name) $body ('cam' + $id)) {
            $script:Seen[$id] = $incident
            # Registrar solo despues de enviar el aviso. Evita repetir tras reiniciar.
            Save-Incidents
        } else { $notificationBlocked = $true }
    }
    Save-Incidents
    $script:Tray.Text = 'SISTEMA CAMARA - ' + $offlineCount + ' OFFLINE'
    if (-not $notificationBlocked) {
        Set-MonitorStatus ('Conectado · ' + $cameras.Count + ' cámara(s) · ' + $offlineCount + ' OFFLINE · Consulta: ' + (Get-Date -Format 'HH:mm:ss'))
    }
}

function Invoke-CameraPoll {
    # HttpClient realiza la consulta en segundo plano. El timer solo procesa
    # respuestas completas, sin congelar la ventana si se pierde la red.
    if ($null -ne $script:Pending) {
        if (-not $script:Pending.IsCompleted) { return }
        $response = $null
        try {
            $response = $script:Pending.GetAwaiter().GetResult()
            $code = [int]$response.StatusCode
            if ($code -eq 401 -or $code -eq 403) {
                $script:AuthExpired = $true
                Set-MonitorStatus 'Autorización vencida o revocada. Cerrá este notificador y descargalo nuevamente desde el Dashboard.' $true
            } elseif (-not $response.IsSuccessStatusCode) {
                throw 'Servidor no disponible.'
            } else {
                $json = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                Update-CameraState ($json | ConvertFrom-Json)
            }
        } catch {
            Set-MonitorStatus 'No se pudo consultar el servidor o mostrar el aviso. Reintentando; revisá la conexión y los permisos de notificaciones.' $true
        } finally {
            if ($null -ne $response) { $response.Dispose() }
            $script:Pending = $null
            $script:NextPollUtc = [DateTime]::UtcNow.AddSeconds(10)
        }
    }
    if (-not $script:AuthExpired -and [DateTime]::UtcNow -ge $script:NextPollUtc) {
        $script:Pending = $script:Http.GetAsync($script:StatusUrl)
    }
}

try {
    $configPath = Join-Path $PSScriptRoot 'config.json'
    if (-not (Test-Path -LiteralPath $configPath)) { throw 'Extraé todos los archivos del ZIP antes de ejecutar Iniciar_alertas.cmd.' }
    $config = [System.IO.File]::ReadAllText($configPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $serverUri = [Uri]$config.server_url
    if (-not $serverUri.IsAbsoluteUri -or $serverUri.Scheme -notin @('http', 'https') -or $serverUri.UserInfo -or -not $config.token) {
        throw 'Configuración inválida. Volvé a descargar el notificador desde el Dashboard.'
    }
    $serverUrl = $serverUri.AbsoluteUri.TrimEnd('/')
    $script:DashboardUrl = $serverUrl + '/dashboard'
    $script:StatusUrl = $serverUrl + '/api/camera-alerts/status'
    $identity = $serverUrl.ToLowerInvariant() + ':' + [string]$config.user_id
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $profileId = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($identity))).Replace('-', '').Substring(0, 12) }
    finally { $sha.Dispose() }
    $script:NoticeGroup = 'SC' + $profileId
    $script:Mutex = [System.Threading.Mutex]::new($false, ('Local\SistemaCamaraAlertas_' + $profileId))
    try { $script:OwnMutex = $script:Mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $script:OwnMutex = $true }
    if (-not $script:OwnMutex) {
        [System.Windows.Forms.MessageBox]::Show('El notificador ya está en ejecución para este servidor y usuario. Buscá su icono junto al reloj.', 'SISTEMA CÁMARA') | Out-Null
        exit
    }

    $stateDirectory = Join-Path $env:LOCALAPPDATA 'SistemaCamara\Alertas'
    $null = New-Item -ItemType Directory -Path $stateDirectory -Force
    $script:StateFile = Join-Path $stateDirectory ($profileId + '.json')
    $script:Seen = @{}
    if (Test-Path -LiteralPath $script:StateFile) {
        try {
            $saved = [System.IO.File]::ReadAllText($script:StateFile) | ConvertFrom-Json
            foreach ($property in $saved.PSObject.Properties) {
                if ($property.Name -match '^\d+$' -and $property.Value -is [string]) {
                    $script:Seen[$property.Name] = $property.Value
                }
            }
        } catch { $script:Seen = @{} }
    }

    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $script:Http = [System.Net.Http.HttpClient]::new($handler)
    $script:Http.Timeout = [TimeSpan]::FromSeconds(8)
    $script:Http.MaxResponseContentBufferSize = 1048576
    $script:Http.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', [string]$config.token)
    $script:Http.DefaultRequestHeaders.Add('Accept', 'application/json')
    $script:NextPollUtc = [DateTime]::UtcNow

    $form = [System.Windows.Forms.Form]::new()
    $form.Text = 'SISTEMA CÁMARA - Notificaciones por IP'
    $form.ClientSize = [System.Drawing.Size]::new(690, 300)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.Font = [System.Drawing.Font]::new('Segoe UI', 10)
    $form.Icon = [System.Drawing.SystemIcons]::Information

    $heading = [System.Windows.Forms.Label]::new()
    $heading.Text = 'Notificaciones de cámaras'
    $heading.Font = [System.Drawing.Font]::new('Segoe UI', 16, [System.Drawing.FontStyle]::Bold)
    $heading.SetBounds(18, 16, 650, 35)
    $serverLabel = [System.Windows.Forms.Label]::new()
    $serverLabel.Text = 'Servidor: ' + $serverUrl
    $serverLabel.SetBounds(18, 60, 650, 26)
    $script:StatusLabel = [System.Windows.Forms.Label]::new()
    $script:StatusLabel.SetBounds(18, 96, 650, 60)
    Set-MonitorStatus 'Iniciando consulta del estado de cámaras...'
    $description = [System.Windows.Forms.Label]::new()
    $expiry = [DateTimeOffset]::Parse($config.expires_at).ToLocalTime().ToString('dd/MM/yyyy')
    $description.Text = "Avisos a los 45 segundos sin comunicación. Consulta cada 10 segundos.`nPodés cerrar el Dashboard. Dejá abierto o minimizado este notificador.`nAutorización hasta el $expiry. Para renovarla, volvé a descargar el ZIP."
    $description.SetBounds(18, 163, 650, 66)
    $testButton = [System.Windows.Forms.Button]::new()
    $testButton.Text = 'Probar notificación'
    $testButton.SetBounds(18, 247, 195, 35)
    $testButton.Add_Click({ Show-TestNotice })
    $minimizeButton = [System.Windows.Forms.Button]::new()
    $minimizeButton.Text = 'Minimizar al reloj'
    $minimizeButton.SetBounds(228, 247, 195, 35)
    $minimizeButton.Add_Click({ $form.Hide() })
    $closeButton = [System.Windows.Forms.Button]::new()
    $closeButton.Text = 'Salir'
    $closeButton.SetBounds(438, 247, 195, 35)
    $closeButton.Add_Click({ $form.Close() })
    $form.Controls.AddRange(@($heading, $serverLabel, $script:StatusLabel, $description, $testButton, $minimizeButton, $closeButton))

    $script:Tray = [System.Windows.Forms.NotifyIcon]::new()
    $script:Tray.Icon = [System.Drawing.SystemIcons]::Information
    $script:Tray.Text = 'SISTEMA CAMARA - Alertas por IP'
    $menu = [System.Windows.Forms.ContextMenuStrip]::new()
    $openItem = $menu.Items.Add('Abrir notificador')
    $openItem.Add_Click({ $form.Show(); $form.WindowState = 'Normal'; $form.Activate() })
    $testItem = $menu.Items.Add('Probar notificación')
    $testItem.Add_Click({ Show-TestNotice })
    $dashboardItem = $menu.Items.Add('Abrir Dashboard')
    $dashboardItem.Add_Click({ Start-Process $script:DashboardUrl })
    $exitItem = $menu.Items.Add('Salir')
    $exitItem.Add_Click({ $form.Close() })
    $script:Tray.ContextMenuStrip = $menu
    $script:Tray.Visible = $true
    $script:Tray.Add_DoubleClick({ $form.Show(); $form.WindowState = 'Normal'; $form.Activate() })
    $form.Add_Resize({ if ($form.WindowState -eq 'Minimized') { $form.Hide() } })
    Initialize-Toasts

    $script:Timer = [System.Windows.Forms.Timer]::new()
    $script:Timer.Interval = 500
    $script:Timer.Add_Tick({
        try { Invoke-CameraPoll }
        catch { Set-MonitorStatus 'No se pudo consultar el servidor. Se reintentará automáticamente.' $true }
    })
    $script:Timer.Start()
    [System.Windows.Forms.Application]::Run($form)
} catch {
    [System.Windows.Forms.MessageBox]::Show(('No se pudo iniciar el notificador: ' + $_.Exception.Message), 'SISTEMA CÁMARA', 'OK', 'Error') | Out-Null
} finally {
    if ($null -ne $script:Timer) { $script:Timer.Stop(); $script:Timer.Dispose() }
    if ($null -ne $script:Tray) { $script:Tray.Visible = $false; $script:Tray.Dispose() }
    if ($null -ne $script:Http) { $script:Http.Dispose() }
    if ($script:OwnMutex -and $null -ne $script:Mutex) { $script:Mutex.ReleaseMutex() }
    if ($null -ne $script:Mutex) { $script:Mutex.Dispose() }
}
