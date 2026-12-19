import { WebSocket } from 'k6/websockets';
import { sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import {
  URL_BASE,
  URL_WS,
  aleatorio,
  opcionesBase,
  ticketWs,
  uno,
  usuarioActual,
} from './comun.js';

const CONEXIONES = Number(__ENV.CARGA_CONEXIONES || 100);
const RAMPA = __ENV.CARGA_RAMPA || '1m';
const DURACION = __ENV.CARGA_DURACION || '10m';
const VIDA_CONEXION_S = Number(__ENV.CARGA_VIDA_CONEXION_S || 600);
const MENSAJE_CADA_MIN_S = Number(__ENV.CARGA_MENSAJE_CADA_MIN_S || 45);
const MENSAJE_CADA_MAX_S = Number(__ENV.CARGA_MENSAJE_CADA_MAX_S || 150);
const FACTOR_PAUSA = Number(__ENV.CARGA_PAUSA_FACTOR || 1);
const ENVIAR_MENSAJES = __ENV.CARGA_ENVIAR_MENSAJES !== 'no';
const UNIR_SALA_FEED = __ENV.CARGA_SALA_FEED !== 'no';

const URL_SOCKET = `${URL_WS}/socket.io/?EIO=4&transport=websocket`;
const NAMESPACE_CHAT = '/chat';
const NAMESPACE_REALTIME = '/realtime';
const TIEMPO_MAXIMO_NAMESPACES_MS = 15000;

const conexionesFallidas = new Rate('ws_conexion_fallida');
const tiempoConexion = new Trend('ws_conexion_ms', true);
const tiempoAck = new Trend('ws_chat_ack_ms', true);
const mensajesAceptados = new Counter('ws_chat_mensajes_ok');
const mensajesRechazados = new Counter('ws_chat_mensajes_error');
const eventosRecibidos = new Counter('ws_eventos_recibidos');
const cierresInesperados = new Counter('ws_cierres_inesperados');

export const options = {
  ...opcionesBase(),
  scenarios: {
    conexiones: {
      executor: 'ramping-vus',
      exec: 'conectar',
      startVUs: 0,
      stages: [
        { target: CONEXIONES, duration: RAMPA },
        { target: CONEXIONES, duration: DURACION },
        { target: 0, duration: '30s' },
      ],
      gracefulRampDown: '30s',
      gracefulStop: '30s',
    },
  },
  thresholds: {
    ws_conexion_fallida: ['rate<0.02'],
    ws_conexion_ms: ['p(95)<3000'],
    ws_chat_ack_ms: ['p(95)<1500'],
    sesiones_rechazadas: ['count==0'],
    'http_req_duration{ruta:ws_ticket}': ['p(95)<800'],
    'http_req_failed{ruta:ws_ticket}': ['rate<0.02'],
  },
};

const PALABRAS = ['hola', 'buenas', 'como', 'vas', 'por', 'aqui', 'todo', 'bien', 'gracias', 'saludos', 'prueba', 'carga'];

function textoDeMensaje() {
  const cantidad = 3 + Math.floor(Math.random() * 4);
  const palabras = [];
  for (let i = 0; i < cantidad; i++) palabras.push(uno(PALABRAS));
  return palabras.join(' ');
}

function interpretar(trama) {
  if (typeof trama !== 'string' || trama.length === 0) return null;
  const tipoEngine = trama[0];
  if (tipoEngine !== '4') return { engine: tipoEngine, resto: trama.slice(1) };
  const tipo = trama[1];
  let resto = trama.slice(2);
  let namespace = '/';
  if (resto[0] === '/') {
    const coma = resto.indexOf(',');
    namespace = coma === -1 ? resto : resto.slice(0, coma);
    resto = coma === -1 ? '' : resto.slice(coma + 1);
  }
  let ack = null;
  if (tipo === '2' || tipo === '3') {
    const digitos = /^\d+/.exec(resto);
    if (digitos) {
      ack = Number(digitos[0]);
      resto = resto.slice(digitos[0].length);
    }
  }
  let datos = null;
  if (resto.length > 0) {
    try {
      datos = JSON.parse(resto);
    } catch (error) {
      datos = null;
    }
  }
  return { engine: '4', tipo, namespace, ack, datos };
}

function pedirTickets(cantidad) {
  const tickets = [];
  for (let i = 0; i < cantidad; i++) {
    const ticket = ticketWs();
    if (ticket === null) return null;
    tickets.push(ticket);
  }
  return tickets;
}

function conectarNamespace(ws, namespace, ticket) {
  ws.send(`40${namespace},${JSON.stringify({ ticket })}`);
}

function emitir(ws, namespace, id, evento, carga) {
  ws.send(`42${namespace},${id}${JSON.stringify([evento, carga])}`);
}

function sostenerConexion(usuario, tickets) {
  const inicio = Date.now();
  const conectados = new Set();
  const pendientes = new Map();
  let siguienteAck = 1;
  let cerradoPorNosotros = false;
  const temporizadores = new Set();
  let listo = false;

  const ws = new WebSocket(URL_SOCKET, null, {
    headers: { Origin: URL_BASE, 'Accept-Language': 'es-CO,es;q=0.9' },
  });

  function despues(milisegundos, accion) {
    const temporizador = setTimeout(() => {
      temporizadores.delete(temporizador);
      accion();
    }, milisegundos);
    temporizadores.add(temporizador);
  }

  function cerrar() {
    cerradoPorNosotros = true;
    ws.close();
  }

  function programarMensaje() {
    const espera = aleatorio(MENSAJE_CADA_MIN_S, MENSAJE_CADA_MAX_S) * 1000 * FACTOR_PAUSA;
    despues(espera, () => {
      const conversacionId = uno(usuario.conversaciones);
      if (conversacionId !== undefined && conectados.has(NAMESPACE_CHAT)) {
        const id = siguienteAck++;
        pendientes.set(id, Date.now());
        emitir(ws, NAMESPACE_CHAT, id, 'chat:message', {
          conversationId: conversacionId,
          type: 'text',
          content: textoDeMensaje(),
        });
      }
      programarMensaje();
    });
  }

  function marcarListo() {
    if (listo) return;
    listo = true;
    conexionesFallidas.add(false);
    tiempoConexion.add(Date.now() - inicio);
    if (UNIR_SALA_FEED) emitir(ws, NAMESPACE_REALTIME, siguienteAck++, 'room:join', { room: 'feed' });
    if (ENVIAR_MENSAJES && usuario.conversaciones.length > 0) programarMensaje();
    despues(VIDA_CONEXION_S * 1000, cerrar);
  }

  function alAbrirEngine() {
    conectarNamespace(ws, NAMESPACE_CHAT, tickets[0]);
    conectarNamespace(ws, NAMESPACE_REALTIME, tickets[1]);
    despues(TIEMPO_MAXIMO_NAMESPACES_MS, () => {
      if (!listo && !cerradoPorNosotros) {
        conexionesFallidas.add(true);
        cerrar();
      }
    });
  }

  function alRecibir(trama) {
    const paquete = interpretar(trama);
    if (paquete === null) return;
    if (paquete.engine === '0') {
      alAbrirEngine();
      return;
    }
    if (paquete.engine === '2') {
      ws.send('3');
      return;
    }
    if (paquete.engine === '1') {
      cerrar();
      return;
    }
    if (paquete.engine !== '4') return;
    if (paquete.tipo === '0') {
      conectados.add(paquete.namespace);
      if (conectados.has(NAMESPACE_CHAT) && conectados.has(NAMESPACE_REALTIME)) marcarListo();
      return;
    }
    if (paquete.tipo === '4') {
      if (!listo) conexionesFallidas.add(true);
      cerrar();
      return;
    }
    if (paquete.tipo === '3' && paquete.namespace === NAMESPACE_CHAT && pendientes.has(paquete.ack)) {
      tiempoAck.add(Date.now() - pendientes.get(paquete.ack));
      pendientes.delete(paquete.ack);
      const respuesta = Array.isArray(paquete.datos) ? paquete.datos[0] : null;
      if (respuesta && respuesta.ok === true) mensajesAceptados.add(1);
      else mensajesRechazados.add(1, { codigo: String((respuesta && respuesta.error && respuesta.error.code) || 'sin_codigo') });
      return;
    }
    if (paquete.tipo === '2') eventosRecibidos.add(1);
  }

  ws.addEventListener('message', (evento) => alRecibir(evento.data));
  ws.addEventListener('error', () => {
    if (!listo) conexionesFallidas.add(true);
  });
  ws.addEventListener('close', () => {
    temporizadores.forEach((temporizador) => clearTimeout(temporizador));
    temporizadores.clear();
    if (!cerradoPorNosotros) cierresInesperados.add(1);
  });
}

let primeraConexion = true;

export function conectar() {
  if (!primeraConexion) sleep(aleatorio(2, 8) * FACTOR_PAUSA);
  primeraConexion = false;
  const usuario = usuarioActual();
  const tickets = pedirTickets(2);
  if (tickets === null) {
    conexionesFallidas.add(true);
    sleep(aleatorio(5, 15) * FACTOR_PAUSA);
    return;
  }
  sostenerConexion(usuario, tickets);
}
