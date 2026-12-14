// API de datos (reemplaza localStorage). El servidor traduce entre los nombres
// que usa el frontend (title, desc, location...) y las columnas de Supabase.
const express = require('express');
const { supabase } = require('../db');
const { puntuar, limpiarNiveles, codigosValidos, nombresDe, catalogoPublico } = require('../lib/recomendador')
const { requireAuth, requireAdmin } = require('../middleware/auth');
const crypto = require('crypto');
const { parseSchedule, buildScheduleSeries } = require('../lib/schedule');
const router = express.Router();

// ---------- helpers ----------
const AUTO_APROBAR = process.env.AUTO_APROBAR !== 'false';
const estadoInicial = () => (AUTO_APROBAR ? 'aprobado' : 'pendiente');

const txt = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
const digits = v => txt(v, 20).replace(/\D/g, '');
const httpUrl = v => { const s = txt(v, 1000); return /^https?:\/\//i.test(s) ? s : null; };
const telOk = t => /^\d{9}$/.test(t);
const bad = (res, msg) => res.status(400).json({ error: msg });
const DIAS_REPORTE = 60;
const MS_DIA = 24 * 60 * 60 * 1000;

const reporteArchivado = r =>
    r.estado_resolucion === 'ACTIVO' &&
    !!r.expira_en &&
    new Date(r.expira_en).getTime() <= Date.now();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAP_LOCATION_IDS = new Set(['loc-1', 'loc-2', 'loc-3', 'loc-4', 'loc-5', 'loc-6', 'loc-7']);
const parseMapLocation = v => {
    const id = txt(v, 30);
    return MAP_LOCATION_IDS.has(id) ? id : null;
};

function parseCustody(tipo, b) {
    if (tipo === 'PERDIDO') {
        return { tipo_custodia: 'NO_APLICA', punto_entrega: null };
    }
    const custodyType = ['CONMIGO', 'PUNTO_SEGURO'].includes(b.custodyType)
        ? b.custodyType
        : 'CONMIGO';
    const custodyPoint = custodyType === 'PUNTO_SEGURO'
        ? txt(b.custodyPoint, 150)
        : null;

    if (custodyType === 'PUNTO_SEGURO' && !custodyPoint) {
        return { error: 'Indica en qué punto seguro dejaste el objeto.' };
    }
    return { tipo_custodia: custodyType, punto_entrega: custodyPoint };
}

const STOPWORDS_ES = new Set([
    'de', 'la', 'el', 'en', 'un', 'una', 'unos', 'unas', 'con', 'por', 'para',
    'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'se', 'del', 'al', 'los', 'las',
    'que', 'y', 'o', 'a', 'lo', 'como', 'mas', 'pero', 'sin', 'sobre', 'entre',
    'este', 'esta', 'esto', 'ese', 'esa', 'cerca', 'lado', 'frente', 'piso'
]);

function extraerTokens(texto) {
    return new Set(
        String(texto || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 3 && !STOPWORDS_ES.has(w))
    );
}

async function buscarYNotificarCoincidencias(nuevo) {
    if (nuevo.estado !== 'aprobado') return [];

    const tipoOpuesto = nuevo.tipo === 'PERDIDO' ? 'ENCONTRADO' : 'PERDIDO';
    const { data: candidatos, error } = await supabase
        .from('objetos_perdidos')
        .select('id, usuario_id, tipo, titulo, lugar_exacto, mapa_ubicacion_id, descripcion, fecha_hora')
        .eq('tipo', tipoOpuesto)
        .eq('estado', 'aprobado')
        .eq('estado_resolucion', 'ACTIVO')
        .gt('expira_en', new Date().toISOString())
        .eq('campus', nuevo.campus)
        .eq('categoria', nuevo.categoria)
        .neq('usuario_id', nuevo.usuario_id)
        .order('creado_en', { ascending: false })
        .limit(40);

    if (error || !candidatos || !candidatos.length) return [];

    const tokensTituloNuevo = extraerTokens(nuevo.titulo);
    const tokensTodoNuevo = extraerTokens(`${nuevo.titulo} ${nuevo.lugar_exacto} ${nuevo.descripcion || ''}`);
    if (!tokensTodoNuevo.size) return [];

    const evaluados = candidatos.map(cand => {
        const tokensTituloCand = extraerTokens(cand.titulo);
        const tokensTodoCand = extraerTokens(`${cand.titulo} ${cand.lugar_exacto} ${cand.descripcion || ''}`);

        let coincidenciasTitulo = 0;
        for (const t of tokensTituloNuevo) {
            if (tokensTituloCand.has(t) || tokensTodoCand.has(t)) coincidenciasTitulo++;
        }

        let coincidenciasGenerales = 0;
        for (const t of tokensTodoNuevo) {
            if (tokensTodoCand.has(t)) coincidenciasGenerales++;
        }

        const mismoPabellon = Boolean(
            nuevo.mapa_ubicacion_id && nuevo.mapa_ubicacion_id === cand.mapa_ubicacion_id
        );

        const score = (coincidenciasTitulo * 3) + coincidenciasGenerales + (mismoPabellon ? 2 : 0);
        const esValido = coincidenciasTitulo >= 1 || (coincidenciasGenerales >= 2 && mismoPabellon);

        return { cand, score, esValido };
    })
        .filter(x => x.esValido)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);

    if (!evaluados.length) return [];

    // Notificar a los autores de las publicaciones coincidentes existentes
    for (const { cand } of evaluados) {
        await notificar([cand.usuario_id], {
            tipo: 'objeto_encontrado',
            titulo: nuevo.tipo === 'ENCONTRADO'
                ? '¡Posible coincidencia con tu objeto perdido!'
                : 'Alguien busca un objeto similar al que encontraste',
            detalle: `${nuevo.titulo} · ${nuevo.lugar_exacto} (${nuevo.campus})`,
            enlace: `index.html?item=${nuevo.id}`
        });
    }

    // Notificar al autor del reporte recién creado
    const principal = evaluados[0].cand;
    await notificar([nuevo.usuario_id], {
        tipo: 'objeto_encontrado',
        titulo: evaluados.length === 1
            ? '¡Encontramos 1 reporte similar al tuyo!'
            : `¡Encontramos ${evaluados.length} reportes similares al tuyo!`,
        detalle: `Revisa: ${principal.titulo} · ${principal.lugar_exacto}`,
        enlace: `index.html?item=${principal.id}`
    });

    return evaluados.map(({ cand }) => ({
        id: cand.id,
        title: cand.titulo,
        location: cand.lugar_exacto || '',
        datetime: cand.fecha_hora,
        status: cand.tipo
    }));
}

async function esAdmin(userId) {
    const { data } = await supabase.from('perfiles').select('rol').eq('id', userId).single();
    return !!data && data.rol === 'admin';
}

const h = fn => (req, res) => fn(req, res).catch(e => {
    console.error(e);
    res.status(500).json({ error: 'Error del servidor.' });
});

// El admin borra cualquier fila; un usuario normal solo las suyas
const borrarPublicacion = tabla => h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    let q = supabase.from(tabla).delete().eq('id', req.params.id);
    if (!(await esAdmin(req.session.userId))) q = q.eq('usuario_id', req.session.userId);
    const { data, error } = await q.select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'No encontrado.' });
    res.json({ ok: true });
});

async function rolDe(userId) {
    const { data } = await supabase.from('perfiles').select('rol').eq('id', userId).maybeSingle();
    return (data && data.rol) || 'estudiante';
}

// Designa al moderador con menos pendientes (nunca al autor); si no hay, a un admin
async function asignarModerador(objeto) {
    const { data, error } = await supabase.from('perfiles').select('id, rol')
        .in('rol', ['moderador', 'admin']).neq('id', objeto.usuario_id);
    if (error) throw error;
    const moderadores = data.filter(p => p.rol === 'moderador');
    const cargas = await Promise.all((moderadores.length ? moderadores : data).map(async ({ id }) => ({
        id,
        n: await countRows(supabase.from('objetos_perdidos').select('id', { count: 'exact', head: true })
            .eq('moderador_id', id).eq('estado', 'pendiente'))
    })));
    const elegido = cargas.sort((a, b) => a.n - b.n)[0]?.id;
    if (!elegido) return;
    const { error: e2 } = await supabase.from('objetos_perdidos').update({ moderador_id: elegido }).eq('id', objeto.id);
    if (e2) throw e2;
    await notificar([elegido], { tipo: 'objeto', titulo: 'Tienes una publicación por moderar', detalle: objeto.titulo, enlace: 'dashboard.html#ucModeration' });
}

async function requireModeracion(req, res, next) {
    try {
        if (!req.session?.userId) return res.status(401).json({ error: 'Debes iniciar sesión.' });
        req.rol = await rolDe(req.session.userId);
        if (req.rol === 'admin' || (req.rol === 'moderador' && req.params.tabla === 'objetos_perdidos')) return next();
        res.status(403).json({ error: 'No tienes permiso para moderar.' });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: 'Error del servidor.' });
    }
}

// Admin y delegado pueden publicar anuncios
async function requirePublicador(req, res, next) {
    try {
        if (!req.session || !req.session.userId) {
            return res.status(401).json({ error: 'Inicia sesión para continuar.' });
        }
        const rol = await rolDe(req.session.userId);
        if (!['admin', 'delegado'].includes(rol)) {
            return res.status(403).json({ error: 'No tienes permiso para publicar anuncios.' });
        }
        req.rol = rol;
        next();
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: 'Error del servidor.' });
    }
}

