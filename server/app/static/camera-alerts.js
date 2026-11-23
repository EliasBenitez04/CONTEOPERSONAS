(() => {
    'use strict';
    const panel = document.getElementById('cameraAlerts');
    if (!panel) return;
    const status = document.getElementById('cameraAlertsStatus');
    const enableButton = document.getElementById('enableCameraAlerts');
    const testButton = document.getElementById('testCameraAlert');
    const prefix = `sistema-camara.alerts.v1.${panel.dataset.userId}`;
    const enabledKey = `${prefix}.enabled`;
    const incidentsKey = `${prefix}.incidents`;
    const memory = new Map();
    let storageAvailable = true;
    let polling = false;
    let sessionExpired = false;
    let workerPromise = null;

    function read(key) {
        if (storageAvailable) {
            try {
                const value = localStorage.getItem(key);
                memory.set(key, value);
                return value;
            } catch { storageAvailable = false; }
        }
        return memory.get(key) ?? null;
    }

    function write(key, value) {
        memory.set(key, value);
        if (storageAvailable) {
            try { localStorage.setItem(key, value); } catch { storageAvailable = false; }
        }
    }

    function unavailable() {
        if (!window.isSecureContext) {
            return 'Para recibir avisos usando tu IP por HTTP, usá el botón Descargar notificador Windows. Extraé el ZIP y ejecutá Iniciar_alertas.cmd en esta PC.';
        }
        if (!('Notification' in window)) return 'Este navegador no admite notificaciones. Usá Chrome o Edge en la PC de monitoreo.';
        if (Notification.permission === 'denied') return 'Notificaciones bloqueadas. Permitilas en la configuración de este sitio del navegador y volvé a cargar el Dashboard.';
        if (sessionExpired) return 'La sesión venció o requiere cambiar la contraseña. Iniciá sesión nuevamente para continuar recibiendo alertas.';
        return '';
    }

    function active() {
        return !unavailable() && Notification.permission === 'granted' && read(enabledKey) === '1';
    }

    function render(message = '') {
        const problem = unavailable();
        const enabled = active();
        enableButton.hidden = !window.isSecureContext;
        testButton.hidden = !window.isSecureContext;
        enableButton.disabled = Boolean(problem);
        enableButton.textContent = enabled ? 'Desactivar notificaciones' : 'Activar notificaciones';
        testButton.disabled = !enabled;
        status.textContent = problem || message || (enabled
            ? 'Alertas activas. Comprobando todas las cámaras...'
            : 'Activá las notificaciones y aceptá el permiso del navegador para recibir avisos OFFLINE en tu sistema.');
        status.className = `small ${problem ? 'text-warning' : 'text-secondary'}`;
    }

    function time(value) {
        return new Date(value).toLocaleString('es-PY', {timeZone: 'America/Asuncion'});
    }

    async function registration() {
        if (!workerPromise) {
            // Este worker solo muestra avisos; no intercepta ni almacena páginas.
            workerPromise = navigator.serviceWorker.register('/static/camera-alerts-sw.js').then(reg => {
                if (reg.active) return reg;
                return new Promise((resolve, reject) => {
                    const worker = reg.installing || reg.waiting;
                    if (!worker) { reject(new Error('Sin worker disponible')); return; }
                    const timer = setTimeout(() => reject(new Error('Tiempo de activación agotado')), 8000);
                    const check = () => {
                        if (worker.state === 'activated') { clearTimeout(timer); resolve(reg); }
                        else if (worker.state === 'redundant') { clearTimeout(timer); reject(new Error('No se pudo activar el worker')); }
                    };
                    worker.addEventListener('statechange', check);
                    check();
                });
            }).catch(error => { workerPromise = null; throw error; });
        }
        return workerPromise;
    }

    async function notify(title, body, tag) {
        if (!active()) throw new Error('Notificaciones desactivadas');
        const options = {body, tag, lang: 'es', requireInteraction: true, renotify: true};
        if ('serviceWorker' in navigator) {
            try {
                const reg = await registration();
                if (!active()) throw new Error('Notificaciones desactivadas');
                await reg.showNotification(title, options);
                return;
            } catch (error) { console.warn('No se pudo usar el servicio de notificaciones:', error); }
        }
        // Respaldo para navegadores de escritorio sin service worker disponible.
        if (!active()) throw new Error('Notificaciones desactivadas');
        await new Promise((resolve, reject) => {
            const notice = new Notification(title, options);
            const timer = setTimeout(() => reject(new Error('El navegador no confirmó la notificación')), 8000);
            notice.onshow = () => { clearTimeout(timer); resolve(); };
            notice.onerror = () => { clearTimeout(timer); reject(new Error('El navegador rechazó la notificación')); };
            notice.onclick = () => { window.focus(); notice.close(); };
        });
    }

    function incidents() {
        try {
            const value = JSON.parse(read(incidentsKey) || '{}');
            if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        } catch { /* Recuperar preferencias dañadas sin detener el monitor. */ }
        return {};
    }

    async function checkCameras() {
        if (!active()) return;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        let data;
        try {
            const response = await fetch('/api/dashboard-data/camera-status', {
                cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: controller.signal
            });
            if (response.status === 401 || response.status === 403) {
                sessionExpired = true;
                render();
                return;
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            data = await response.json();
            if (!Array.isArray(data.cameras) || !data.cameras.every(camera =>
                Number.isInteger(camera.id) && typeof camera.online === 'boolean')) {
                throw new Error('Estado de cámaras inválido');
            }
        } finally { clearTimeout(timeout); }
        if (!active()) return;

        // Compartir incidentes entre pestañas y recargas: una alerta por caída.
        const seen = incidents();
        const ids = new Set(data.cameras.map(camera => String(camera.id)));
        for (const id of Object.keys(seen)) if (!ids.has(id)) delete seen[id];
        write(incidentsKey, JSON.stringify(seen));
        for (const camera of data.cameras) {
            if (!active()) return;
            if (camera.online) {
                delete seen[camera.id];
                write(incidentsKey, JSON.stringify(seen));
                continue;
            }
            const incident = camera.last_seen_at || 'never';
            if (seen[camera.id] === incident) continue;
            const lastSeen = camera.last_seen_at
                ? `Última comunicación: ${time(camera.last_seen_at)}.`
                : 'Todavía no se recibió comunicación de esta cámara.';
            await notify(`Cámara OFFLINE: ${camera.name}`,
                `${camera.branch_name}\n${lastSeen}\nVerificá la cámara, el cliente y la conexión.`, `camera-offline-${camera.id}`);
            seen[camera.id] = incident;
            write(incidentsKey, JSON.stringify(seen));
        }
        const offline = data.cameras.filter(camera => !camera.online).length;
        render(`Alertas activas para ${data.cameras.length} cámara(s) · ${offline} OFFLINE · Consulta: ${time(data.checked_at)}.`);
    }

    async function poll() {
        if (polling || !active()) return;
        polling = true;
        try {
            // Evitar avisos duplicados cuando hay varios Dashboards abiertos.
            if (navigator.locks) {
                await navigator.locks.request(prefix, {ifAvailable: true}, lock => lock ? checkCameras() : undefined);
            } else {
                await checkCameras();
            }
        } catch (error) {
            console.warn('Monitor de cámaras:', error);
            render('No se pudo consultar el servidor o mostrar la alerta. Se reintentará automáticamente; verificá la conexión y los permisos de notificaciones.');
        } finally { polling = false; }
    }

    enableButton.addEventListener('click', async () => {
        if (active()) {
            write(enabledKey, '0');
            render('Notificaciones desactivadas en este navegador.');
            return;
        }
        if (unavailable()) { render(); return; }
        enableButton.disabled = true;
        try {
            // El permiso se solicita únicamente al pulsar el botón.
            const permission = Notification.permission === 'granted'
                ? 'granted' : await Notification.requestPermission();
            if (permission !== 'granted') {
                render('No se activaron las alertas. Aceptá el permiso de notificaciones para continuar.');
                return;
            }
            write(enabledKey, '1');
            render();
            await poll();
        } catch (error) {
            render('No se pudo activar el permiso. Revisá las notificaciones de este sitio en el navegador.');
        }
    });

    testButton.addEventListener('click', async () => {
        testButton.disabled = true;
        try {
            await notify('SISTEMA CÁMARA · Prueba de alerta OFFLINE',
                'Las notificaciones del sistema están funcionando. Esta es una prueba y no cambia el estado de ninguna cámara.',
                'camera-alert-test');
            render('Prueba enviada. Revisá las notificaciones de Windows; si no aparece, habilitá las notificaciones de Chrome/Edge y revisá No molestar.');
        } catch (error) {
            render('No se pudo mostrar la prueba. Revisá los permisos del navegador y las notificaciones de Windows.');
        }
    });

    window.addEventListener('storage', event => {
        if (event.key === enabledKey) { render(); void poll(); }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { render(); void poll(); }
    });
    async function cycle() {
        await poll();
        setTimeout(cycle, 10000);
    }
    render();
    if (!unavailable()) void cycle();
})();
