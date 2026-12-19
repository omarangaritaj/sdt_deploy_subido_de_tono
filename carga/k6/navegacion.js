import {
  PERFIL,
  algunos,
  api,
  escenariosNavegacion,
  lote,
  mediaUrls,
  opcionesBase,
  pagina,
  pausa,
  pedidosDeArranque,
  probabilidad,
  umbrales,
  uno,
  usuarioActual,
} from './comun.js';

export const options = {
  ...opcionesBase(),
  scenarios: escenariosNavegacion(PERFIL),
  thresholds: umbrales(PERFIL === 'estres'),
};

const CLAVES_POR_PANTALLA = 24;

function cargarPagina(ruta, nombre, extra = []) {
  pagina(ruta, nombre);
  lote([...pedidosDeArranque(), ...extra]);
}

function resolverMedia(usuario, cantidad = CLAVES_POR_PANTALLA) {
  mediaUrls(algunos(usuario.media, cantidad));
}

function likeOcasional(usuario) {
  if (!probabilidad(0.5)) {
    const foto = uno(usuario.fotos);
    if (foto !== undefined) api({ metodo: 'POST', ruta: `/photos/${foto}/like`, nombre: 'like_foto', cuerpo: {} });
    return;
  }
  const post = uno(usuario.posts);
  if (post !== undefined) api({ metodo: 'POST', ruta: `/posts/${post}/like`, nombre: 'like_post', cuerpo: {} });
}

function abrirFeed(usuario) {
  cargarPagina('/feed', 'feed_html', [
    { metodo: 'GET', ruta: '/posts/feed', nombre: 'posts_feed', query: { page: 1, limit: 20 } },
    { metodo: 'GET', ruta: '/sponsored/feed', nombre: 'sponsored_feed', query: { context: 'feed' } },
  ]);
  resolverMedia(usuario);
  if (probabilidad(0.4)) {
    pausa();
    api({ metodo: 'GET', ruta: '/posts/feed', nombre: 'posts_feed', query: { page: 2, limit: 20 } });
    resolverMedia(usuario);
  }
  if (probabilidad(0.15)) {
    pausa();
    likeOcasional(usuario);
  }
}

function abrirDiscover(usuario) {
  cargarPagina('/discover', 'discover_html');
  api({
    metodo: 'GET',
    ruta: '/discover/explore',
    nombre: 'discover_explore',
    query: { page: 1, limit: 20, maxDistance: 25 },
  });
  resolverMedia(usuario);
  if (probabilidad(0.5)) {
    pausa();
    api({
      metodo: 'GET',
      ruta: '/discover/explore',
      nombre: 'discover_explore',
      query: { page: 2, limit: 20, maxDistance: 25 },
    });
    resolverMedia(usuario);
  }
}

function verPerfil(usuario) {
  const perfilId = uno(usuario.perfiles);
  if (perfilId === undefined) return;
  if (probabilidad(0.2)) cargarPagina(`/profile/${perfilId}`, 'perfil_html');
  lote([
    { metodo: 'GET', ruta: `/profiles/${perfilId}`, nombre: 'perfil_detalle' },
    { metodo: 'GET', ruta: `/photos/profiles/${perfilId}`, nombre: 'galeria_perfil', query: { page: 1, limit: 24 } },
  ]);
  resolverMedia(usuario);
  if (probabilidad(0.5)) {
    pausa();
    const otro = uno(usuario.perfiles);
    lote([
      { metodo: 'GET', ruta: `/profiles/${otro}`, nombre: 'perfil_detalle' },
      { metodo: 'GET', ruta: `/photos/profiles/${otro}`, nombre: 'galeria_perfil', query: { page: 1, limit: 24 } },
    ]);
  }
  if (probabilidad(0.2)) {
    pausa();
    likeOcasional(usuario);
  }
}

function verChats(usuario) {
  cargarPagina('/chat', 'chat_html', [
    { metodo: 'GET', ruta: '/chat/conversations', nombre: 'chat_lista', query: { page: 1, limit: 50 } },
  ]);
  const conversacion = uno(usuario.conversaciones);
  if (conversacion === undefined) return;
  pausa();
  api({ metodo: 'GET', ruta: `/chat/conversations/${conversacion}/messages`, nombre: 'chat_mensajes', query: { limit: 50 } });
  if (probabilidad(0.4)) {
    pausa();
    const otra = uno(usuario.conversaciones);
    api({ metodo: 'GET', ruta: `/chat/conversations/${otra}/messages`, nombre: 'chat_mensajes', query: { limit: 50 } });
  }
}

function verNotificaciones(usuario) {
  cargarPagina('/notifications', 'notificaciones_html', [
    { metodo: 'GET', ruta: '/notifications', nombre: 'notificaciones_lista', query: { page: 1, limit: 20 } },
  ]);
  pausa();
  if (usuario.notificaciones.length > 0 && probabilidad(0.6)) {
    api({
      metodo: 'PATCH',
      ruta: '/notifications/read',
      nombre: 'notificaciones_leer',
      cuerpo: { ids: algunos(usuario.notificaciones, 5) },
    });
    return;
  }
  if (probabilidad(0.2)) {
    api({ metodo: 'PATCH', ruta: '/notifications/read-all', nombre: 'notificaciones_leer_todas', cuerpo: {} });
  }
}

function verCanales(usuario) {
  cargarPagina('/channels', 'canales_html', [
    { metodo: 'GET', ruta: '/channels', nombre: 'canales_lista', query: { page: 1, limit: 100 } },
  ]);
  const canal = uno(usuario.canales);
  if (canal === undefined) return;
  pausa();
  api({ metodo: 'GET', ruta: `/channels/${canal}/messages`, nombre: 'canal_mensajes', query: { limit: 50 } });
}

function verEventos() {
  cargarPagina('/events', 'eventos_html', [
    { metodo: 'GET', ruta: '/events', nombre: 'eventos_lista', query: { page: 1, limit: 50 } },
    { metodo: 'GET', ruta: '/events/featured', nombre: 'eventos_destacados' },
  ]);
}

const RECORRIDOS = [
  { peso: 35, ejecutar: abrirFeed },
  { peso: 15, ejecutar: abrirDiscover },
  { peso: 15, ejecutar: verPerfil },
  { peso: 12, ejecutar: verChats },
  { peso: 8, ejecutar: verNotificaciones },
  { peso: 7, ejecutar: verCanales },
  { peso: 5, ejecutar: verEventos },
  { peso: 3, ejecutar: likeOcasional },
];

const PESO_TOTAL = RECORRIDOS.reduce((suma, recorrido) => suma + recorrido.peso, 0);

function elegirRecorrido() {
  let sorteo = Math.random() * PESO_TOTAL;
  for (const recorrido of RECORRIDOS) {
    sorteo -= recorrido.peso;
    if (sorteo < 0) return recorrido;
  }
  return RECORRIDOS[0];
}

export function navegar() {
  const usuario = usuarioActual();
  elegirRecorrido().ejecutar(usuario);
  pausa();
}