// Recibe una imagen en base64, la sube a Storage y devuelve su URL pública
async function subirImagenStorage(dataUrl, bucket) {
    if (!dataUrl) return null;
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw new Error('IMG_FORMATO');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 2 * 1024 * 1024) throw new Error('IMG_GRANDE');

    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const nombre = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const { error } = await supabase.storage.from(bucket)
        .upload(nombre, buf, { contentType: `image/${m[1]}` });
    if (error) throw error;
    return supabase.storage.from(bucket).getPublicUrl(nombre).data.publicUrl;
}

const subirImagenAnuncio = dataUrl => subirImagenStorage(dataUrl, 'anuncios');
const subirImagenObjeto = dataUrl => subirImagenStorage(dataUrl, 'objetos-perdidos');

// Elimina del bucket la imagen si pertenece a Supabase Storage
async function eliminarImagenBucket(publicUrl, bucket) {
    if (!publicUrl) return;
    const marker = `/storage/v1/object/public/${bucket}/`;
    const idx = publicUrl.indexOf(marker);
    if (idx === -1) return;
    const filePath = decodeURIComponent(publicUrl.slice(idx + marker.length));
    if (filePath) {
        await supabase.storage.from(bucket).remove([filePath]).catch(() => { });
    }
}

// ---------- notificaciones personales (campanita) ----------
async function notificar(usuarioIds, { tipo, titulo, detalle = '', enlace = '' }) {
    const ids = [...new Set(usuarioIds)].filter(Boolean);
    if (!ids.length) return;
    const filas = ids.map(id => ({
        usuario_id: id,
        tipo,
        titulo: txt(titulo, 150),
        detalle: txt(detalle, 300),
        enlace: txt(enlace, 300)
    }));
    for (let i = 0; i < filas.length; i += 500) {
        const { error } = await supabase.from('notificaciones_usuario').insert(filas.slice(i, i + 500));
        if (error) console.error('No se pudo crear la notificación:', error.message);
    }
}

// Public aggregate statistics: no private fields or pending content.
async function countRows(q) {
    const { count, error } = await q;
    if (error) throw error;
    if (!Number.isInteger(count)) throw new Error('Conteo no disponible');
    return count;
}
router.get('/estadisticas', h(async (req, res) => {
    const count = table => supabase.from(table).select('id', { count: 'exact', head: true });
    const approved = table => count(table).eq('estado', 'aprobado');
    const objects = () => approved('objetos_perdidos');
    const now = new Date().toISOString();
    const [usuarios, perdidos, encontrados, archivados, resueltos, activos, actividades, tutores, asesorias] = await Promise.all([
        countRows(count('perfiles')),
        countRows(objects().eq('tipo', 'PERDIDO')),
        countRows(objects().eq('tipo', 'ENCONTRADO')),
        countRows(objects().eq('estado_resolucion', 'ACTIVO').lte('expira_en', now)),
        countRows(objects().eq('estado_resolucion', 'RESUELTO')),
        countRows(objects().eq('estado_resolucion', 'ACTIVO').gt('expira_en', now)),
        countRows(approved('punto_hueco')),
        countRows(approved('tutores')),
        countRows(approved('asesorias'))
    ]);
    const today = new Date(Date.now() - 5 * 3600000);
    const activo = () => objects().eq('estado_resolucion', 'ACTIVO');
    const [perdidosActivos, encontradosActivos] = await Promise.all([
        countRows(activo().gt('expira_en', now).eq('tipo', 'PERDIDO')),
        countRows(activo().gt('expira_en', now).eq('tipo', 'ENCONTRADO'))
    ]);
    // Por mes (hora de Lima): reportados y encontrados por fecha de publicación; archivados por fecha de vencimiento
    const meses = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
        const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5 + i, 1, 5));
        const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 4 + i, 1, 5));
        const rango = (q, col) => q.gte(col, start.toISOString()).lt(col, end.toISOString());
        const [p, e, a] = await Promise.all([
            countRows(rango(objects().eq('tipo', 'PERDIDO'), 'creado_en')),
            countRows(rango(objects().eq('tipo', 'ENCONTRADO'), 'creado_en')),
            countRows(rango(activo(), 'expira_en').lte('expira_en', now))
        ]);
        return { mes: start.toLocaleDateString('es-PE', { month: 'short', timeZone: 'America/Lima' }), perdidos: p, encontrados: e, archivados: a, cantidad: p + e };
    }));
    res.set('Cache-Control', 'public, max-age=15, s-maxage=30');
    res.json({ usuarios, perdidos, encontrados, archivados, resueltos, activos, actividades, tutores, asesorias, desglose: { perdidosActivos, encontradosActivos }, meses, actualizadoEn: now });
}));

router.patch('/perfil/nombre', requireAuth, h(async (req, res) => {
    const nombre = String(req.body?.nombre || '').trim();
    if (nombre.length < 2 || nombre.length > 100) return bad(res, 'El nombre debe tener entre 2 y 100 caracteres.');
    const { data, error } = await supabase.from('perfiles').update({ nombre }).eq('id', req.session.userId).select('nombre').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Perfil no encontrado.' });
    res.json({ nombre: data.nombre });
}));

// ---------- mappers: fila de BD -> objeto que espera el frontend ----------
const mapLostFound = (r, uid, nombres = null) => {
    const isMine = !!uid && r.usuario_id === uid;
    const showWhatsapp = !!r.mostrar_whatsapp;
    const archivado = reporteArchivado(r);
    return {
        id: r.id,
        title: r.titulo,
        category: r.categoria || '',
        campus: r.campus || '',
        location: r.lugar_exacto || '',
        mapLocationId: r.mapa_ubicacion_id || '',
        datetime: r.fecha_hora,
        createdAt: r.creado_en || null,
        status: r.tipo,
        moderationStatus: r.estado,
        resolutionStatus: archivado ? 'ARCHIVADO' : (r.estado_resolucion || 'ACTIVO'),
        expiresAt: r.expira_en || null,
        resolvedAt: r.resuelto_en || null,
        hasSensitiveDoc: !!r.contiene_documento,
        custodyType: r.tipo_custodia || 'NO_APLICA',
        custodyPoint: r.punto_entrega || '',
        hasVerification: Boolean(r.pregunta_verificacion),
        verificationQuestion: r.pregunta_verificacion || '',
        showWhatsapp,
        phone: (showWhatsapp || isMine) ? (r.telefono || '') : '',
        img: r.url_foto || '',
        desc: r.descripcion || '',
        authorName: (nombres && nombres.get(r.usuario_id)) || 'Estudiante UNSA',
        mine: isMine
    };
};

const mapTutor = (r, uid) => ({
    id: r.id, name: r.nombre_completo, career: r.carrera || '', semester: r.semestre || '',
    faculty: r.campus || '', courses: (r.cursos || '').split(',').map(s => s.trim()).filter(Boolean),
    modality: r.modalidad || '', price: r.precio || '', phone: r.telefono || '', bio: r.bio || '', niveles: r.niveles || {},
    mine: !!uid && r.usuario_id === uid
});

const mapHueco = (r, uid, joinedByMe = false) => ({
    id: r.id, title: r.titulo, category: r.categoria || '', campus: r.campus || '',
    location: r.lugar_exacto || '', time: r.horario || '', startAt: parseSchedule(r.horario)?.start || null, endAt: parseSchedule(r.horario)?.end || null, capacity: r.aforo || 0,
    joined: r.unidos ?? 1, organizer: r.organizador || '', phone: r.telefono || '', desc: r.descripcion || '',
    mine: !!uid && r.usuario_id === uid,
    joinedByMe
});

const mapAnn = (r, nombres, uid) => ({
    id: r.id, title: r.titulo, category: r.categoria || '', urgency: r.urgencia || 'INFO',
    campus: r.campus_afectado || '', content: r.contenido || '',
    date: (r.creado_en || '').slice(0, 10),
    image: r.imagen_url || '',
    eventAt: r.fecha_evento || null,
    authorName: (nombres && nombres.get(r.admin_id)) || '',
    mine: !!uid && r.admin_id === uid
});

const mapNotif = r => ({
    id: r.id, tipo: r.tipo, titulo: r.titulo, detalle: r.detalle || '',
    enlace: r.enlace || '', leida: r.leida, creadoEn: r.creado_en
});

/* =====================================================
   BUSCADOR DE ESTUDIANTES
===================================================== */

