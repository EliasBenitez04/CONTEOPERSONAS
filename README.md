# CONTEOPERSONAS V4.4.0

Sistema distribuido para conteo de personas por cámaras RTSP, diseñado para múltiples sucursales con operación offline y servidor central.

Guia de actualizacion y limites: [Cliente 4.4.0](deploy/CLIENTE_V4_4.md).

## Arquitectura

```text
CAMARA RTSP -> CLIENTE PYTHON/YOLO -> SQLite local
                                  -> HTTPS/API CENTRAL
                                  -> PostgreSQL
                                  -> Dashboard / Reportes
```

El cliente actual es V4.4.0. La administración central conserva el protocolo V3: cada instalación usa un `CLIENT_ID` y `CLIENT_TOKEN` propio. El servidor asocia ese cliente a una sucursal/cámara y controla remotamente línea, sentido IN/OUT, margen y confianza YOLO.

## Funcionalidades

- YOLO + tracker local e IDs inmediatos.
- Conteo IN / OUT.
- SQLite offline con reintento automático.
- PostgreSQL central.
- FastAPI.
- Dashboard ejecutivo en tiempo real.
- Cámaras ONLINE/OFFLINE.
- Notificaciones del sistema por cámara OFFLINE, con activación y botón de prueba en el Dashboard.
- Telemetría de clientes, versión, pendientes y errores.
- CRUD sucursales/cámaras.
- Registro seguro de clientes por token individual.
- Configuración remota.
- Reportes por rango/sucursal/cámara, tendencias diaria/semanal/mensual y CSV.
- Promedios, día/hora pico y ranking de sucursales.
- Login, usuarios y roles ADMIN/SUPERVISOR/VIEWER.
- Auditoría.
- Backups PostgreSQL, restauración y retención.
- Autoinicio/watchdog en Windows.
- Logs persistentes.
- Plantilla HTTPS con Caddy.
- Empaquetado PyInstaller e instalador `SetupContePersonas.exe`.

## Servidor

```powershell
cd server
.\start_server.bat
```

Accesos locales:

- Login: `http://127.0.0.1:8000/login`
- Dashboard: `http://127.0.0.1:8000/dashboard`
- Sucursales: `http://127.0.0.1:8000/admin/branches`
- Cámaras: `http://127.0.0.1:8000/admin/cameras`
- Clientes: `http://127.0.0.1:8000/admin/clients`
- Reportes: `http://127.0.0.1:8000/reports`
- Usuarios: `http://127.0.0.1:8000/users`
- Auditoría: `http://127.0.0.1:8000/admin/audit`

PostgreSQL se prepara automáticamente mediante `app.setup_database`.

### Probar las notificaciones de cámaras

1. Actualizar el repositorio con `git pull origin master` y reiniciar el servidor.
2. Abrir el Dashboard con la IP habitual, por ejemplo `http://192.168.100.16:8000/dashboard`.
3. En **Notificaciones de cámaras**, pulsar **Descargar notificador Windows (IP / HTTP)**.
4. Extraer **todos** los archivos del ZIP en una carpeta propia y ejecutar `Iniciar_alertas.cmd` en la PC donde se quieren recibir las alertas. Requiere Windows 10/11 con Windows PowerShell 5.1, incluido en Windows. No requiere Python ni HTTPS.
5. En la ventana del notificador, pulsar **Probar notificación**. La prueba no modifica cámaras ni conteos. Si Windows no muestra el aviso, revisar las notificaciones de **Windows PowerShell** y el modo No molestar / Asistente de concentración.
6. Para comprobar una caída real, detener temporalmente un cliente de prueba. Al superar 45 segundos sin comunicación se marca OFFLINE y se envía la alerta en la siguiente consulta. Volver a iniciar el cliente al terminar.

El notificador puede ejecutarse en la PC del servidor o en otra PC con acceso a su IP. Usar **Minimizar al reloj** para dejarlo en segundo plano. **El Dashboard puede cerrarse**; el notificador y la PC deben seguir encendidos. Cerrar su ventana o elegir **Salir** junto al reloj detiene los avisos. No configura servicios ni autoinicio; se vuelve a ejecutar con `Iniciar_alertas.cmd`.

