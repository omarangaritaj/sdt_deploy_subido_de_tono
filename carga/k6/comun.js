import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const DESTINOS_PERMITIDOS = ['uat.subidodetono.com', 'localhost', '127.0.0.1', 'host.docker.internal'];

function entorno(nombre, defecto) {
  const valor = __ENV[nombre];
  return valor === undefined || valor === '' ? defecto : valor;
}

function entornoNumero(nombre, defecto) {
  const numero = Number(entorno(nombre, defecto));
  if (!Number.isFinite(numero)) throw new Error(`${nombre} debe ser un número`);
  return numero;
}

function partesDeUrl(url) {
  const partes = /^(https?):\/\/([^/:?#]+)(?::(\d+))?/.exec(url);
  if (!partes) throw new Error(`CARGA_URL no es una URL http(s) válida: ${url}`);
  return { esquema: partes[1], host: partes[2], puerto: partes[3] };
}

export const URL_BASE = entorno('CARGA_URL', 'https://uat.subidodetono.com').replace(/\/+$/, '');
const DESTINO = partesDeUrl(URL_BASE);
export const URL_WS = URL_BASE.replace(/^http/, 'ws');
export const ES_LOCAL = DESTINO.host === 'localhost' || DESTINO.host === '127.0.0.1';

if (!DESTINOS_PERMITIDOS.includes(DESTINO.host) && __ENV.CARGA_CONFIRMO_DESTINO !== 'si') {
  throw new Error(
    `El destino ${DESTINO.host} no es UAT ni local. Si de verdad quieres probar ese servidor, define CARGA_CONFIRMO_DESTINO=si`,
  );
}

function origenIp() {
  const valor = __ENV.CARGA_ORIGEN_IP;
  if (valor !== undefined) return valor;
  if (DESTINO.host !== 'uat.subidodetono.com') return '';
  throw new Error(
    'Define CARGA_ORIGEN_IP con la IP pública del servidor de UAT, o déjala vacía (CARGA_ORIGEN_IP=) para pasar por Cloudflare',
  );
}

const ORIGEN_IP = origenIp();
const FACTOR_PAUSA = entornoNumero('CARGA_PAUSA_FACTOR', 1);
const FACTOR_UMBRAL = entornoNumero('CARGA_FACTOR_UMBRAL', 1);
const IDIOMA = 'es-CO,es;q=0.9';
const RUTA_DATASET = entorno('CARGA_DATASET', '/datos/dataset.json');
const USUARIO_DESDE = entornoNumero('CARGA_USUARIO_DESDE', 0);

export const PERFIL = entorno('CARGA_PERFIL', 'humo');

const usuarios = new SharedArray('usuarios', () => {
  const dataset = JSON.parse(open(RUTA_DATASET));
  if (!dataset.usuarios || dataset.usuarios.length === 0) throw new Error(`El dataset ${RUTA_DATASET} no trae usuarios`);
  return dataset.usuarios;
});

export const TOTAL_USUARIOS = usuarios.length;

const sesionesRechazadas = new Counter('sesiones_rechazadas');
const respuestas429 = new Counter('respuestas_429');
const respuestas5xx = new Counter('respuestas_5xx');

http.setResponseCallback(http.expectedStatuses({ min: 200, max: 399 }));

export const RUTAS = {
  feed_html: 2500,
  discover_html: 2500,
  perfil_html: 2500,
  chat_html: 2500,
  notificaciones_html: 2500,
  canales_html: 2500,
  eventos_html: 2500,
  check_status: 600,
  platform_settings: 600,
  posts_feed: 1200,
  sponsored_feed: 800,
  unread_count: 500,
  media_urls: 1500,
  discover_explore: 1500,
  perfil_detalle: 1000,
  galeria_perfil: 1000,
  chat_lista: 1200,
  chat_mensajes: 1000,
  notificaciones_lista: 800,
  notificaciones_leer: 800,
  notificaciones_leer_todas: 800,
  canales_lista: 1000,
  canal_mensajes: 1000,
  eventos_lista: 1000,
  eventos_destacados: 800,
  like_foto: 800,
  like_post: 800,
  ws_ticket: 800,
};

const TASA_ERROR_POR_RUTA = 0.02;
const TASA_ERROR_GLOBAL = 0.05;

export function opcionesBase() {
  const hosts = {};
  if (ORIGEN_IP !== '') hosts[DESTINO.host] = ORIGEN_IP;
  return {
    hosts,
    userAgent: 'sdt-carga-k6/1.0',
    noCookiesReset: true,
    summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  };
}

export function umbrales(abortarSiFalla) {
  const resultado = {
    sesiones_rechazadas: ['count==0'],
    http_req_failed: abortarSiFalla
      ? [{ threshold: `rate<${TASA_ERROR_GLOBAL}`, abortOnFail: true, delayAbortEval: '30s' }]
      : [`rate<${TASA_ERROR_GLOBAL}`],
  };
  for (const [ruta, p95] of Object.entries(RUTAS)) {
    resultado[`http_req_duration{ruta:${ruta}}`] = [`p(95)<${Math.round(p95 * FACTOR_UMBRAL)}`];
    resultado[`http_req_failed{ruta:${ruta}}`] = [`rate<${TASA_ERROR_POR_RUTA}`];
  }
  return resultado;
}

export function escenariosNavegacion(perfil) {
  if (perfil === 'humo') {
    return {
      navegacion: {
        executor: 'constant-vus',
        exec: 'navegar',
        vus: Math.max(1, Math.min(2, entornoNumero('CARGA_VUS', 1))),
        duration: '1m',
      },
    };
  }
  const vusMax = Math.min(entornoNumero('CARGA_VUS_MAX', 1000), TOTAL_USUARIOS);
  const iniciales = Math.min(entornoNumero('CARGA_VUS_INICIALES', 50), vusMax);
  if (perfil === 'carga') {
    const tasa = entornoNumero('CARGA_TASA', 2);
    return {
      navegacion: {
        executor: 'ramping-arrival-rate',
        exec: 'navegar',
        startRate: 1,
        timeUnit: '1s',
        preAllocatedVUs: iniciales,
        maxVUs: vusMax,
        stages: [
          { target: tasa, duration: entorno('CARGA_RAMPA', '2m') },
          { target: tasa, duration: entorno('CARGA_DURACION', '10m') },
          { target: 0, duration: '30s' },
        ],
      },
    };
  }
  if (perfil === 'estres') {
    const inicio = entornoNumero('CARGA_ESTRES_INICIO', 2);
    const paso = entornoNumero('CARGA_ESTRES_PASO', 2);
    const escalones = entornoNumero('CARGA_ESTRES_ESCALONES', 10);
    const duracion = entorno('CARGA_ESTRES_ESCALON_DURACION', '2m');
    const stages = [];
    for (let i = 0; i < escalones; i++) {
      const tasa = inicio + paso * i;
      stages.push({ target: tasa, duration: '20s' });
      stages.push({ target: tasa, duration: duracion });
    }
    stages.push({ target: 0, duration: '30s' });
    return {
      navegacion: {
        executor: 'ramping-arrival-rate',
        exec: 'navegar',
        startRate: inicio,
        timeUnit: '1s',
        preAllocatedVUs: iniciales,
        maxVUs: vusMax,
        stages,
      },
    };
  }
  throw new Error(`CARGA_PERFIL debe ser humo, carga o estres (recibido: ${perfil})`);
}

let estadoVu = null;

export function usuarioActual() {
  if (estadoVu !== null) return estadoVu;
  const indice = (USUARIO_DESDE + exec.vu.idInTest - 1) % usuarios.length;
  const usuario = usuarios[indice];
  http.cookieJar().set(URL_BASE, 'sid', usuario.sid, { path: '/' });
  estadoVu = usuario;
  api({ metodo: 'GET', ruta: '/notifications/unread-count', nombre: 'unread_count' });
  return estadoVu;
}

export function aleatorio(minimo, maximo) {
  return minimo + Math.random() * (maximo - minimo);
}

export function probabilidad(p) {
  return Math.random() < p;
}

export function uno(lista) {
  return lista.length === 0 ? undefined : lista[Math.floor(Math.random() * lista.length)];
}

export function algunos(lista, cantidad) {
  const copia = lista.slice();
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia.slice(0, cantidad);
}

export function pausa() {
  sleep(aleatorio(3, 10) * FACTOR_PAUSA);
}

function consulta(parametros) {
  if (parametros === undefined) return '';
  const partes = Object.entries(parametros).map(([clave, valor]) => `${encodeURIComponent(clave)}=${encodeURIComponent(valor)}`);
  return partes.length === 0 ? '' : `?${partes.join('&')}`;
}

function cabecerasApi(mutacion) {
  const cabeceras = { Accept: 'application/json', 'Accept-Language': IDIOMA };
  if (mutacion) {
    cabeceras.Origin = URL_BASE;
    cabeceras['Content-Type'] = 'application/json';
  }
  return cabeceras;
}

function esMutacion(metodo) {
  return metodo !== 'GET' && metodo !== 'HEAD';
}

function contabilizar(respuesta, nombre) {
  const etiquetas = { ruta: nombre };
  check(respuesta, { 'estado 2xx': (r) => r.status >= 200 && r.status < 300 }, etiquetas);
  if (respuesta.status === 401) sesionesRechazadas.add(1, etiquetas);
  if (respuesta.status === 429) respuestas429.add(1, etiquetas);
  if (respuesta.status >= 500) respuestas5xx.add(1, etiquetas);
}

function pedidoApi({ metodo, ruta, nombre, query, cuerpo }) {
  const mutacion = esMutacion(metodo);
  return [
    metodo,
    `${URL_BASE}/api${ruta}${consulta(query)}`,
    cuerpo === undefined ? null : JSON.stringify(cuerpo),
    { headers: cabecerasApi(mutacion), tags: { ruta: nombre }, redirects: 0 },
  ];
}

export function api(pedido) {
  const [metodo, url, cuerpo, parametros] = pedidoApi(pedido);
  const respuesta = http.request(metodo, url, cuerpo, parametros);
  contabilizar(respuesta, pedido.nombre);
  return respuesta;
}

export function lote(pedidos) {
  const respuestas = http.batch(pedidos.map(pedidoApi));
  respuestas.forEach((respuesta, indice) => contabilizar(respuesta, pedidos[indice].nombre));
  return respuestas;
}

export function pagina(ruta, nombre) {
  const respuesta = http.get(`${URL_BASE}${ruta}`, {
    headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': IDIOMA },
    tags: { ruta: nombre },
    redirects: 0,
  });
  contabilizar(respuesta, nombre);
  return respuesta;
}

export function pedidosDeArranque() {
  return [
    { metodo: 'GET', ruta: '/auth/check-status', nombre: 'check_status' },
    { metodo: 'GET', ruta: '/platform/settings', nombre: 'platform_settings' },
    { metodo: 'GET', ruta: '/notifications/unread-count', nombre: 'unread_count' },
  ];
}

export function mediaUrls(claves) {
  if (claves.length === 0) return undefined;
  return api({ metodo: 'POST', ruta: '/media/urls', nombre: 'media_urls', cuerpo: { keys: claves } });
}

export function ticketWs() {
  const respuesta = api({ metodo: 'POST', ruta: '/ws-ticket', nombre: 'ws_ticket', cuerpo: {} });
  if (respuesta.status !== 200) return null;
  const cuerpo = respuesta.json();
  return cuerpo && typeof cuerpo.ticket === 'string' ? cuerpo.ticket : null;
}