router.get('/usuarios/buscar', requireAuth, h(async (req, res) => {

    // Limpiar y validar el término de búsqueda
    const termino = txt(req.query.q, 60)
        .replace(/[\\%_*]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // Exigir al menos dos caracteres
    if (termino.length < 2) {
        return res.json({ usuarios: [] });
    }

    // Buscar usuarios registrados por nombre
    const { data, error } = await supabase
        .from('perfiles')
        .select('id, nombre, rol')
        .ilike('nombre', `%${termino}%`)
        .neq('id', req.session.userId)
        .neq('rol', 'admin')
        .order('nombre', { ascending: true })
        .limit(10);

    if (error) throw error;

    // Devolver únicamente información necesaria
    const usuarios = (data || []).map(usuario => ({
        id: usuario.id,
        nombre: usuario.nombre || 'Usuario UNSA',
        rol: usuario.rol || 'estudiante'
    }));

    res.json({ usuarios });

}));

/* =====================================================
   PERFIL: HISTORIAL DE ACTIVIDAD DEL USUARIO
===================================================== */

router.get('/perfil/actividad', requireAuth, h(async (req, res) => {

    const usuarioId = req.session.userId;

    // Consultar las publicaciones realizadas por el usuario
    const resultados = await Promise.all([

        supabase.from('objetos_perdidos')
            .select('id, titulo, tipo, categoria, lugar_exacto, creado_en, estado')
            .eq('usuario_id', usuarioId)
            .order('creado_en', { ascending: false }),

        supabase.from('tutores')
            .select('id, nombre_completo, carrera, cursos, creado_en, estado')
            .eq('usuario_id', usuarioId)
            .order('creado_en', { ascending: false }),

        supabase.from('punto_hueco')
            .select('id, titulo, categoria, lugar_exacto, horario, creado_en, estado')
            .eq('usuario_id', usuarioId)
            .order('creado_en', { ascending: false }),

        supabase.from('asesorias')
            .select('*')
            .eq('usuario_id', usuarioId),

        supabase.from('hueco_participantes')
            .select('hueco_id')
            .eq('usuario_id', usuarioId)

    ]);

    // Comprobar errores de las consultas
    for (const resultado of resultados) {
        if (resultado.error) throw resultado.error;
    }

    const [objetos, tutores, huecos, asesorias, participaciones] = resultados;

    // Consultar información de los grupos a los que se unió
    const idsHuecos = [
        ...new Set((participaciones.data || []).map(p => p.hueco_id))
    ];

    let huecosUnidos = [];

    if (idsHuecos.length > 0) {

        const { data, error } = await supabase
            .from('punto_hueco')
            .select('id, titulo, categoria, horario, lugar_exacto')
            .in('id', idsHuecos);

        if (error) throw error;

        huecosUnidos = data || [];
    }

    // Construir el historial sin exponer teléfonos ni datos privados
    const actividades = [];

    (objetos.data || []).forEach(r => {

        actividades.push({
            id: r.id,
            tipo: 'objeto',
            titulo: r.tipo === 'PERDIDO'
                ? 'Publicaste un objeto perdido'
                : 'Publicaste un objeto encontrado',
            descripcion: `${r.titulo} · ${r.categoria || 'Sin categoría'} · ${r.lugar_exacto || ''}`,
            fecha: r.creado_en,
            estado: r.estado
        });

    });

    (tutores.data || []).forEach(r => {

        actividades.push({
            id: r.id,
            tipo: 'tutoria',
            titulo: 'Publicaste un perfil de tutoría',
            descripcion: `${r.nombre_completo} · ${r.carrera || ''} · ${r.cursos || ''}`,
            fecha: r.creado_en,
            estado: r.estado
        });

    });

    (huecos.data || []).forEach(r => {

        actividades.push({
            id: r.id,
            tipo: 'hueco',
            titulo: 'Creaste un Punto Hueco',
            descripcion: `${r.titulo} · ${r.categoria || ''} · ${r.horario || ''}`,
            fecha: r.creado_en,
            estado: r.estado
        });

    });

    (asesorias.data || []).forEach(r => {

        actividades.push({
            id: r.id,
            tipo: 'asesoria',
            titulo: 'Solicitaste una asesoría',
            descripcion: r.curso_tema || 'Solicitud de asesoría académica',
            fecha: r.creado_en || null,
            estado: r.estado
        });

    });

    // Mostrar también los grupos a los que pertenece.
    // La tabla actual no proporciona un campo de fecha de unión.
    huecosUnidos.forEach(r => {

        actividades.push({
            id: r.id,
            tipo: 'participacion',
            titulo: 'Participas en un Punto Hueco',
            descripcion: `${r.titulo} · ${r.categoria || ''} · ${r.horario || ''}`,
            fecha: null,
            estado: 'participando'
        });

    });

    // Ordenar por fecha cuando existe una fecha registrada.
    actividades.sort((a, b) => {
        return new Date(b.fecha || 0) - new Date(a.fecha || 0);
    });

    // Resumen estadístico
    res.json({

        resumen: {
            publicaciones: (objetos.data || []).length +
                (tutores.data || []).length,

            huecosCreados: (huecos.data || []).length,

            huecosUnidos: (participaciones.data || []).length
        },

        actividades

    });

}));

// =====================================================
// OBJETOS PERDIDOS
// =====================================================
router.get('/lost-found', requireAuth, h(async (req, res) => {
    const ahora = new Date().toISOString();

    const visibilidad = [
        `expira_en.gt.${ahora}`,
        'estado_resolucion.eq.RESUELTO'
    ];

    // El propietario también puede ver sus publicaciones vencidas.
    if (req.session?.userId) {
        visibilidad.push(`usuario_id.eq.${req.session.userId}`);
    }

    const { data, error } = await supabase
        .from('objetos_perdidos')
        .select('*')
        .or(`and(estado.eq.aprobado,or(${visibilidad.join(',')})),and(usuario_id.eq.${req.session.userId},estado.in.(pendiente,rechazado))`)
        .order('creado_en', { ascending: false });
    if (error) throw error;

    const ids = [...new Set((data || []).map(r => r.usuario_id).filter(Boolean))];
    let nombres = new Map();
    if (ids.length) {
        const { data: perfiles, error: e2 } = await supabase.from('perfiles')
            .select('id, nombre').in('id', ids);
        if (e2) throw e2;
        nombres = new Map((perfiles || []).map(p => [p.id, p.nombre]));
    }

    res.json((data || []).map(r => mapLostFound(r, req.session.userId, nombres)));
}));

router.get('/lost-found/:id', requireAuth, h(async (req, res) => {

    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');

    const { data, error } = await supabase.from('objetos_perdidos').select('*')
        .eq('id', req.params.id)
        .or(`estado.eq.aprobado,usuario_id.eq.${req.session.userId}`)
        .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Publicación no encontrada.' });
    if (
        reporteArchivado(data) &&
        data.usuario_id !== req.session?.userId
    ) {
        return res.status(404).json({
            error: 'La publicación ya no está disponible.'
        });
    }
    let nombres = new Map();
    if (data.usuario_id) {
        const { data: perfil } = await supabase.from('perfiles')
            .select('id, nombre').eq('id', data.usuario_id).maybeSingle();
        if (perfil) nombres.set(perfil.id, perfil.nombre);
    }

    res.json(mapLostFound(data, req.session.userId, nombres));
}));

router.post('/lost-found', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const showWhatsapp = Boolean(b.showWhatsapp);
    const phoneDigits = digits(b.phone);
    if (showWhatsapp && !telOk(phoneDigits)) {
        return bad(res, 'Ingresa un número de WhatsApp válido de 9 dígitos o desmarca la opción.');
    }

    const row = {
        usuario_id: req.session.userId,
        tipo: b.status,
        titulo: txt(b.title, 150),
        categoria: txt(b.category, 50),
        campus: txt(b.campus, 50),
        lugar_exacto: txt(b.location, 200),
        mapa_ubicacion_id: parseMapLocation(b.mapLocationId),
        fecha_hora: b.datetime,
        mostrar_whatsapp: showWhatsapp,
        telefono: showWhatsapp ? phoneDigits : null,
        url_foto: httpUrl(b.img),
        descripcion: txt(b.desc, 1000),
        contiene_documento: Boolean(b.hasSensitiveDoc),
        pregunta_verificacion: b.status === 'ENCONTRADO'
            ? (txt(b.verificationQuestion, 200) || null)
            : null,
        estado: 'pendiente'
    };
    if (!['PERDIDO', 'ENCONTRADO'].includes(row.tipo)) return bad(res, 'Tipo de reporte no válido.');
    if (!row.titulo || !row.lugar_exacto) return bad(res, 'Faltan campos obligatorios.');
    if (!row.fecha_hora || isNaN(Date.parse(row.fecha_hora))) return bad(res, 'Fecha no válida.');

    const custodia = parseCustody(row.tipo, b);
    if (custodia.error) return bad(res, custodia.error);
    row.tipo_custodia = custodia.tipo_custodia;
    row.punto_entrega = custodia.punto_entrega;

    if (b.imageData) {
        try {
            row.url_foto = await subirImagenObjeto(b.imageData);
        } catch (e) {
            if (e.message === 'IMG_FORMATO') return bad(res, 'La imagen debe ser JPG, PNG o WebP.');
            if (e.message === 'IMG_GRANDE') return bad(res, 'La imagen supera los 2 MB.');
            throw e;
        }
    }

    const { data, error } = await supabase.from('objetos_perdidos').insert(row).select().single();
    if (error) throw error;

    await asignarModerador(data).catch(console.error);
    const matches = await buscarYNotificarCoincidencias(data);
    res.status(201).json({
        ...mapLostFound(data, req.session.userId),
        matches
    });
}));

