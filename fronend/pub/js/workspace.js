/* UNSA Conecta: paneles, preferencias y seguimiento local. No depende de APIs externas nuevas. */
(() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const el = (tag, text, cls) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (cls) node.className = cls; return node; };
    async function request(path, method = 'GET', body) { const res = await fetch('/api' + path, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' }); const data = await res.json().catch(() => ({})); if (!res.ok) throw Error(data.error || `Error ${res.status}`); return data; }
    const format = n => new Intl.NumberFormat('es-PE').format(n);
    let user = null, objects = [], requests = [], isTutor = false, queue = [], tutorFilter = 'all', tutorLimit = 200;
    function key(type) { return `uc.viewed.v1.${user?.id || 'none'}.${type}`; }
    function viewed(type) { try { return new Set(JSON.parse(localStorage.getItem(key(type)) || '[]')); } catch { return new Set(); } }
    function mark(type, id) { if (!user) return; const seen = viewed(type); seen.add(id); try { localStorage.setItem(key(type), JSON.stringify([...seen])); } catch { } renderNav(); }
    window.ucMarkViewed = (type, id) => mark(type, id);
    function badge(id, text) { const target = $(id); if (!target) return; const href = target.getAttribute('href'); const targets = [target, ...Array.from(document.querySelectorAll('#mobileMenu a')).filter(a => a.getAttribute('href') === href)]; for (const t of targets) { let a = t.querySelector('.uc-view-count'); if (!a) { a = el('span', null, 'uc-view-count'); t.append(a); } a.textContent = text; a.title = 'Visualizados y sin visualizar; seguimiento de este navegador'; } }
    function renderNav() {
        const approved = objects.filter(x => x.moderationStatus === 'aprobado' && x.resolutionStatus === 'ACTIVO'); const read = approved.filter(x => viewed('objects').has(x.id)).length;
        badge('nav-lost-found', `${read} vistos · ${approved.length - read} nuevos`);
        const all = requests.filter(x => !x.mine && x.estado === 'aprobado' && !x.atendida); const seen = all.filter(x => viewed('tutors').has(x.id)).length;
        if (isTutor) badge('nav-tutoring', `${seen} vistos · ${all.length - seen} nuevos`);
        const summary = $('ucTutorSummary'); if (summary) summary.textContent = isTutor ? `${all.length} pendientes · ${seen} visualizadas · ${all.length - seen} sin visualizar (este navegador). Visualizar no equivale a atender. ${requests.length >= tutorLimit ? "Vista limitada a las primeras 200 solicitudes." : ""}` : 'Consulta tus propias solicitudes. Solo los tutores aprobados pueden ver las de otros estudiantes.';
        const q = $('ucModerationLink'); if (q) { const done = queue.filter(x => viewed('moderation').has(x.id)).length; q.textContent = `Moderación · ${queue.length - done} sin ver / ${queue.length} pendientes`; }
    }
    async function refreshObjects() { try { objects = await request('/lost-found'); renderNav(); } catch (e) { console.warn('No se pudo actualizar el contador de objetos', e.message); } }
    function metric(label, n) { const x = el('div', null, 'uc-live-metric'); x.append(el('small', label), el('strong', typeof n === 'number' ? format(n) : n)); return x; }
    const legend = items => { const ul = el('ul', null, 'uc-live-legend'); for (const [n, text] of items) ul.append(el('li', text, 'uc-c' + n)); return ul; };
    async function stats() {
        const panel = $('ucStatsPanel'); if (!panel) return; try {
            const s = await request('/estadisticas'); const total = s.perdidos + s.encontrados; const keys = ['usuarios', 'perdidos', 'encontrados', 'archivados', 'resueltos', 'activos', 'actividades', 'tutores', 'asesorias']; if (!keys.every(k => Number.isInteger(s[k]) && s[k] >= 0) || !s.desglose || !Array.isArray(s.meses)) throw Error('Respuesta inválida');
            document.querySelectorAll('[data-uc-stat]').forEach(n => { n.textContent = format(n.dataset.ucStat === 'total' ? total : s[n.dataset.ucStat]); });
            const grid = el('div', null, 'uc-live-grid'); for (const [label, value] of [['Usuarios registrados', s.usuarios], ['Reportes de objetos', total], ['Perdidos', s.perdidos], ['Encontrados', s.encontrados], ['Archivados', s.archivados], ['Resueltos', s.resueltos], ['Actividades publicadas', s.actividades], ['Tutores aprobados', s.tutores], ['Solicitudes aprobadas', s.asesorias]]) grid.append(metric(label, value));
            const charts = el('div', null, 'uc-live-charts');
            // Torta: estados disjuntos (suman el total de reportes aprobados)
            const parts = [[1, 'Perdidos activos', s.desglose.perdidosActivos], [2, 'Encontrados activos', s.desglose.encontradosActivos], [3, 'Resueltos', s.resueltos], [4, 'Archivados', s.archivados]]; const sum = parts.reduce((t, x) => t + x[2], 0); let acc = 0;
            const stops = parts.map(([n, , v]) => { const from = acc; acc += sum ? v / sum * 100 : 0; return `var(--uc-c${n}) ${from}% ${acc}%`; });
            const pieCard = el('section', null, 'uc-live-chart'); pieCard.append(el('h3', 'Estado de los reportes')); const donut = el('div', null, 'uc-live-donut'); donut.style.background = sum ? `conic-gradient(${stops.join(',')})` : 'var(--line)'; donut.append(el('div', format(sum))); donut.setAttribute('role', 'img'); donut.setAttribute('aria-label', parts.map(([, l, v]) => `${l}: ${v}`).join(', '));
            pieCard.append(donut, legend(parts.map(([n, l, v]) => [n, `${l}: ${format(v)} (${sum ? Math.round(v / sum * 100) : 0}%)`])));
            // Barras agrupadas por mes: reportados, encontrados y archivados
            const series = [['perdidos', 1, 'Reportados (perdidos)'], ['encontrados', 2, 'Encontrados'], ['archivados', 4, 'Archivados']]; const max = Math.max(1, ...s.meses.flatMap(m => series.map(([k]) => m[k] || 0)));
            const barCard = el('section', null, 'uc-live-chart'); barCard.append(el('h3', 'Reportados, encontrados y archivados · últimos seis meses')); const bars = el('div', null, 'uc-live-bars');
            for (const m of s.meses) { const col = el('div', null, 'uc-live-bar'), track = el('div', null, 'uc-live-track'); for (const [k, n, l] of series) { const v = m[k] || 0, bar = el('i', null, 'uc-c' + n); bar.style.height = `${v / max * 100}%`; bar.dataset.n = v; bar.title = `${l}: ${v}`; track.append(bar); } col.append(track, el('small', m.mes)); bars.append(col); }
            barCard.append(bars, legend(series.map(([, n, l]) => [n, l]))); charts.append(pieCard, barCard); panel.replaceChildren(grid, charts, el('p', 'Los reportes encontrados no equivalen a devoluciones. Los archivados se cuentan en el mes de su vencimiento. Los indicadores de tutoría cuentan solicitudes, no clases completadas.', 'uc-sub'));
        } catch (e) { panel.textContent = 'No se pudieron consultar las estadísticas reales. Recarga para volver a intentar.'; console.warn(e); }
    }
    function card(title, subtitle, details, type, id) { const d = el('details', null, 'uc-review-item'); const summary = el('summary'); summary.append(el('strong', title), el('span', subtitle, 'uc-sub')); d.append(summary, el('p', details || 'Sin detalles.')); d.addEventListener('toggle', () => { if (d.open) { mark(type, id); d.dataset.viewed = 'true'; } }); d.dataset.viewed = String(viewed(type).has(id)); return d; }
    async function atender(id, atendida) { try { await request(`/asesorias/${encodeURIComponent(id)}/atender`, 'POST', { atendida }); await tutorRequests(); } catch (e) { alert(e.message); } }
    function renderTutor() {
        const list = $('ucTutorList'); if (!list) return; list.replaceChildren();
        const pendiente = x => !x.mine && x.estado === 'aprobado' && !x.atendida;
        let filtered = requests.filter(x => tutorFilter === 'mine' ? x.mine : tutorFilter === 'done' ? x.atendidaPorMi : pendiente(x) && (tutorFilter !== 'compatible' || x.compatible) && (tutorFilter !== 'unread' || !viewed('tutors').has(x.id)));
        if (!isTutor) filtered = requests.filter(x => x.mine);
        if (!filtered.length) list.append(el('p', 'No hay solicitudes para este filtro.', 'uc-sub'));
        for (const x of filtered) {
            const d = card(x.course, `${x.mine ? 'Mi solicitud' : x.compatible ? 'Compatible' : 'Disponible'} · ${x.atendida ? 'atendida' : x.estado}`, x.details, 'tutors', x.id);
            if (!x.mine && !x.atendida) {
                const chat = el('button', 'Contactar por chat', 'uc-primary'); chat.type = 'button';
                chat.onclick = async () => { chat.disabled = true; try { const data = await request(`/asesorias/${encodeURIComponent(x.id)}/contactar`, 'POST', {}); location.href = 'cuenta.html?chat=' + encodeURIComponent(data.conversacionId); } catch (e) { alert(e.message); chat.disabled = false; } };
                const done = el('button', 'Marcar atendida', 'uc-secondary'); done.type = 'button';
                done.onclick = () => { done.disabled = true; atender(x.id, true); };
                d.append(chat, done);
            }
            if (x.atendidaPorMi) { const undo = el('button', 'Deshacer', 'uc-secondary'); undo.type = 'button'; undo.onclick = () => { undo.disabled = true; atender(x.id, false); }; d.append(undo); }
            list.append(d);
        }
        renderNav();
    }
    // Dashboard del trabajo de tutoría (solo tutores aprobados)
    async function metricas() {
        const anchor = $('ucTutorSummary'); if (!isTutor || !anchor) return;
        try {
            const m = await request('/tutorias/metricas'); let box = $('ucTutorDash'); if (!box) { box = el('div'); box.id = 'ucTutorDash'; anchor.after(box); }
            const tiempo = h => h == null ? '—' : h < 48 ? `${format(h)} h` : `${format(Math.round(h / 2.4) / 10)} d`;
            const grid = el('div', null, 'uc-live-grid'); for (const [l, v] of [['Pendientes', m.pendientes], ['Atendidas', m.atendidas], ['Atendidas por mí', m.mias], ['Tiempo medio de atención', tiempo(m.horasMedia)], ['Mi tiempo medio', tiempo(m.horasMediaMias)]]) grid.append(metric(l, v));
            const sec = el('section', null, 'uc-live-chart'); sec.append(el('h3', 'Solicitudes atendidas · últimos seis meses')); const bars = el('div', null, 'uc-live-bars'); const max = Math.max(1, ...m.meses.map(x => x.cantidad));
            for (const x of m.meses) { const col = el('div', null, 'uc-live-bar'), bar = el('i'), track = el('div', null, 'uc-live-track'); bar.style.height = `${x.cantidad / max * 100}%`; track.append(bar); col.append(el('b', format(x.cantidad)), track, el('small', x.mes)); bars.append(col); }
            sec.append(bars); const charts = el('div', null, 'uc-live-charts'); charts.append(sec); box.replaceChildren(grid, charts);
        } catch (e) { console.warn('No se pudieron cargar las métricas de tutoría', e.message); }
    }
    async function tutorRequests() { try { const d = await request('/asesorias'); requests = d.solicitudes || []; isTutor = !!d.esTutor; tutorLimit = d.limite || 200; renderTutor(); metricas(); } catch (e) { if ($('ucTutorSummary')) $('ucTutorSummary').textContent = 'No se pudieron cargar las solicitudes.'; console.warn(e); } }
    window.ucLoadTutorRequests = tutorRequests;
    const puedeModerar = () => ['admin', 'moderador'].includes(user?.rol);
    async function moderation() {
        if (!puedeModerar()) return; const panel = $('ucModeration'); const list = $('ucModerationList'); if (panel) panel.hidden = false; try {
            queue = await request('/admin/pendientes/objetos_perdidos'); renderNav(); if (!list) return; list.replaceChildren(); if (!queue.length) list.append(el('p', 'No hay reportes pendientes.', 'uc-sub'));
            for (const x of queue) { const d = card(x.titulo, `${x.tipo} · ${x.campus || ''}`, `${x.descripcion || ''}\nLugar: ${x.lugar_exacto || ''}`, 'moderation', x.id); if (x.url_foto) { const img = el('img'); img.src = x.url_foto; img.alt = x.titulo; img.style.cssText = 'max-width:100%;max-height:240px;border-radius:10px'; d.append(img); } if (x.usuario_id === user.id) { d.append(el('p', 'Otra persona debe revisar tu publicación.', 'uc-sub')); } else { const actions = el('div', null, 'uc-tabset'); for (const [label, state] of [['Aprobar', 'aprobado'], ['Rechazar', 'rechazado']]) { const b = el('button', label, 'uc-secondary'); b.type = 'button'; b.onclick = async () => { if (!confirm(`${label} este reporte?`)) return; b.disabled = true; try { await request(`/admin/objetos_perdidos/${encodeURIComponent(x.id)}/estado`, 'PATCH', { estado: state }); await moderation(); await stats(); await refreshObjects(); } catch (e) { alert(e.message); b.disabled = false; } }; actions.append(b); } d.append(actions); } list.append(d); }
        } catch (e) { if (list) list.textContent = 'No se pudo cargar la bandeja: ' + e.message; }
    }
    function settings() { const select = $('ucThemeSelect'); if (select) { select.value = window.ucTheme.get(); select.onchange = () => window.ucTheme.set(select.value); } const form = $('ucNameForm'); if (!form) return; $('ucNameInput').value = user.nombre || ''; form.onsubmit = async e => { e.preventDefault(); const status = $('ucProfileStatus'); const b = form.querySelector('button'); b.disabled = true; try { const data = await request('/perfil/nombre', 'PATCH', { nombre: $('ucNameInput').value }); user.nombre = data.nombre; if (window.currentUser) window.currentUser.nombre = data.nombre; for (const id of ['profileName', 'headerUserName', 'mobileUserLabel']) if ($(id)) $(id).textContent = data.nombre; if ($('profileInitial')) $('profileInitial').textContent = data.nombre[0].toUpperCase(); status.textContent = 'Nombre actualizado.'; } catch (e) { status.textContent = e.message; } finally { b.disabled = false; } }; }
    function icsEscape(v) { return String(v || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;'); }
    function icsDate(d) { return new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }
    function calendar(event) { const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//UNSA Conecta//Agenda//ES', 'BEGIN:VEVENT', `UID:${event.id}@unsaconecta.local`, `DTSTAMP:${icsDate(Date.now())}`, `DTSTART:${icsDate(event.startAt)}`, `DTEND:${icsDate(event.endAt)}`, `SUMMARY:${icsEscape(event.title)}`, `LOCATION:${icsEscape(event.location)}`, 'END:VEVENT', 'END:VCALENDAR']; const url = URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' })); const a = el('a'); a.href = url; a.download = 'unsa-conecta-actividad.ics'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    // Google Calendar: OAuth en el navegador (Google Identity Services); no se guarda ningún token
    const gcal = (() => {
        const SCOPE = 'https://www.googleapis.com/auth/calendar.events', TZ = 'America/Lima';
        let clientId, token, expira = 0, lista;
        const cargar = () => lista ||= (async () => {
            clientId = (await request('/google')).clientId; if (!clientId) return false;
            await new Promise((ok, no) => { const sc = el('script'); sc.src = 'https://accounts.google.com/gsi/client'; sc.async = true; sc.onload = ok; sc.onerror = () => no(Error('No se pudo cargar Google.')); document.head.append(sc); });
            return true;
        })().catch(() => false);
        const acceso = () => new Promise((ok, no) => {
            if (token && Date.now() < expira) return ok(token);
            google.accounts.oauth2.initTokenClient({
                client_id: clientId, scope: SCOPE,
                callback: r => { if (r.error) return no(Error('No se autorizó el acceso a Google Calendar.')); token = r.access_token; expira = Date.now() + (r.expires_in - 60) * 1000; ok(token); },
                error_callback: () => no(Error('Se cerró la ventana de Google.'))
            }).requestAccessToken();
        });
        // id fijo por actividad: si ya se añadió, Google responde 409 y no se duplica
        async function insertar(tk, e) {
            const hora = d => ({ dateTime: new Date(d).toISOString(), timeZone: TZ });
            const res = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
                method: 'POST', headers: { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: 'unsa' + String(e.id).replace(/[^0-9a-f]/gi, '').toLowerCase(), summary: e.title, location: e.location, description: e.desc || 'Actividad de UNSA Conecta', start: hora(e.startAt), end: hora(e.endAt), reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] } })
            });
            if (res.ok) return true; if (res.status === 409) return false;
            if (res.status === 401) token = null;
            throw Error(res.status === 401 ? 'La sesión de Google caducó; inténtalo de nuevo.' : res.status === 403 ? 'Google Calendar rechazó la solicitud (permisos o API sin habilitar).' : `Error de Google Calendar (${res.status}).`);
        }
        async function agregar(eventos) { const tk = await acceso(); let ok = 0, dup = 0; for (const e of eventos) (await insertar(tk, e)) ? ok++ : dup++; return { ok, dup }; }
        return { cargar, agregar };
    })();
    async function agenda() {
        const box = $('ucAgendaList'); if (!box) return;
        try {
            const events = await request('/huecos'); const future = events.filter(e => (e.mine || e.joinedByMe) && e.startAt && e.endAt && Date.parse(e.endAt) > Date.now()).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt)); box.replaceChildren();
            if (!future.length) box.append(el('p', 'No tienes actividades con fecha programada.', 'uc-sub'));
            const hayGoogle = future.length > 0 && await gcal.cargar(); const estado = el('p', null, 'uc-sub'); estado.setAttribute('role', 'status');
            const enviar = async (eventos, btn) => { btn.disabled = true; estado.textContent = 'Conectando con Google Calendar…'; try { const { ok, dup } = await gcal.agregar(eventos); estado.textContent = `${ok} añadida(s) a tu Google Calendar` + (dup ? ` · ${dup} ya estaba(n)` : '') + '.'; } catch (e) { estado.textContent = e.message; } finally { btn.disabled = false; } };
            if (hayGoogle) { box.append(estado); if (future.length > 1) { const all = el('button', 'Añadir todas a Google Calendar', 'uc-primary'); all.type = 'button'; all.onclick = () => enviar(future, all); box.append(all); } }
            for (const e of future) {
                const row = el('div', null, 'uc-review-item'); row.append(el('strong', e.title), el('p', new Date(e.startAt).toLocaleString('es-PE', { timeZone: 'America/Lima' }) + ' · ' + e.location, 'uc-sub'));
                const b = el('button', 'Exportar al calendario (.ics)', 'uc-secondary'); b.type = 'button'; b.onclick = () => calendar(e); row.append(b);
                if (hayGoogle) { const g = el('button', 'Añadir a Google Calendar', 'uc-primary'); g.type = 'button'; g.onclick = () => enviar([e], g); row.append(g); }
                box.append(row);
            }
        } catch (e) { box.textContent = 'No se pudo cargar tu agenda.'; }
    }
    async function init() {
        const resumen = stats(); if (typeof sessionReady === 'undefined') return; user = await sessionReady; if (!user) return; if (document.body.dataset.page === 'cuenta' && new URLSearchParams(location.search).has('next') && typeof obtenerDestinoLogin === 'function') { const target = obtenerDestinoLogin(); if (target !== location.pathname.split('/').pop() + location.search) location.replace(target); return; } settings(); const tabs = document.querySelector('#ucTutorRequests .uc-tabset'); if (tabs && !$('ucTutorDone')) { const b = el('button', 'Atendidas por mí'); b.id = 'ucTutorDone'; b.type = 'button'; b.setAttribute('aria-pressed', 'false'); tabs.append(b); } for (const [id, filter] of [['ucTutorAll', 'all'], ['ucTutorCompatible', 'compatible'], ['ucTutorMine', 'mine'], ['ucTutorUnread', 'unread'], ['ucTutorDone', 'done']]) if ($(id)) $(id).onclick = () => { tutorFilter = filter; for (const b of document.querySelectorAll('#ucTutorRequests .uc-tabset button')) b.setAttribute('aria-pressed', String(b.id === id)); renderTutor(); };
        if (puedeModerar()) { const nav = document.querySelector('.uc-sidebar nav'); if (nav) { const a = el('a', 'Moderación', 'nav-btn'); a.id = 'ucModerationLink'; a.href = 'dashboard.html#ucModeration'; nav.append(a); } const mobile = $('mobileMenu'); if (mobile) { const a = el('a', 'Moderación', 'w-full px-3 py-2.5'); a.href = 'dashboard.html#ucModeration'; mobile.append(a); } } await Promise.allSettled([resumen, refreshObjects(), tutorRequests(), moderation(), agenda()]); if (location.hash === '#ucModeration') $('ucModeration')?.scrollIntoView(); window.addEventListener('storage', renderNav); setInterval(() => { if (!document.hidden) { refreshObjects(); if (!$('ucTutorList')?.querySelector('details[open]')) tutorRequests(); if (puedeModerar() && !$('ucModerationList')?.querySelector('details[open]')) moderation(); } }, 60000);
    }
    init().catch(console.error);
})();