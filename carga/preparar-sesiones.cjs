const crypto = require('node:crypto');
const mongoose = require('mongoose');
const IORedis = require('ioredis');
const { JwtService } = require('@nestjs/jwt');

const Redis = IORedis.default || IORedis;

const MODO = process.env.CARGA_MODO || 'crear';
const MONGODB_URI = process.env.CARGA_MONGODB_URI || 'mongodb://mongo-carga:27017/sdt_carga?replicaSet=rs0';
const REDIS_URL = process.env.CARGA_REDIS_SESIONES_URL || 'redis://redis-sessions:6379';
const USUARIOS = entero('CARGA_USUARIOS', 1000);
const JWT_HORAS = Number(process.env.CARGA_JWT_HORAS || 3);
const SEMILLA = entero('CARGA_SEMILLA', 1);
const PERMITIR_BASE_NO_CARGA = process.env.CARGA_PERMITIR_BASE_NO_CARGA === 'si';

const MAX_TTL_SESION_SEGUNDOS = 4 * 60 * 60;
const MARGEN_JWT_SEGUNDOS = 15 * 60;
const CONJUNTO_MARCADOR = 'carga:sids';
const PREFIJO_SESION = 'sess:';
const PREFIJO_INDICE = 'user-sessions:';

const OBJETIVOS = {
  perfiles: 20,
  fotos: 12,
  posts: 12,
  media: 30,
  conversaciones: 8,
  notificaciones: 8,
  canales: 5,
};

const LIMITE_CANDIDATOS = 20000;
const LIMITE_POOL = 6000;
const CONCURRENCIA_REDIS = 50;

const SCRIPT_CREAR_SESION = `
local ttl = tonumber(ARGV[1])
local sid = ARGV[2]
local members = redis.call('SMEMBERS', KEYS[2])
for _, member in ipairs(members) do
  if redis.call('EXISTS', ARGV[3] .. member) == 0 then
    redis.call('SREM', KEYS[2], member)
  end
end
for i = 4, #ARGV, 2 do
  redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('EXPIRE', KEYS[1], ttl)
redis.call('SADD', KEYS[2], sid)
redis.call('EXPIRE', KEYS[2], ttl)
return 1
`;

const SCRIPT_DESTRUIR_SESION = `
local userId = redis.call('HGET', KEYS[1], 'userId')
redis.call('DEL', KEYS[1])
if userId then
  redis.call('SREM', ARGV[1] .. userId, ARGV[2])
end
return 1
`;

function entero(nombre, defecto) {
  const valor = process.env[nombre];
  if (valor === undefined || valor === '') return defecto;
  const numero = Number(valor);
  if (!Number.isInteger(numero) || numero < 0) fallar(`${nombre} debe ser un entero mayor o igual a 0`);
  return numero;
}

function fallar(mensaje) {
  process.stderr.write(`preparar-sesiones: ${mensaje}\n`);
  process.exit(1);
}

function registrar(mensaje) {
  process.stderr.write(`${mensaje}\n`);
}