router.put('/lost-found/:id', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const b = req.body || {};

    const { data: actual, error: e0 } = await supabase.from('objetos_perdidos')
        .select('id, url_foto')
        .eq('id', req.params.id)
        .eq('usuario_id', req.session.userId)
        .maybeSingle();
    if (e0) throw e0;
    if (!actual) return res.status(404).json({ error: 'Publicación no encontrada.' });

    const showWhatsapp = Boolean(b.showWhatsapp);
    const phoneDigits = digits(b.phone);
    if (showWhatsapp && !telOk(phoneDigits)) {
        return bad(res, 'Ingresa un número de WhatsApp válido de 9 dígitos o desmarca la opción.');
    }

    let nuevaFoto = httpUrl(b.img);
    if (b.imageData) {
        try {
            nuevaFoto = await subirImagenObjeto(b.imageData);
        } catch (e) {
            if (e.message === 'IMG_FORMATO') return bad(res, 'La imagen debe ser JPG, PNG o WebP.');
            if (e.message === 'IMG_GRANDE') return bad(res, 'La imagen supera los 2 MB.');
            throw e;
        }
    }

    const row = {
        tipo: b.status,
        titulo: txt(b.title, 150),
        categoria: txt(b.category, 50),
        campus: txt(b.campus, 50),
        lugar_exacto: txt(b.location, 200),
        mapa_ubicacion_id: parseMapLocation(b.mapLocationId),
        fecha_hora: b.datetime,
        mostrar_whatsapp: showWhatsapp,
        telefono: showWhatsapp ? phoneDigits : null,
        url_foto: nuevaFoto,
        descripcion: txt(b.desc, 1000),
        pregunta_verificacion: b.status === 'ENCONTRADO'
            ? (txt(b.verificationQuestion, 200) || null)
            : null,
        contiene_documento: Boolean(b.hasSensitiveDoc),
        estado: 'pendiente'
    };
    if (!['PERDIDO', 'ENCONTRADO'].includes(row.tipo)) return bad(res, 'Tipo de reporte no válido.');
    if (!row.titulo || !row.lugar_exacto) return bad(res, 'Faltan campos obligatorios.');
    if (!row.fecha_hora || isNaN(Date.parse(row.fecha_hora))) return bad(res, 'Fecha no válida.');

    const custodia = parseCustody(row.tipo, b);
    if (custodia.error) return bad(res, custodia.error);
    row.tipo_custodia = custodia.tipo_custodia;
    row.punto_entrega = custodia.punto_entrega;

    const { data, error } = await supabase.from('objetos_perdidos').update(row)
        .eq('id', req.params.id).eq('usuario_id', req.session.userId)
        .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Publicación no encontrada.' });

    // Si cambió o se eliminó la foto anterior almacenada en Storage, limpiarla
    if (actual.url_foto && actual.url_foto !== nuevaFoto) {
        await eliminarImagenBucket(actual.url_foto, 'objetos-perdidos');
    }

    await asignarModerador(data).catch(console.error);
    res.json(mapLostFound(data, req.session.userId));
}));

router.delete('/lost-found/:id', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    let q = supabase.from('objetos_perdidos').delete().eq('id', req.params.id);
    if (!(await esAdmin(req.session.userId))) q = q.eq('usuario_id', req.session.userId);
    const { data, error } = await q.select('id, url_foto').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'No encontrado.' });

    if (data.url_foto) {
        await eliminarImagenBucket(data.url_foto, 'objetos-perdidos');
    }
    res.json({ ok: true });
}));

// Autor o admin: marca un reporte como resuelto (recuperado / devuelto)
router.patch('/lost-found/:id/resolver', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');

    const { data: actual, error: e1 } = await supabase
        .from('objetos_perdidos')
        .select('id, usuario_id, tipo, titulo, lugar_exacto, estado_resolucion')
        .eq('id', req.params.id)
        .maybeSingle();

    if (e1) throw e1;
    if (!actual) return res.status(404).json({ error: 'Reporte no encontrado.' });

    const admin = await esAdmin(req.session.userId);
    if (actual.usuario_id !== req.session.userId && !admin) {
        return res.status(403).json({ error: 'Solo el autor o un administrador puede cerrar este caso.' });
    }
    if (actual.estado_resolucion === 'RESUELTO') {
        return bad(res, 'Este reporte ya figura como resuelto.');
    }

    const { data, error } = await supabase
        .from('objetos_perdidos')
        .update({
            estado_resolucion: 'RESUELTO',
            resuelto_en: new Date().toISOString()
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (error) throw error;

    // Si un administrador cierra el reporte de un estudiante, notificar al dueño
    if (actual.usuario_id !== req.session.userId) {
        await notificar([actual.usuario_id], {
            tipo: 'objeto_encontrado',
            titulo: actual.tipo === 'PERDIDO'
                ? '¡Tu objeto fue marcado como recuperado!'
                : '¡Tu reporte fue marcado como devuelto!',
            detalle: `${actual.titulo} · ${actual.lugar_exacto || ''}`,
            enlace: 'index.html'
        });
    }

    res.json(mapLostFound(data, req.session.userId));
}));

// Autor o admin: vuelve a marcar un reporte cerrado como activo
router.patch('/lost-found/:id/reabrir', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');

    const { data: actual, error: e1 } = await supabase
        .from('objetos_perdidos')
        .select('id, usuario_id')
        .eq('id', req.params.id)
        .maybeSingle();

    if (e1) throw e1;
    if (!actual) return res.status(404).json({ error: 'Reporte no encontrado.' });

    const admin = await esAdmin(req.session.userId);
    if (actual.usuario_id !== req.session.userId && !admin) {
        return res.status(403).json({ error: 'No tienes permiso para reabrir este caso.' });
    }

    const { data, error } = await supabase
        .from('objetos_perdidos')
        .update({
            estado_resolucion: 'ACTIVO',
            resuelto_en: null,
            expira_en: new Date(Date.now() + DIAS_REPORTE * MS_DIA).toISOString()
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (error) throw error;
    res.json(mapLostFound(data, req.session.userId));
}));
// Renovar un reporte vencido por otros 60 días.
router.patch('/lost-found/:id/renovar', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
        return bad(res, 'ID no válido.');
    }

    const ahora = new Date();
    const nuevoVencimiento = new Date(
        ahora.getTime() + DIAS_REPORTE * MS_DIA
    ).toISOString();

    const { data, error } = await supabase
        .from('objetos_perdidos')
        .update({ expira_en: nuevoVencimiento })
        .eq('id', req.params.id)
        .eq('usuario_id', req.session.userId)
        .eq('estado_resolucion', 'ACTIVO')
        .lte('expira_en', ahora.toISOString())
        .select()
        .maybeSingle();

    if (error) throw error;

    if (!data) {
        return res.status(409).json({
            error: 'Solo puedes renovar un reporte propio, activo y vencido.'
        });
    }

    res.json(mapLostFound(data, req.session.userId));
}));
// Abrir o recuperar chat directo con el autor de la publicación
router.post('/lost-found/:id/contactar', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const solicitanteId = req.session.userId;

    const { data: objeto, error: e1 } = await supabase
        .from('objetos_perdidos')
        .select('id, usuario_id, titulo, estado_resolucion, expira_en')
        .eq('estado', 'aprobado')
        .eq('id', req.params.id)
        .maybeSingle();

    if (e1) throw e1;
    if (!objeto) return res.status(404).json({ error: 'Publicación no encontrada.' });
    if (objeto.estado_resolucion === 'RESUELTO') {

        return bad(res, 'Este caso ya fue cerrado.');
    }
    if (reporteArchivado(objeto)) {
        return bad(res, 'Este reporte venció y ya no admite nuevos contactos.');
    }
    if (objeto.usuario_id === solicitanteId) {
        return bad(res, 'Esta publicación te pertenece.');
    }

    const { data: conversacionId, error: e2 } = await supabase.rpc(
        'obtener_o_crear_chat_directo',
        {
            p_solicitante: solicitanteId,
            p_destinatario: objeto.usuario_id
        }
    );

    if (e2) throw e2;
    res.json({ ok: true, conversacionId });
}));

router.post('/lost-found/:id/reclamar', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const solicitanteId = req.session.userId;
    const respuesta = txt(req.body?.answer, 300);

    if (respuesta.length < 3) {
        return bad(res, 'Escribe una respuesta o seña de verificación válida.');
    }

    const { data: objeto, error: e1 } = await supabase
        .from('objetos_perdidos')
        .select('id, usuario_id, tipo, titulo, estado_resolucion, pregunta_verificacion, expira_en')
        .eq('estado', 'aprobado')
        .eq('id', req.params.id)
        .maybeSingle();

    if (e1) throw e1;
    if (!objeto) return res.status(404).json({ error: 'Publicación no encontrada.' });
    if (objeto.tipo !== 'ENCONTRADO') {
        return bad(res, 'Solo puedes reclamar objetos reportados como encontrados.');
    }
    if (objeto.estado_resolucion === 'RESUELTO') {
        return bad(res, 'Este objeto ya fue marcado como devuelto.');
    }
    if (reporteArchivado(objeto)) {
        return bad(res, 'Este objeto ya fue archivado.');
    }
    if (objeto.usuario_id === solicitanteId) {
        return bad(res, 'No puedes reclamar tu propia publicación.');
    }

    // Registrar reclamo (1 por estudiante y objeto para evitar intentos masivos)
    const { error: e2 } = await supabase
        .from('reclamos_objetos')
        .insert({
            objeto_id: objeto.id,
            solicitante_id: solicitanteId,
            respuesta
        });

    if (e2) {
        if (e2.code === '23505') {
            return res.status(409).json({
                error: 'Ya enviaste una solicitud de reclamo por este objeto. Revisa tu chat en Cuenta.'
            });
        }
        throw e2;
    }

    // Abrir o recuperar chat directo con quien encontró el objeto
    const { data: conversacionId, error: e3 } = await supabase.rpc(
        'obtener_o_crear_chat_directo',
        {
            p_solicitante: solicitanteId,
            p_destinatario: objeto.usuario_id
        }
    );
    if (e3) throw e3;

    // Enviar automáticamente la respuesta de verificación como mensaje en el chat
    const textoMensaje = objeto.pregunta_verificacion
        ? `🔎 Solicitud de reclamo por "${objeto.titulo}"\n• Pregunta: ${objeto.pregunta_verificacion}\n• Respuesta: ${respuesta}`
        : `🔎 Solicitud de reclamo por "${objeto.titulo}"\n• Seña de verificación: ${respuesta}`;

    const { error: e4 } = await supabase
        .from('mensajes')
        .insert({
            conversacion_id: conversacionId,
            remitente_id: solicitanteId,
            contenido: textoMensaje
        });
    if (e4) throw e4;

    // Notificar en la campanita al estudiante que encontró el objeto
    await notificar([objeto.usuario_id], {
        tipo: 'objeto_encontrado',
        titulo: 'Alguien reclama un objeto que encontraste',
        detalle: `${objeto.titulo}: "${respuesta}"`,
        enlace: `cuenta.html?chat=${conversacionId}`
    });

    res.status(201).json({ ok: true, conversacionId });
}));