El aviso muestra cámara, sucursal y última comunicación. Se revisan todas las cámaras y sucursales activas, independientemente del filtro del Dashboard, cada 10 segundos. También se avisa si una cámara ya está OFFLINE al iniciar. Se guarda una alerta por caída en `%LOCALAPPDATA%\SistemaCamara\Alertas` para evitar repeticiones al reiniciar; al reconectarse queda lista para avisar ante una nueva caída. Solo se permite una instancia por servidor y usuario en la sesión de Windows. Una falla de conexión con el servidor no se interpreta como una caída de todas las cámaras.

El ZIP incluye una autorización de **solo lectura del estado de cámaras**, válida por 30 días y vinculada al usuario conectado. La ventana indica su vencimiento. Para renovarla, cerrar el notificador, descargar nuevamente el ZIP y extraerlo en su carpeta. Cambiar la contraseña o desactivar al usuario revoca el acceso. No compartir `config.json`. No se guarda la contraseña del usuario ni se permite usar esta autorización para acceder a otras APIs.

Los avisos se envían con la identidad de Windows PowerShell. En equipos sin la API de notificaciones se usa el aviso del icono junto al reloj como respaldo. No es necesario recompilar ni actualizar los ejecutables de los clientes para esta función.

**Alternativa desde el navegador:** por HTTPS o, en la PC del servidor, `http://127.0.0.1:8000/dashboard`, usar **Activar notificaciones**, aceptar el permiso y pulsar **Probar notificación**. Esta alternativa requiere mantener abierto el Dashboard; el ahorro de energía del navegador puede demorar las consultas en segundo plano. Por HTTP con una IP de red se utiliza el notificador Windows descargable.

## Cliente desde código fuente

Primera preparación:

```powershell
cd client
.\setup_client.bat
```

Configurar `client/.env` usando `.env.example`.

Ejecutar:

```powershell
.\run_client.bat
```

El cliente escribe en `client/logs/client.log` y conserva SQLite en `client/data/local.db`.

## Convertir un cliente a V3 administrado

1. Crear/confirmar sucursal y cámara.
2. Entrar a `/admin/clients`.
3. Registrar cliente para esa cámara.
4. Copiar el `CLIENT_ID` y `CLIENT_TOKEN` mostrados una sola vez.
5. Colocarlos en `client/.env` junto a la URL central.
6. Reiniciar el cliente.
7. Confirmar ONLINE, versión y pendientes en Dashboard/Clientes.

## Multi-sucursal

En PCs remotas usar una URL real del servidor, nunca `127.0.0.1`:

```env
API_URL=https://conteo.midominio.com/api
CLIENT_ID=...
CLIENT_TOKEN=...
```

El servidor ignora `BRANCH_ID`/`CAMERA_NAME` declarados por un cliente V3 y utiliza la asociación registrada centralmente.

## Automatización Windows

Cliente:

```powershell
client\install_autostart.bat
```

Servidor y backup diario (ejecutar como Administrador):

```powershell
server\scripts\install_server_autostart.bat
server\scripts\install_backup_task.bat
```

Los procesos automatizados incluyen watchdog para reiniciarse después de un fallo.

## Backups

Manual:

```powershell
server\scripts\backup_postgres.bat
```

Restaurar:

```powershell
server\scripts\restore_postgres.bat "C:\ruta\contepersonas_fecha.backup"
```

## Producción / HTTPS

Ver `deploy/PRODUCCION.md` y `deploy/Caddyfile.example`.

En producción:
- usar HTTPS;
- `SESSION_COOKIE_SECURE=1`;
- cambiar `SESSION_SECRET`;
- `ENABLE_DOCS=0`;
- restringir `TRUSTED_HOSTS`;
- no exponer PostgreSQL a Internet;
- usar un token distinto por cliente;
- el heartbeat V2 queda deshabilitado y los conteos V3 requieren identidad individual.

## Ejecutable e instalador

Generar solamente el cliente compilado:

```powershell
client\build_client.bat
```

Genera `client/dist/ContePersonas`.

Para generar el instalador completo es necesario tener Inno Setup 6 instalado:

```powershell
client\build_installer.bat
```

Salida:

```text
client\dist\installer\SetupContePersonas.exe
```

El instalador crea `.env` solo si todavía no existe, conserva configuración/SQLite en actualizaciones y puede habilitar autoinicio con watchdog.