function crearAleatorio(semilla) {
  let estado = semilla >>> 0;
  return () => {
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mezclar(lista, aleatorio) {
  const copia = lista.slice();
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(aleatorio() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

function trozos(lista, tamano) {
  const resultado = [];
  for (let i = 0; i < lista.length; i += tamano) resultado.push(lista.slice(i, i + tamano));
  return resultado;
}

async function enLotes(lista, concurrencia, tarea) {
  for (const lote of trozos(lista, concurrencia)) await Promise.all(lote.map(tarea));
}

function elegir(pool, cantidad, aleatorio, aceptar) {
  const elegidos = [];
  const vistos = new Set();
  if (pool.length === 0) return elegidos;
  const intentos = cantidad * 25;
  for (let i = 0; i < intentos && elegidos.length < cantidad; i++) {
    const candidato = pool[Math.floor(aleatorio() * pool.length)];
    if (vistos.has(candidato.id)) continue;
    vistos.add(candidato.id);
    if (aceptar(candidato)) elegidos.push(candidato);
  }
  return elegidos;
}

function conectarRedis() {
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2, connectTimeout: 10000 });
  redis.defineCommand('sesionCrear', { numberOfKeys: 2, lua: SCRIPT_CREAR_SESION });
  redis.defineCommand('sesionDestruir', { numberOfKeys: 1, lua: SCRIPT_DESTRUIR_SESION });
  return redis;
}

async function limpiar() {
  const redis = conectarRedis();
  try {
    const sids = await redis.smembers(CONJUNTO_MARCADOR);
    await enLotes(sids, CONCURRENCIA_REDIS, (sid) =>
      redis.sesionDestruir(`${PREFIJO_SESION}${sid}`, PREFIJO_INDICE, sid),
    );
    await redis.del(CONJUNTO_MARCADOR);
    registrar(`sesiones eliminadas: ${sids.length}`);
    await escribirSalida(JSON.stringify({ eliminadas: sids.length }));
  } finally {
    redis.disconnect();
  }
}

function verificarBase() {
  const base = mongoose.connection.name;
  const pareceCarga = /carga/i.test(MONGODB_URI) || /carga/i.test(base);
  if (!pareceCarga && !PERMITIR_BASE_NO_CARGA) {
    fallar(
      `la base "${base}" no parece la de carga: firmar sesiones contra otra base es peligroso. Si es intencional, define CARGA_PERMITIR_BASE_NO_CARGA=si`,
    );
  }
  registrar(`base: ${base}`);
}

async function legalVigente() {
  try {
    const { missingDocuments } = require(`${process.cwd()}/dist/legal/legal-registry`);
    return (aceptados) => missingDocuments(aceptados).length === 0;
  } catch {
    registrar('aviso: no se pudo cargar dist/legal/legal-registry; se exigen los cuatro documentos legales sin comprobar su versión');
    const requeridos = ['terms', 'privacy', 'content-policy', 'cookies'];
    return (aceptados) => requeridos.every((documento) => Boolean(aceptados && aceptados[documento]));
  }
}

function correoPublico(usuario) {
  const guardado = typeof usuario.email === 'string' ? usuario.email : '';
  return /^[^@\s]+@[^@\s]+$/.test(guardado) ? guardado : `usuario-${usuario._id}@carga.invalid`;
}

async function candidatosActuantes(db, legalOk, aleatorio) {
  const usuarios = await db
    .collection('users')
    .find(
      {
        isActive: true,
        isAgeVerified: true,
        profileId: { $type: 'objectId' },
        roles: { $size: 0 },
        'registration.status': { $in: ['approved', null] },
      },
      { projection: { email: 1, roles: 1, sessionEpoch: 1, isTwoFactorEnabled: 1, isAgeVerified: 1, profileId: 1, legalAccepted: 1 } },
    )
    .sort({ _id: 1 })
    .limit(LIMITE_CANDIDATOS)
    .toArray();
  const vigentes = usuarios.filter((usuario) => legalOk(usuario.legalAccepted));
  const perfiles = await db
    .collection('profiles')
    .find(
      {
        _id: { $in: vigentes.map((usuario) => usuario.profileId) },
        hidden: { $ne: true },
        awaitingApproval: { $ne: true },
        accountIncomplete: { $ne: true },
      },
      { projection: { owner: 1 } },
    )
    .toArray();
  const duenos = new Map(perfiles.map((perfil) => [String(perfil._id), String(perfil.owner)]));
  const titulares = vigentes.filter((usuario) => duenos.get(String(usuario.profileId)) === String(usuario._id));
  registrar(`usuarios admisibles: ${titulares.length}`);
  return mezclar(titulares, aleatorio);
}

async function conversacionesPorPerfil(db, perfilIds) {
  const filas = await db
    .collection('conversations')
    .aggregate([
      { $match: { participants: { $in: perfilIds }, lockedAt: null } },
      { $sort: { updatedAt: -1 } },
      { $unwind: '$participants' },
      { $match: { participants: { $in: perfilIds } } },
      { $group: { _id: '$participants', ids: { $firstN: { input: '$_id', n: OBJETIVOS.conversaciones } } } },
    ])
    .toArray();
  return new Map(filas.map((fila) => [String(fila._id), fila.ids.map(String)]));
}

async function notificacionesPorPerfil(db, perfilIds) {
  const filas = await db
    .collection('notifications')
    .aggregate([
      { $match: { recipient: { $in: perfilIds } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$recipient', ids: { $firstN: { input: '$_id', n: OBJETIVOS.notificaciones } } } },
    ])
    .toArray();
  return new Map(filas.map((fila) => [String(fila._id), fila.ids.map(String)]));
}

async function canalesPorPerfil(db, perfilIds) {
  const filas = await db
    .collection('channels')
    .aggregate([
      { $match: { members: { $in: perfilIds } } },
      { $project: { mios: { $setIntersection: ['$members', perfilIds] } } },
      { $unwind: '$mios' },
      { $group: { _id: '$mios', ids: { $firstN: { input: '$_id', n: OBJETIVOS.canales } } } },
    ])
    .toArray();
  return new Map(filas.map((fila) => [String(fila._id), fila.ids.map(String)]));
}

async function cargarBloqueos(db, perfilesPool) {
  const bloqueos = new Map();
  const unir = (a, b) => {
    if (!bloqueos.has(a)) bloqueos.set(a, new Set());
    if (!bloqueos.has(b)) bloqueos.set(b, new Set());
    bloqueos.get(a).add(b);
    bloqueos.get(b).add(a);
  };
  const filas = await db.collection('blocks').find({}, { projection: { blocker: 1, blocked: 1 } }).toArray();
  for (const fila of filas) unir(String(fila.blocker), String(fila.blocked));
  for (const perfil of perfilesPool) {
    for (const bloqueado of perfil.blockedUsers || []) unir(String(perfil._id), String(bloqueado));
  }
  return bloqueos;
}

async function clavesPublicadas(db, claves) {
  const publicadas = new Set();
  for (const lote of trozos(claves, 1000)) {
    const activos = await db
      .collection('media_assets')
      .find({ publicKey: { $in: lote }, status: 'published' }, { projection: { publicKey: 1 } })
      .toArray();
    for (const activo of activos) publicadas.add(activo.publicKey);
  }
  return publicadas;
}

async function construirPools(db, aleatorio) {
  const perfilesCrudos = await db
    .collection('profiles')
    .find(
      {
        hidden: { $ne: true },
        awaitingApproval: { $ne: true },
        accountIncomplete: { $ne: true },
        'privacySettings.profileVisibility': { $in: ['public', null] },
      },
      { projection: { avatarKey: 1, blockedUsers: 1 } },
    )
    .sort({ _id: 1 })
    .limit(LIMITE_POOL)
    .toArray();
  const visibles = new Set(perfilesCrudos.map((perfil) => String(perfil._id)));

  const fotosCrudas = await db
    .collection('photos')
    .find({ isPrivate: { $ne: true }, mediaHidden: { $ne: true } }, { projection: { owner: 1, 'media.key': 1 } })
    .sort({ _id: 1 })
    .limit(LIMITE_POOL)
    .toArray();
  const postsCrudos = await db
    .collection('posts')
    .find(
      { visibility: 'public', isHidden: { $ne: true }, deletedAt: null },
      { projection: { author: 1, 'media.key': 1 } },
    )
    .sort({ _id: 1 })
    .limit(LIMITE_POOL)
    .toArray();

  const fotos = fotosCrudas.filter((foto) => visibles.has(String(foto.owner)));
  const posts = postsCrudos.filter((post) => visibles.has(String(post.author)));

  const candidatasMedia = [];
  for (const perfil of perfilesCrudos) {
    if (perfil.avatarKey) candidatasMedia.push({ id: perfil.avatarKey, owner: String(perfil._id) });
  }
  for (const foto of fotos) {
    if (foto.media && foto.media.key) candidatasMedia.push({ id: foto.media.key, owner: String(foto.owner) });
  }
  for (const post of posts) {
    for (const medio of post.media || []) {
      if (medio.key) candidatasMedia.push({ id: medio.key, owner: String(post.author) });
    }
  }
  const publicadas = await clavesPublicadas(
    db,
    candidatasMedia.map((candidata) => candidata.id),
  );
  const media = candidatasMedia.filter((candidata) => publicadas.has(candidata.id));

  const bloqueos = await cargarBloqueos(db, perfilesCrudos);
  registrar(`pools: perfiles=${perfilesCrudos.length} fotos=${fotos.length} posts=${posts.length} media=${media.length}`);
  return {
    perfiles: perfilesCrudos.map((perfil) => ({ id: String(perfil._id), owner: String(perfil._id) })),
    fotos: fotos.map((foto) => ({ id: String(foto._id), owner: String(foto.owner) })),
    posts: posts.map((post) => ({ id: String(post._id), owner: String(post.author) })),
    media: mezclar(media, aleatorio),
    bloqueos,
  };
}

function objetivosDe(perfilId, pools, aleatorio) {
  const bloqueados = pools.bloqueos.get(perfilId) || new Set();
  const ajeno = (candidato) => candidato.owner !== perfilId && !bloqueados.has(candidato.owner);
  const ids = (lista) => lista.map((candidato) => candidato.id);
  return {
    perfiles: ids(elegir(pools.perfiles, OBJETIVOS.perfiles, aleatorio, ajeno)),
    fotos: ids(elegir(pools.fotos, OBJETIVOS.fotos, aleatorio, ajeno)),
    posts: ids(elegir(pools.posts, OBJETIVOS.posts, aleatorio, ajeno)),
    media: ids(elegir(pools.media, OBJETIVOS.media, aleatorio, ajeno)),
  };
}

function firmarAccessToken(jwt, secreto, usuario, vidaSegundos) {
  return jwt.sign(
    {
      sub: String(usuario._id),
      email: correoPublico(usuario),
      roles: usuario.roles,
      jti: crypto.randomUUID(),
      family: crypto.randomUUID(),
      epoch: usuario.sessionEpoch ?? 0,
      tfa: usuario.isTwoFactorEnabled ? 'verified' : 'none',
      ageVerified: usuario.isAgeVerified ?? false,
    },
    { secret: secreto, expiresIn: vidaSegundos },
  );
}

function campos(sesion) {
  return Object.entries(sesion).flatMap(([clave, valor]) => [clave, String(valor)]);
}

async function crear() {
  const secreto = process.env.JWT_ACCESS_SECRET;
  if (!secreto) fallar('falta JWT_ACCESS_SECRET: ejecuta el script dentro de un contenedor del backend');
  if (!(JWT_HORAS > 0)) fallar('CARGA_JWT_HORAS debe ser mayor que 0');
  if (USUARIOS < 1) fallar('CARGA_USUARIOS debe ser al menos 1');

  const vidaJwt = Math.round(JWT_HORAS * 3600);
  const ttlSesion = entero('CARGA_TTL_SESION_SEGUNDOS', Math.min(MAX_TTL_SESION_SEGUNDOS, vidaJwt + MARGEN_JWT_SEGUNDOS));
  if (ttlSesion < 60 || ttlSesion > MAX_TTL_SESION_SEGUNDOS) {
    fallar(`CARGA_TTL_SESION_SEGUNDOS debe estar entre 60 y ${MAX_TTL_SESION_SEGUNDOS}`);
  }

  const aleatorio = crearAleatorio(SEMILLA);
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  verificarBase();
  const db = mongoose.connection.db;

  const legalOk = await legalVigente();
  const titulares = await candidatosActuantes(db, legalOk, aleatorio);
  if (titulares.length === 0) fallar('no hay usuarios admisibles en la base');

  const conversaciones = await conversacionesPorPerfil(
    db,
    titulares.map((usuario) => usuario.profileId),
  );
  const conConversaciones = titulares.filter((usuario) => conversaciones.has(String(usuario.profileId)));
  const sinConversaciones = titulares.filter((usuario) => !conversaciones.has(String(usuario.profileId)));
  const elegidos = [...conConversaciones, ...sinConversaciones].slice(0, USUARIOS);
  if (elegidos.length < USUARIOS) registrar(`aviso: se pidieron ${USUARIOS} usuarios y solo hay ${elegidos.length}`);

  const perfilIds = elegidos.map((usuario) => usuario.profileId);
  const [notificaciones, canales, pools] = await Promise.all([
    notificacionesPorPerfil(db, perfilIds),
    canalesPorPerfil(db, perfilIds),
    construirPools(db, aleatorio),
  ]);
  await mongoose.disconnect();

  const jwt = new JwtService();
  const redis = conectarRedis();
  const previas = await redis.scard(CONJUNTO_MARCADOR);
  if (previas > 0) registrar(`aviso: ya hay ${previas} sesiones de una corrida anterior en ${CONJUNTO_MARCADOR}; ejecuta CARGA_MODO=limpiar para quitarlas`);

  const salida = [];
  try {
    await enLotes(elegidos, CONCURRENCIA_REDIS, async (usuario) => {
      const perfilId = String(usuario.profileId);
      const sid = crypto.randomBytes(32).toString('base64url');
      const ahora = Date.now();
      await redis.sesionCrear(
        `${PREFIJO_SESION}${sid}`,
        `${PREFIJO_INDICE}${usuario._id}`,
        ttlSesion,
        sid,
        PREFIJO_SESION,
        ...campos({
          userId: String(usuario._id),
          accessToken: firmarAccessToken(jwt, secreto, usuario, vidaJwt),
          refreshToken: crypto.randomBytes(32).toString('base64url'),
          csrfToken: '',
          createdAt: ahora,
          lastSeenAt: ahora,
        }),
      );
      await redis.sadd(CONJUNTO_MARCADOR, sid);
      salida.push({
        sid,
        userId: String(usuario._id),
        profileId: perfilId,
        conversaciones: conversaciones.get(perfilId) || [],
        notificaciones: notificaciones.get(perfilId) || [],
        canales: canales.get(perfilId) || [],
        ...objetivosDe(perfilId, pools, aleatorio),
      });
    });
    await redis.expire(CONJUNTO_MARCADOR, ttlSesion + 600);
    const muestra = await redis.hgetall(`${PREFIJO_SESION}${salida[0].sid}`);
    if (!muestra.userId || !muestra.accessToken || Number.isNaN(Number(muestra.createdAt))) {
      fallar('la sesión de muestra no quedó legible en redis-sessions');
    }
  } finally {
    redis.disconnect();
  }

  salida.sort((a, b) => a.userId.localeCompare(b.userId));
  registrar(`sesiones creadas: ${salida.length} (JWT ${JWT_HORAS} h, sesión ${ttlSesion} s)`);
  await escribirSalida(
    JSON.stringify({
      version: 1,
      generadoEn: new Date().toISOString(),
      jwtExpiraEnSegundos: vidaJwt,
      sesionExpiraEnSegundos: ttlSesion,
      usuarios: salida,
    }),
  );
}

function escribirSalida(texto) {
  return new Promise((resolver, rechazar) => {
    process.stdout.write(texto, (error) => (error ? rechazar(error) : resolver()));
  });
}

async function principal() {
  if (MODO === 'limpiar') return limpiar();
  if (MODO === 'crear') return crear();
  return fallar('CARGA_MODO debe ser "crear" o "limpiar"');
}

principal().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`preparar-sesiones: ${error.message}\n`);
    process.exit(1);
  },
);