// =====================================================
// TUTORES
// =====================================================
router.get('/tutors', requireAuth, h(async (req, res) => {
    const { data, error } = await supabase.from('tutores').select('*')
        .eq('estado', 'aprobado').order('creado_en', { ascending: false });
    if (error) throw error;
    res.json(data.map(r => mapTutor(r, req.session.userId)));
}));

router.post('/tutors', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const niveles = limpiarNiveles(b.niveles);
    const cursos = nombresDe(niveles);
    const row = {
        usuario_id: req.session.userId,
        nombre_completo: txt(b.name, 120),
        carrera: txt(b.career, 100),
        semestre: txt(b.semester, 50),
        campus: txt(b.faculty, 50),
        cursos,
        modalidad: txt(b.modality, 50),
        precio: txt(b.price, 80),
        telefono: digits(b.phone),
        bio: txt(b.bio, 1000) || 'Estudiante tutor dispuesto a ayudar en cursos clave.',
        niveles,
        estado: estadoInicial()
    };
    if (!row.nombre_completo || !row.carrera || !row.cursos) return bad(res, 'Faltan campos obligatorios.');
    if (!telOk(row.telefono)) return bad(res, 'El teléfono debe tener 9 dígitos.');

    const { data, error } = await supabase.from('tutores').insert(row).select().single();
    if (error) throw error;
    res.status(201).json(mapTutor(data, req.session.userId));
}));

router.put('/tutors/:id', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const b = req.body || {};
    const niveles = limpiarNiveles(b.niveles);
    const cursos = nombresDe(niveles);
    const row = {
        nombre_completo: txt(b.name, 120), carrera: txt(b.career, 100),
        semestre: txt(b.semester, 50), campus: txt(b.faculty, 50), cursos,
        modalidad: txt(b.modality, 50), precio: txt(b.price, 80),
        telefono: digits(b.phone),
        niveles,
        bio: txt(b.bio, 1000) || 'Estudiante tutor dispuesto a ayudar en cursos clave.'

    };
    if (!row.nombre_completo || !row.carrera || !row.cursos) return bad(res, 'Faltan campos obligatorios.');
    if (!telOk(row.telefono)) return bad(res, 'El teléfono debe tener 9 dígitos.');

    const { data, error } = await supabase.from('tutores').update(row)
        .eq('id', req.params.id).eq('usuario_id', req.session.userId)
        .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Publicación no encontrada.' });
    res.json(mapTutor(data, req.session.userId));
}));

router.get('/catalogo', (req, res) => res.json(catalogoPublico));

router.post('/tutors/recomendar', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const prio = codigosValidos(b.prioritarios, 3);
    const sec = codigosValidos(b.secundarios, 5).filter(c => !prio.includes(c));
    if (!prio.length) return bad(res, 'Elige al menos un tema prioritario.');

    const { data, error } = await supabase.from('tutores').select('*').eq('estado', 'aprobado');
    if (error) throw error;

    const resultados = data
        .map(t => { const r = puntuar(t.niveles || {}, prio, sec); return r && { tutor: mapTutor(t, req.session.userId), ...r }; })
        .filter(Boolean)
        .sort((a, b) => b.puntaje - a.puntaje || b.cubiertos - a.cubiertos)
        .slice(0, 10);
    res.json(resultados);
}));

router.delete('/tutors/:id', requireAuth, borrarPublicacion('tutores'));


// Anuncios: el admin borra cualquiera; el delegado solo los suyos
router.delete('/announcements/:id', requirePublicador, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    let q = supabase.from('notificaciones').delete().eq('id', req.params.id);
    if (req.rol !== 'admin') q = q.eq('admin_id', req.session.userId);
    const { data, error } = await q.select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Anuncio no encontrado.' });
    res.json({ ok: true });
}));

// =====================================================
// ASESORÍAS (solicitudes de alumnos que buscan tutor)
// =====================================================
async function tutorAprobado(uid) {
    const { data, error } = await supabase.from('tutores').select('id,cursos,niveles').eq('usuario_id', uid).eq('estado', 'aprobado').limit(1);
    if (error) throw error;
    return data?.[0] || null;
}
router.get('/asesorias', requireAuth, h(async (req, res) => {
    const uid = req.session.userId;
    const tutor = await tutorAprobado(uid);
    let q = supabase.from('asesorias').select('id,usuario_id,curso_tema,nombre_facultad,detalles,estado,creado_en,atendida_en,atendida_por').order('creado_en', { ascending: false }).limit(200);
    q = tutor ? q.or(`estado.eq.aprobado,usuario_id.eq.${uid}`) : q.eq('usuario_id', uid);
    const { data, error } = await q;
    if (error) throw error;
    const normalize = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const courses = tutor ? String(tutor.cursos || '').split(',').map(normalize).filter(Boolean) : [];
    res.json({ esTutor: !!tutor, limite: 200, solicitudes: (data || []).map(r => ({ id: r.id, course: r.curso_tema, details: r.detalles, studentInfo: r.usuario_id === uid ? r.nombre_facultad : undefined, mine: r.usuario_id === uid, estado: r.estado, atendida: !!r.atendida_en, atendidaPorMi: r.atendida_por === uid, compatible: courses.some(c => normalize(r.curso_tema).includes(c) || (normalize(r.curso_tema).length > 2 && c.includes(normalize(r.curso_tema)))) })) });
}));

router.post('/asesorias/:id/contactar', requireAuth, h(async (req, res) => {
    const uid = req.session.userId, id = req.params.id;
    if (!UUID_RE.test(id)) return bad(res, 'ID no válido.');
    if (!await tutorAprobado(uid)) return res.status(403).json({ error: 'Solo tutores aprobados.' });
    const { data, error } = await supabase.from('asesorias').select('usuario_id').eq('id', id).eq('estado', 'aprobado').maybeSingle();
    if (error) throw error;
    if (!data || data.usuario_id === uid) return bad(res, 'Solicitud no disponible.');
    const { data: conversacionId, error: e } = await supabase.rpc('obtener_o_crear_chat_directo', { p_solicitante: uid, p_destinatario: data.usuario_id });
    if (e) throw e;
    res.json({ conversacionId });
}));
// Marcar (o deshacer) una solicitud como atendida; solo tutores aprobados
router.post('/asesorias/:id/atender', requireAuth, h(async (req, res) => {
    const uid = req.session.userId, id = req.params.id;
    if (!UUID_RE.test(id)) return bad(res, 'ID no válido.');
    if (!await tutorAprobado(uid)) return res.status(403).json({ error: 'Solo tutores aprobados.' });
    const deshacer = req.body?.atendida === false;
    let q = supabase.from('asesorias')
        .update(deshacer ? { atendida_en: null, atendida_por: null } : { atendida_en: new Date().toISOString(), atendida_por: uid })
        .eq('id', id).eq('estado', 'aprobado').neq('usuario_id', uid);
    q = deshacer ? q.eq('atendida_por', uid) : q.is('atendida_en', null);
    const { data, error } = await q.select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'La solicitud ya fue atendida o no está disponible.' });
    res.json({ ok: true });
}));

// Métricas del trabajo de tutoría: pendientes, atendidas, tiempo medio de atención y atendidas por mes
router.get('/tutorias/metricas', requireAuth, h(async (req, res) => {
    const uid = req.session.userId, LIMA = 5 * 3600000;
    const { data, error } = await supabase.from('asesorias').select('creado_en,atendida_en,atendida_por').eq('estado', 'aprobado').limit(5000);
    if (error) throw error;
    const atendidas = data.filter(r => r.atendida_en);
    const mias = atendidas.filter(r => r.atendida_por === uid);
    const media = a => a.length ? Math.round(a.reduce((t, r) => t + Math.max(0, Date.parse(r.atendida_en) - Date.parse(r.creado_en)), 0) / a.length / 360000) / 10 : null; // horas, 1 decimal
    const hoy = new Date(Date.now() - LIMA);
    const meses = Array.from({ length: 6 }, (_, i) => {
        const d = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth() - 5 + i, 1));
        const k = d.toISOString().slice(0, 7);
        return { mes: d.toLocaleDateString('es-PE', { month: 'short', timeZone: 'UTC' }), cantidad: atendidas.filter(r => new Date(Date.parse(r.atendida_en) - LIMA).toISOString().slice(0, 7) === k).length };
    });
    res.set('Cache-Control', 'no-store');
    res.json({ pendientes: data.length - atendidas.length, atendidas: atendidas.length, mias: mias.length, horasMedia: media(atendidas), horasMediaMias: media(mias), meses });
}));

router.post('/asesorias', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const row = {
        usuario_id: req.session.userId,
        curso_tema: txt(b.course, 150),
        nombre_facultad: txt(b.studentInfo, 150),
        telefono: digits(b.phone),
        detalles: txt(b.details, 1000),
        estado: estadoInicial()
    };
    if (!row.curso_tema || !row.nombre_facultad) return bad(res, 'Faltan campos obligatorios.');
    if (!telOk(row.telefono)) return bad(res, 'El teléfono debe tener 9 dígitos.');

    const { error } = await supabase.from('asesorias').insert(row);
    if (error) throw error;
    res.status(201).json({ ok: true });
}));

// =====================================================
// PUNTO HUECO
// =====================================================
router.get('/huecos', requireAuth, h(async (req, res) => {
    const { data, error } = await supabase.from('punto_hueco').select('*')
        .eq('estado', 'aprobado').order('creado_en', { ascending: false });
    if (error) throw error;

    // Huecos a los que ya se unió este usuario
    let unidos = new Set();
    if (req.session.userId) {
        const { data: mios, error: e2 } = await supabase.from('hueco_participantes')
            .select('hueco_id').eq('usuario_id', req.session.userId);
        if (e2) throw e2;
        unidos = new Set(mios.map(m => m.hueco_id));
    }
    res.json(data.filter(r => { const schedule = parseSchedule(r.horario); return !schedule || Date.parse(schedule.end) > Date.now(); }).map(r => mapHueco(r, req.session.userId, unidos.has(r.id))));
}));

router.post('/huecos', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const aforo = Math.min(30, Math.max(2, parseInt(b.capacity, 10) || 6));
    let schedules; try { schedules = buildScheduleSeries(b.start, b.end, b.repeat, b.occurrences); } catch (e) { return bad(res, e.message); }
    const row = {
        usuario_id: req.session.userId,
        titulo: txt(b.title, 150),
        categoria: txt(b.category, 50),
        campus: txt(b.campus, 50),
        lugar_exacto: txt(b.location, 200),
        horario: schedules[0],
        aforo,
        organizador: txt(b.organizer, 120),
        telefono: digits(b.phone),
        descripcion: txt(b.desc, 1000) || 'Reunión libre de hora libre en el campus.',
        estado: estadoInicial()
    };
    if (!row.titulo || !row.lugar_exacto || !row.horario || !row.organizador) return bad(res, 'Faltan campos obligatorios.');
    if (!telOk(row.telefono)) return bad(res, 'El teléfono debe tener 9 dígitos.');

    const { data, error } = await supabase.from('punto_hueco').insert(schedules.map(horario => ({ ...row, horario }))).select();
    if (error) throw error;
    res.status(201).json({ ...mapHueco(data[0], req.session.userId), createdCount: data.length });
}));

router.put('/huecos/:id', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const b = req.body || {};
    let schedules; try { schedules = buildScheduleSeries(b.start, b.end, 'none', 1); } catch (e) { return bad(res, e.message); }
    const row = {
        titulo: txt(b.title, 150), categoria: txt(b.category, 50), campus: txt(b.campus, 50),
        lugar_exacto: txt(b.location, 200), horario: schedules[0],
        aforo: Math.min(30, Math.max(2, parseInt(b.capacity, 10) || 6)),
        organizador: txt(b.organizer, 120), telefono: digits(b.phone),
        descripcion: txt(b.desc, 1000) || 'Reunión libre de hora libre en el campus.'
    };
    if (!row.titulo || !row.lugar_exacto || !row.horario || !row.organizador) return bad(res, 'Faltan campos obligatorios.');
    if (!telOk(row.telefono)) return bad(res, 'El teléfono debe tener 9 dígitos.');

    // No permitir un aforo menor que las personas ya unidas
    const { data: actual, error: e1 } = await supabase.from('punto_hueco').select('unidos')
        .eq('id', req.params.id).eq('usuario_id', req.session.userId).maybeSingle();
    if (e1) throw e1;
    if (!actual) return res.status(404).json({ error: 'Publicación no encontrada.' });
    if (row.aforo < actual.unidos) return bad(res, `Ya hay ${actual.unidos} personas unidas; el aforo no puede ser menor.`);

    const { data, error } = await supabase.from('punto_hueco').update(row)
        .eq('id', req.params.id).eq('usuario_id', req.session.userId)
        .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Publicación no encontrada.' });
    res.json(mapHueco(data, req.session.userId));
}));

router.delete('/huecos/:id', requireAuth, borrarPublicacion('punto_hueco'));

// Unirse: una sola vez por usuario y sin pasarse del aforo (todo lo hace la función SQL)
router.post('/huecos/:id/join', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const userId = req.session.userId;
    const { data: event, error: eventError } = await supabase.from('punto_hueco').select('horario,estado').eq('id', req.params.id).maybeSingle();
    if (eventError) throw eventError;
    if (!event || event.estado !== 'aprobado') return res.status(404).json({ error: 'Actividad no disponible.' });
    const schedule = parseSchedule(event.horario);
    if (!schedule || Date.parse(schedule.end) <= Date.now()) return res.status(409).json({ error: 'La actividad terminó o necesita actualizar sus fechas.' });
    const { data, error } = await supabase.rpc('unirse_punto_hueco', {
        p_id: req.params.id,
        p_usuario: userId
    });

    if (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'Ya te uniste a este Punto Hueco.' });
        if (error.code === '23503') return res.status(404).json({ error: 'El Punto Hueco no existe.' });
        if ((error.message || '').includes('AFORO_LLENO')) return res.status(409).json({ error: 'El aforo está lleno.' });
        throw error;
    }
    if (!data || data.length === 0) return res.status(409).json({ error: 'No se pudo unir al Punto Hueco.' });
    res.json(mapHueco(data[0], userId, true));
}));

/* =====================================================
   OBTENER CHAT GRUPAL DE PUNTO HUECO
===================================================== */

router.get('/huecos/:id/conversacion', requireAuth, h(async (req, res) => {

    const huecoId = req.params.id;
    const usuarioId = req.session.userId;

    if (!UUID_RE.test(huecoId)) {
        return bad(res, 'Identificador de Punto Hueco no válido.');
    }

    // Buscar la conversación vinculada al encuentro
    const { data: conversacion, error: e1 } = await supabase
        .from('conversaciones')
        .select('id, titulo, tipo')
        .eq('punto_hueco_id', huecoId)
        .eq('tipo', 'grupo')
        .maybeSingle();

    if (e1) throw e1;

    if (!conversacion) {
        return res.status(404).json({
            error: 'Este Punto Hueco todavía no tiene una conversación.'
        });
    }

    // Comprobar que el usuario pertenece al grupo
    const { data: participacion, error: e2 } = await supabase
        .from('conversacion_participantes')
        .select('usuario_id')
        .eq('conversacion_id', conversacion.id)
        .eq('usuario_id', usuarioId)
        .eq('activo', true)
        .maybeSingle();

    if (e2) throw e2;

    if (!participacion) {
        return res.status(403).json({
            error: 'Debes unirte al Punto Hueco para acceder a su chat.'
        });
    }

    res.json({

        conversacionId: conversacion.id,

        titulo: conversacion.titulo,

        tipo: conversacion.tipo

    });

}));

// Obtener participantes de un Punto Hueco (Para el modal del creador)

router.get('/huecos/:id/participantes', requireAuth, h(async (req, res) => {

    if (!UUID_RE.test(req.params.id)) {
        return bad(res, 'ID no válido.');
    }

    // Comprobar quién organizó el encuentro
    const { data: hueco, error: e1 } = await supabase
        .from('punto_hueco')
        .select('usuario_id')
        .eq('id', req.params.id)
        .maybeSingle();

    if (e1) throw e1;

    if (!hueco) {
        return res.status(404).json({
            error: 'Punto Hueco no encontrado.'
        });
    }

    const administrador = await esAdmin(req.session.userId);

    if (hueco.usuario_id !== req.session.userId && !administrador) {
        const { data: member, error: memberError } = await supabase.from('hueco_participantes').select('usuario_id').eq('hueco_id', req.params.id).eq('usuario_id', req.session.userId).maybeSingle();
        if (memberError) throw memberError;
        if (!member) return res.status(403).json({ error: 'Debes pertenecer a la actividad.' });
    }

    const { data, error } = await supabase
        .from('hueco_participantes')
        .select(`
            usuario_id,
            perfiles ( nombre )
        `)
        .eq('hueco_id', req.params.id);

    if (error) throw error;

    const participantes = (data || []).filter(p => p.usuario_id !== hueco.usuario_id).map(p => ({
        id: p.usuario_id, nombre: p.perfiles?.nombre || 'Usuario UNSA', carrera: 'Participante'
    }));
    const { data: owner, error: ownerError } = await supabase.from('perfiles').select('nombre').eq('id', hueco.usuario_id).maybeSingle();
    if (ownerError) throw ownerError;
    participantes.unshift({ id: hueco.usuario_id, nombre: owner?.nombre || 'Usuario UNSA', carrera: 'Organizador' });

    res.json(participantes);

}));


// =====================================================
// NOTIFICACIONES / AVISOS
// =====================================================
router.get('/announcements', requireAuth, h(async (req, res) => {
    const { data, error } = await supabase.from('notificaciones').select('*')
        .order('creado_en', { ascending: false });
    if (error) throw error;

    // Nombres de quienes publicaron
    const ids = [...new Set(data.map(r => r.admin_id).filter(Boolean))];
    let nombres = new Map();
    if (ids.length) {
        const { data: perfiles, error: e2 } = await supabase.from('perfiles')
            .select('id, nombre').in('id', ids);
        if (e2) throw e2;
        nombres = new Map(perfiles.map(p => [p.id, p.nombre]));
    }
    res.json(data.map(r => mapAnn(r, nombres, req.session.userId)));
}));

router.post('/announcements', requirePublicador, h(async (req, res) => {
    const b = req.body || {};
    const row = {
        admin_id: req.session.userId,
        titulo: txt(b.title, 150),
        categoria: txt(b.category, 50),
        urgencia: txt(b.urgency, 20),
        campus_afectado: txt(b.campus, 80),
        contenido: txt(b.content, 2000),
        fecha_evento: null,
        imagen_url: null
    };
    if (!row.titulo || !row.contenido) return bad(res, 'Faltan campos obligatorios.');
    if (!['URGENTE', 'INFO', 'EVENTO'].includes(row.urgencia)) return bad(res, 'Urgencia no válida.');
    if (!['Huelgas', 'Feriados', 'Biblioteca', 'Tramites'].includes(row.categoria)) return bad(res, 'Categoría no válida.');

    if (b.eventAt) {
        if (isNaN(Date.parse(b.eventAt))) return bad(res, 'Fecha del evento no válida.');
        row.fecha_evento = new Date(b.eventAt).toISOString();
    }

    try {
        row.imagen_url = await subirImagenAnuncio(b.image);
    } catch (e) {
        if (e.message === 'IMG_FORMATO') return bad(res, 'La imagen debe ser JPG, PNG o WebP.');
        if (e.message === 'IMG_GRANDE') return bad(res, 'La imagen supera los 2 MB.');
        throw e;
    }

    const { data, error } = await supabase.from('notificaciones').insert(row).select().single();
    if (error) throw error;
    // Anuncio urgente: avisar a todos los usuarios por la campanita
    if (row.urgencia === 'URGENTE') {
        const { data: todos } = await supabase.from('perfiles').select('id').neq('id', req.session.userId);
        await notificar((todos || []).map(p => p.id), {
            tipo: 'anuncio_urgente',
            titulo: '🚨 ' + row.titulo,
            detalle: row.contenido,
            enlace: 'notificaciones.html'
        });
    }
    const { data: perfil } = await supabase.from('perfiles').select('nombre')
        .eq('id', req.session.userId).maybeSingle();
    const nombres = new Map([[req.session.userId, perfil && perfil.nombre]]);
    res.status(201).json(mapAnn(data, nombres, req.session.userId));
}));

// =====================================================
// MIS NOTIFICACIONES (campanita)
// =====================================================
router.get('/mis-notificaciones', requireAuth, h(async (req, res) => {
    const uid = req.session.userId;
    const { data, error } = await supabase.from('notificaciones_usuario').select('*')
        .eq('usuario_id', uid).order('creado_en', { ascending: false }).limit(40);
    if (error) throw error;

    const { count, error: e2 } = await supabase.from('notificaciones_usuario')
        .select('id', { count: 'exact', head: true })
        .eq('usuario_id', uid).eq('leida', false);
    if (e2) throw e2;

    res.json({ items: data.map(mapNotif), noLeidas: count || 0 });
}));

router.post('/mis-notificaciones/leer-todas', requireAuth, h(async (req, res) => {
    const { error } = await supabase.from('notificaciones_usuario').update({ leida: true })
        .eq('usuario_id', req.session.userId).eq('leida', false);
    if (error) throw error;
    res.json({ ok: true });
}));

router.post('/mis-notificaciones/:id/leer', requireAuth, h(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) return bad(res, 'ID no válido.');
    const { error } = await supabase.from('notificaciones_usuario').update({ leida: true })
        .eq('id', req.params.id).eq('usuario_id', req.session.userId);
    if (error) throw error;
    res.json({ ok: true });
}));

// =====================================================
// MODERACIÓN (solo admin) — útil si AUTO_APROBAR=false
// =====================================================
const TABLAS_MODERABLES = ['tutores', 'punto_hueco', 'objetos_perdidos', 'asesorias'];

router.get('/admin/pendientes/:tabla', requireModeracion, h(async (req, res) => {
    if (!TABLAS_MODERABLES.includes(req.params.tabla)) return bad(res, 'Tabla no válida.');
    let query = supabase.from(req.params.tabla).select('*').eq('estado', 'pendiente');
    if (req.rol === 'moderador') query = query.eq('moderador_id', req.session.userId);
    const { data, error } = await query;
    if (error) throw error;
    res.json(data);
}));

router.patch('/admin/:tabla/:id/estado', requireModeracion, h(async (req, res) => {
    const { tabla, id } = req.params;
    const { estado } = req.body || {};
    if (!TABLAS_MODERABLES.includes(tabla)) return bad(res, 'Tabla no válida.');
    if (!['aprobado', 'rechazado'].includes(estado)) return bad(res, 'Estado no válido.');
    if (!UUID_RE.test(id)) return bad(res, 'ID no válido.');
    let query = supabase.from(tabla).update({ estado }).eq('id', id).eq('estado', 'pendiente');
    if (tabla === 'objetos_perdidos') query = query.neq('usuario_id', req.session.userId);
    if (req.rol === 'moderador') query = query.eq('moderador_id', req.session.userId);
    const { data, error } = await query.select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'Ya fue revisado o no puedes moderar tu propia publicación.' });
    if (tabla === 'objetos_perdidos') {
        await notificar([data.usuario_id], {
            tipo: 'objeto',
            titulo: `Tu publicación fue ${estado === 'aprobado' ? 'aprobada' : 'rechazada'}`,
            detalle: data.titulo,
            enlace: estado === 'aprobado' ? `index.html?item=${data.id}` : 'cuenta.html'
        });
        if (estado === 'aprobado') await buscarYNotificarCoincidencias(data);
    }
    res.json({ ok: true });
}));


/* =====================================================
   MENSAJERIA PRIVADA
===================================================== */

// Comprobar que el usuario pertenece al chat
async function verificarParticipante(conversacionId, usuarioId) {

    const { data, error } = await supabase
        .from('conversacion_participantes')
        .select('conversacion_id, usuario_id, rol, ultimo_leido_en')
        .eq('conversacion_id', conversacionId)
        .eq('usuario_id', usuarioId)
        .eq('activo', true)
        .maybeSingle();

    if (error) throw error;

    return data;
}

/* =====================================================
   CREAR O RECUPERAR CONVERSACION PRIVADA
===================================================== */

router.post('/conversaciones/directas', requireAuth, h(async (req, res) => {

    const solicitanteId = req.session.userId;

    const destinatarioId = txt(
        req.body?.destinatarioId,
        36
    );

    if (!UUID_RE.test(destinatarioId)) {
        return bad(res, 'Identificador de estudiante no válido.');
    }

    if (solicitanteId === destinatarioId) {
        return bad(res, 'No puedes iniciar una conversación contigo mismo.');
    }

    // Crear o recuperar una conversación existente.
    // La función SQL garantiza que no se duplique la pareja.
    const { data, error } = await supabase.rpc(
        'obtener_o_crear_chat_directo',
        {
            p_solicitante: solicitanteId,
            p_destinatario: destinatarioId
        }
    );

    if (error) {

        if ((error.message || '').includes('USUARIO_NO_EXISTE')) {
            return res.status(404).json({
                error: 'El estudiante seleccionado no existe.'
            });
        }

        if ((error.message || '').includes('NO_PUEDES_CONVERSAR')) {
            return bad(res, 'No puedes conversar contigo mismo.');
        }

        throw error;
    }

    res.status(200).json({
        ok: true,
        conversacionId: data,
        mensaje: 'Conversación disponible.'
    });

}));

/* =====================================================
   LISTAR CONVERSACIONES DEL USUARIO
===================================================== */

router.get('/conversaciones', requireAuth, h(async (req, res) => {

    const usuarioId = req.session.userId;

    // Buscar las conversaciones donde participa el usuario
    const { data: propias, error: e1 } = await supabase
        .from('conversacion_participantes')
        .select('conversacion_id, rol, ultimo_leido_en')
        .eq('usuario_id', usuarioId)
        .eq('activo', true);

    if (e1) throw e1;

    if (!propias || propias.length === 0) {
        return res.json({ conversaciones: [] });
    }

    const ids = propias.map(p => p.conversacion_id);

    // Consultar las conversaciones
    const { data: conversaciones, error: e2 } = await supabase
        .from('conversaciones')
        .select('id, tipo, titulo, creado_en, actualizado_en')
        .in('id', ids)
        .order('actualizado_en', { ascending: false });

    if (e2) throw e2;

    // Consultar participantes de esas conversaciones
    const { data: participantes, error: e3 } = await supabase
        .from('conversacion_participantes')
        .select('conversacion_id, usuario_id, rol')
        .in('conversacion_id', ids)
        .eq('activo', true);

    if (e3) throw e3;

    // Consultar nombres de los participantes
    const usuarioIds = [
        ...new Set((participantes || []).map(p => p.usuario_id))
    ];

    const { data: perfiles, error: e4 } = await supabase
        .from('perfiles')
        .select('id, nombre, rol')
        .in('id', usuarioIds);

    if (e4) throw e4;

    const perfilMap = new Map(
        (perfiles || []).map(p => [p.id, p])
    );

    const propiaMap = new Map(
        propias.map(p => [p.conversacion_id, p])
    );

    const resultado = conversaciones.map(conv => {

        const miembros = participantes
            .filter(p => p.conversacion_id === conv.id)
            .map(p => {

                const perfil = perfilMap.get(p.usuario_id);

                return {
                    id: p.usuario_id,
                    nombre: perfil?.nombre || 'Usuario UNSA',
                    rol: perfil?.rol || 'estudiante',
                    esMiCuenta: p.usuario_id === usuarioId,
                    rolEnChat: p.rol
                };

            });

        const otroUsuario = miembros.find(
            p => p.id !== usuarioId
        );

        const miParticipacion = propiaMap.get(conv.id);

        return {

            id: conv.id,

            tipo: conv.tipo,

            titulo: conv.tipo === 'directa'
                ? otroUsuario?.nombre || 'Conversación privada'
                : conv.titulo || 'Grupo de estudiantes',

            actualizadoEn: conv.actualizado_en,

            ultimoLeidoEn: miParticipacion?.ultimo_leido_en || null,

            participantes: miembros

        };

    });

    res.json({
        conversaciones: resultado
    });

}));

/* =====================================================
   OBTENER MENSAJES DE UNA CONVERSACION
===================================================== */

router.get('/conversaciones/:id/mensajes', requireAuth, h(async (req, res) => {

    const conversacionId = req.params.id;
    const usuarioId = req.session.userId;

    if (!UUID_RE.test(conversacionId)) {
        return bad(res, 'Identificador de conversación no válido.');
    }

    // Comprobar participación
    const participacion = await verificarParticipante(
        conversacionId,
        usuarioId
    );

    if (!participacion) {
        return res.status(403).json({
            error: 'No tienes acceso a esta conversación.'
        });
    }

    // Paginación
    const limite = Math.min(
        50,
        Math.max(1, parseInt(req.query.limit, 10) || 30)
    );

    let consulta = supabase
        .from('mensajes')
        .select('id, remitente_id, contenido, creado_en, editado_en, eliminado_en')
        .eq('conversacion_id', conversacionId)
        .order('creado_en', { ascending: false })
        .limit(limite);

    // Permitir cargar mensajes anteriores
    if (req.query.before) {

        const fecha = new Date(req.query.before);

        if (Number.isNaN(fecha.getTime())) {
            return bad(res, 'Fecha de paginación no válida.');
        }

        consulta = consulta.lt(
            'creado_en',
            fecha.toISOString()
        );

    }

    const { data, error } = await consulta;

    if (error) throw error;

    // Registrar última lectura
    const { error: e2 } = await supabase
        .from('conversacion_participantes')
        .update({
            ultimo_leido_en: new Date().toISOString()
        })
        .eq('conversacion_id', conversacionId)
        .eq('usuario_id', usuarioId)
        .eq('activo', true);

    if (e2) throw e2;
    // Al abrir el chat, sus avisos de mensaje quedan leídos
    await supabase.from('notificaciones_usuario').update({ leida: true })
        .eq('usuario_id', usuarioId).eq('tipo', 'mensaje')
        .eq('enlace', `cuenta.html?chat=${conversacionId}`);
    const senderIds = [...new Set((data || []).map(m => m.remitente_id).filter(Boolean))];
    let nombres = new Map();
    if (senderIds.length) {
        const { data: profiles, error: profileError } = await supabase.from('perfiles').select('id,nombre').in('id', senderIds);
        if (profileError) throw profileError;
        nombres = new Map((profiles || []).map(p => [p.id, p.nombre]));
    }
    // Entregar mensajes en orden cronológico
    const mensajes = (data || [])
        .reverse()
        .map(m => ({

            id: m.id,

            remitenteId: m.remitente_id,
            remitenteNombre: nombres.get(m.remitente_id) || 'Usuario UNSA',

            contenido: m.eliminado_en
                ? 'Mensaje eliminado'
                : m.contenido,

            creadoEn: m.creado_en,

            editado: !!m.editado_en,

            eliminado: !!m.eliminado_en,

            esMio: m.remitente_id === usuarioId

        }));

    res.json({
        mensajes
    });

}));

/* =====================================================
   ENVIAR MENSAJE
===================================================== */

router.post('/conversaciones/:id/mensajes', requireAuth, h(async (req, res) => {

    const conversacionId = req.params.id;
    const usuarioId = req.session.userId;

    if (!UUID_RE.test(conversacionId)) {
        return bad(res, 'Identificador de conversación no válido.');
    }

    const contenido = String(req.body?.contenido || '').trim();

    if (!contenido) {
        return bad(res, 'El mensaje no puede estar vacío.');
    }

    if (contenido.length > 2000) {
        return bad(res, 'El mensaje no puede superar los 2000 caracteres.');
    }

    // Verificar que el remitente pertenece al chat
    const participacion = await verificarParticipante(
        conversacionId,
        usuarioId
    );

    if (!participacion) {
        return res.status(403).json({
            error: 'No puedes enviar mensajes a esta conversación.'
        });
    }

    // Insertar mensaje
    const { data, error } = await supabase
        .from('mensajes')
        .insert({

            conversacion_id: conversacionId,

            remitente_id: usuarioId,

            contenido

        })
        .select('id, remitente_id, contenido, creado_en')
        .single();

    if (error) throw error;
    // Avisar a los demás participantes (una sola notificación por chat: la más reciente)
    const { data: conv } = await supabase.from('conversaciones')
        .select('tipo, titulo').eq('id', conversacionId).maybeSingle();
    const { data: perfilRem } = await supabase.from('perfiles')
        .select('nombre').eq('id', usuarioId).maybeSingle();
    const { data: otros } = await supabase.from('conversacion_participantes')
        .select('usuario_id').eq('conversacion_id', conversacionId)
        .eq('activo', true).neq('usuario_id', usuarioId);

    const idsDestino = (otros || []).map(o => o.usuario_id);
    if (idsDestino.length) {
        const enlaceChat = `cuenta.html?chat=${conversacionId}`;
        await supabase.from('notificaciones_usuario').delete()
            .eq('tipo', 'mensaje').eq('leida', false)
            .eq('enlace', enlaceChat).in('usuario_id', idsDestino);

        const remitente = (perfilRem && perfilRem.nombre) || 'Alguien';
        const esGrupo = conv && conv.tipo === 'grupo';
        await notificar(idsDestino, {
            tipo: 'mensaje',
            titulo: esGrupo ? `${remitente} en ${conv.titulo || 'tu grupo'}` : `${remitente} te envió un mensaje`,
            detalle: contenido,
            enlace: enlaceChat
        });
    }
    res.status(201).json({

        ok: true,

        mensaje: {

            id: data.id,

            remitenteId: data.remitente_id,

            contenido: data.contenido,

            creadoEn: data.creado_en,

            esMio: true

        }

    });

}));

router.get('/conversaciones/:id/participantes', requireAuth, h(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) return bad(res, 'ID no válido.');
    if (!await verificarParticipante(id, req.session.userId)) return res.status(403).json({ error: 'No perteneces a esta conversación.' });
    const { data, error } = await supabase.from('conversacion_participantes').select('usuario_id,rol').eq('conversacion_id', id).eq('activo', true);
    if (error) throw error;
    const ids = (data || []).map(p => p.usuario_id);
    if (!ids.length) return res.json([]);
    const { data: profiles, error: e } = await supabase.from('perfiles').select('id,nombre').in('id', ids);
    if (e) throw e;
    const names = new Map((profiles || []).map(p => [p.id, p.nombre]));
    res.json((data || []).map(p => ({ nombre: names.get(p.usuario_id) || 'Usuario UNSA', rol: p.rol, esMio: p.usuario_id === req.session.userId })));
}));
function modificarMensaje(eliminar) {
    return h(async (req, res) => {
        const { id, mid } = req.params, uid = req.session.userId;
        if (!UUID_RE.test(id) || !UUID_RE.test(mid)) return bad(res, 'ID no válido.');
        if (!await verificarParticipante(id, uid)) return res.status(403).json({ error: 'No perteneces a esta conversación.' });
        const contenido = String(req.body?.contenido || '').trim();
        if (!eliminar && (!contenido || contenido.length > 2000)) return bad(res, 'Escribe entre 1 y 2000 caracteres.');
        const now = new Date().toISOString();
        const changes = eliminar ? { contenido: 'Mensaje eliminado', eliminado_en: now } : { contenido, editado_en: now };
        const { data, error } = await supabase.from('mensajes').update(changes).eq('id', mid).eq('conversacion_id', id).eq('remitente_id', uid).is('eliminado_en', null).select('id').maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Mensaje no disponible para esta operación.' });
        res.json({ ok: true });
    });
}
router.patch('/conversaciones/:id/mensajes/:mid', requireAuth, modificarMensaje(false));
router.delete('/conversaciones/:id/mensajes/:mid', requireAuth, modificarMensaje(true));

module.exports = router;