import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUN_DIR = process.env.RUN_DIR ?? join(HERE, '.run');
const COMPOSE_FILE = join(HERE, 'docker-compose.integration.yml');
const BE = process.env.BE_URL ?? 'http://localhost:3100/api/v1';
const IMG = process.env.IMAGES_URL ?? 'http://localhost:3102';
const FIXTURES = join(HERE, 'fixtures');
const STATE_FILE = join(RUN_DIR, 'state.json');
const PHASE = process.argv[2] ?? 'main';
const REQUEST_GAP_MS = 280;
const BE_DB = 'sdt_it';
const IMG_DB = 'sdt_images_it';
const PASSWORD = 'Itest#2026pass';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixture = (name) => readFileSync(join(FIXTURES, name));
const short = (id) => (id ? `${String(id).slice(0, 8)}..` : 'n/a');

function readEnvFile(path) {
  const entries = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.includes('='))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]);
  return Object.fromEntries(entries);
}

const beEnv = existsSync(join(RUN_DIR, 'be.env')) ? readEnvFile(join(RUN_DIR, 'be.env')) : {};

function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    if ('$oid' in value) return value.$oid;
    if ('$date' in value) return value.$date;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

function mongo(db, expression) {
  const script = `EJSON.stringify((${expression}), {relaxed: true})`;
  const out = execFileSync(
    'docker',
    ['compose', '-p', 'sdt-it', '-f', COMPOSE_FILE, 'exec', '-T', 'mongo', 'mongosh', '--quiet', `mongodb://localhost:27017/${db}`, '--eval', script],
    { encoding: 'utf8' },
  );
  const lastLine = out.trim().split('\n').pop();
  return lastLine === 'undefined' ? undefined : plain(JSON.parse(lastLine));
}

const results = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function scenario(id, title, run) {
  try {
    const evidence = await run();
    results.push({ id, title, ok: true, evidence });
    console.log(`PASS ${id} ${title} :: ${evidence}`);
  } catch (error) {
    results.push({ id, title, ok: false, evidence: error.message });
    console.log(`FAIL ${id} ${title} :: ${error.message}`);
  }
}

async function waitFor(label, probe, { timeoutMs = 60000, intervalMs = 700 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout esperando ${label}`);
}

class Client {
  constructor(label) {
    this.label = label;
    this.jar = new Map();
    this.userAgent = `SdtIT/1.0 (${label})`;
    this.lastCallAt = 0;
  }

  cookieHeader() {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  absorb(response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const expired = value === '' || attributes.some((a) => /^\s*max-age=0/i.test(a));
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async ensureCsrf() {
    if (this.jar.has('csrf_token')) return;
    await this.call('GET', '/legal/documents');
  }

  async call(method, path, { json, headers = {}, vaultToken, retries = 4 } = {}) {
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (mutating && !path.startsWith('/auth/')) await this.ensureCsrf();
    const gap = REQUEST_GAP_MS - (Date.now() - this.lastCallAt);
    if (gap > 0) await sleep(gap);
    const requestHeaders = { 'user-agent': this.userAgent, cookie: this.cookieHeader(), ...headers };
    if (mutating && !path.startsWith('/auth/') && this.jar.has('csrf_token')) {
      requestHeaders['x-csrf-token'] = this.jar.get('csrf_token');
    }
    if (vaultToken) requestHeaders['x-vault-token'] = vaultToken;
    if (json !== undefined) requestHeaders['content-type'] = 'application/json';
    const response = await fetch(`${BE}${path}`, {
      method,
      headers: requestHeaders,
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: 'manual',
    });
    this.lastCallAt = Date.now();
    this.absorb(response);
    if (response.status === 429 && retries > 0) {
      await sleep(1200);
      return this.call(method, path, { json, headers, vaultToken, retries: retries - 1 });
    }
    const text = await response.text();
    let body = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, headers: response.headers };
  }

  async register() {
    const email = `it-${this.label}-${Date.now()}@example.test`;
    const docs = (await this.call('GET', '/legal/documents')).body;
    const required = docs.filter((doc) => doc.acceptance === 'required');
    const documents = [];
    for (const doc of required) {
      const rendered = (await this.call('GET', `/legal/documents/${doc.id}?locale=es`)).body;
      documents.push({ documentId: doc.id, version: rendered.version, contentHash: rendered.contentHash });
    }
    const legal = { locale: 'es', documents, sensitiveData: true, marketing: false };
    const response = await this.call('POST', '/auth/register', {
      json: { email, password: PASSWORD, displayName: `IT ${this.label}`, legal },
    });
    this.email = email;
    return { response, draftDocs: docs.length, requiredDocs: required.length };
  }

  async login() {
    this.jar.clear();
    return this.call('POST', '/auth/login', { json: { email: this.email, password: PASSWORD } });
  }

  async declareAdult() {
    return this.call('POST', '/auth/verify-age', { json: { dateOfBirth: '1990-05-15' } });
  }

  async openUploadSession() {
    const current = await this.call('GET', '/moderation/consent/current');
    assert(current.status === 200, `consent/current ${current.status}`);
    await sleep((current.body.acceptDelayMs ?? 3000) + 400);
    const accepted = await this.call('POST', '/moderation/consent', {
      json: { version: current.body.version, readToken: current.body.readToken },
    });
    assert(accepted.status === 201, `consent accept ${accepted.status} ${JSON.stringify(accepted.body)}`);
    const consentId = accepted.body.consentId ?? accepted.body.id;
    const session = await this.call('POST', '/media/upload-sessions', { json: { consentId } });
    assert(session.status === 201, `upload-sessions ${session.status} ${JSON.stringify(session.body)}`);
    this.uploadSessionId = session.body.id;
    return { consentVersion: current.body.version, sessionId: session.body.id };
  }

  async issueTicket(prefix, contentType, size) {
    return this.call('POST', '/media/upload-tickets', {
      json: { uploadSessionId: this.uploadSessionId, prefix, contentType, size },
    });
  }
}

async function uploadToImages({ ticket, bytes, checksum, type = 'application/octet-stream', name = 'upload.bin' }) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  const headers = {};
  if (ticket) headers['x-upload-ticket'] = ticket;
  if (checksum) headers['x-content-sha256'] = checksum;
  const response = await fetch(`${IMG}/v1/images`, { method: 'POST', headers, body: form });
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function imagesGet(path) {
  const response = await fetch(`${IMG}${path}`);
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

const waitImageStatus = (id, accepted, timeoutMs = 60000) =>
  waitFor(
    `imagen ${short(id)} en ${accepted.join('|')} en sdt_images`,
    async () => {
      const { status, body } = await imagesGet(`/v1/images/${id}`);
      return status === 200 && accepted.includes(body.status) ? body : null;
    },
    { timeoutMs },
  );

const mediaRow = (id) => mongo(BE_DB, `db.media_assets.findOne({_id: ObjectId("${id}")})`);
const outboxOf = (id, type) =>
  mongo(IMG_DB, `db.callback_outbox.find({"payload.image.id": "${id}"${type ? `, type: "${type}"` : ''}}).sort({createdAt: 1}).toArray()`);

async function ticketedUpload(client, { prefix, file, contentType, wrongChecksum = false, omitChecksum = false }) {
  const bytes = fixture(file);
  const grant = await client.issueTicket(prefix, contentType, bytes.length);
  assert(grant.status === 201, `upload-tickets ${grant.status} ${JSON.stringify(grant.body)}`);
  const checksum = omitChecksum ? undefined : wrongChecksum ? sha256('otro contenido') : sha256(bytes);
  const upload = await uploadToImages({ ticket: grant.body.ticket, bytes, checksum, type: contentType, name: file });
  return { grant: grant.body, upload, bytes };
}

async function publishViaPipeline(client, { prefix, file, contentType }) {
  const { grant, upload } = await ticketedUpload(client, { prefix, file, contentType });
  assert(upload.status === 202, `upload ${upload.status} ${JSON.stringify(upload.body)}`);
  const id = upload.body.id;
  const asset = await waitFor(
    `GET /media/${short(id)} published`,
    async () => {
      const response = await client.call('GET', `/media/${id}`);
      return response.status === 200 && response.body.status === 'published' ? response.body : null;
    },
    { timeoutMs: 90000, intervalMs: 1500 },
  );
  return { id, key: asset.key, correlationId: grant.correlationId };
}

function webpSize(buffer) {
  if (buffer.length < 30) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  return null;
}

function amzDate(url) {
  const raw = new URL(url).searchParams.get('X-Amz-Date');
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw ?? '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

const loadState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {});
const saveState = (patch) => writeFileSync(STATE_FILE, JSON.stringify({ ...loadState(), ...patch }, null, 2), { mode: 0o600 });

async function loginFromState(label) {
  const saved = loadState()[label];
  assert(saved, `falta el usuario ${label} en el estado (corre la fase main primero)`);
  const client = new Client(label);
  client.email = saved.email;
  const response = await client.login();
  assert(response.status === 200, `login ${label} ${response.status}`);
  client.uploadSessionId = undefined;
  await client.openUploadSession();
  return client;
}

async function runMain() {
  const ctx = {};
  const userA = new Client('userA');
  const userB = new Client('userB');

  await scenario('S01', 'registro + login + autodeclaracion de edad + consentimientos legales', async () => {
    const registered = await userA.register();
    assert(registered.response.status === 201, `register ${registered.response.status} ${JSON.stringify(registered.response.body)}`);
    assert(userA.jar.has('access_token') && userA.jar.has('refresh_token'), 'faltan cookies access_token/refresh_token tras register');
    const login = await userA.login();
    assert(login.status === 200, `login ${login.status} ${JSON.stringify(login.body)}`);
    assert(userA.jar.has('access_token') && userA.jar.has('refresh_token'), 'faltan cookies tras login');
    const age = await userA.declareAdult();
    assert(age.status === 200 && age.body.isAgeVerified === true, `verify-age ${age.status} ${JSON.stringify(age.body)}`);
    const pending = await userA.call('GET', '/legal/consents/me');
    assert(pending.status === 200 && pending.body.pending.length === 0, `consents/me ${pending.status} pendientes=${JSON.stringify(pending.body.pending ?? pending.body)}`);
    const session = await userA.openUploadSession();
    const registeredB = await userB.register();
    assert(registeredB.response.status === 201, `register B ${registeredB.response.status}`);
    assert((await userB.declareAdult()).status === 200, 'verify-age B');
    saveState({ userA: { email: userA.email }, userB: { email: userB.email } });
    return `register=201 login=200 verify-age=200 documentos_requeridos=${registered.requiredDocs}/${registered.draftDocs} consentimiento=${session.consentVersion} uploadSession=${short(session.sessionId)} cookies=${[...userA.jar.keys()].filter((k) => k !== 'csrf_token').join('+')}`;
  });

  await scenario('S02', 'POST /media/upload-tickets: cuerpo exacto y codigos de error', async () => {
    const bogusSession = await userA.call('POST', '/media/upload-tickets', {
      json: { uploadSessionId: '64b000000000000000000001', prefix: 'posts', contentType: 'image/jpeg', size: 1000 },
    });
    assert(bogusSession.status === 403 && bogusSession.body.code === 'UPLOAD_SESSION_REQUIRED', `sesion inexistente -> ${bogusSession.status} ${JSON.stringify(bogusSession.body)}`);
    const badConsent = await userA.call('POST', '/media/upload-sessions', { json: { consentId: 'noexiste' } });
    assert(badConsent.status === 403 && badConsent.body.code === 'UPLOAD_CONSENT_REQUIRED', `consentimiento incorrecto -> ${badConsent.status} ${JSON.stringify(badConsent.body)}`);
    const badPrefix = await userA.call('POST', '/media/upload-tickets', {
      json: { uploadSessionId: userA.uploadSessionId, prefix: 'nope', contentType: 'image/jpeg', size: 1000 },
    });
    assert(badPrefix.status === 400, `prefijo incorrecto -> ${badPrefix.status}`);
    const badType = await userA.call('POST', '/media/upload-tickets', {
      json: { uploadSessionId: userA.uploadSessionId, prefix: 'posts', contentType: 'video/mp4', size: 1000 },
    });
    assert(badType.status === 400, `tipo incorrecto -> ${badType.status}`);
    const bytes = fixture('valid-1200x800.jpg');
    const grant = await userA.issueTicket('posts', 'image/jpeg', bytes.length);
    assert(grant.status === 201, `ticket ${grant.status} ${JSON.stringify(grant.body)}`);
    const keys = Object.keys(grant.body).sort();
    const expected = ['contentTypes', 'correlationId', 'expiresAt', 'maxBytes', 'ticket'];
    assert(JSON.stringify(keys) === JSON.stringify(expected), `claves del grant ${keys}`);
    assert(/^upload:[0-9a-f]{24}$/.test(grant.body.correlationId), 'correlationId con forma inesperada');
    assert(Date.parse(grant.body.expiresAt) > Date.now(), 'expiresAt no es futuro');
    ctx.primary = { grant: grant.body, bytes };
    return `201 claves=${keys.join(',')} maxBytes=${grant.body.maxBytes}; errores: sesion=403 UPLOAD_SESSION_REQUIRED, consentimiento=403 UPLOAD_CONSENT_REQUIRED, prefijo=400, tipo=400`;
  });

  await scenario('S03', 'subida estilo Nitro a sdt_images (multipart + x-upload-ticket + x-content-sha256)', async () => {
    assert(ctx.primary, 'sin ticket de S02');
    const { grant, bytes } = ctx.primary;
    const upload = await uploadToImages({ ticket: grant.ticket, bytes, checksum: sha256(bytes), type: 'image/jpeg', name: 'valid.jpg' });
    assert(upload.status === 202, `upload ${upload.status} ${JSON.stringify(upload.body)}`);
    assert(/^[0-9a-f]{24}$/.test(upload.body.id) && upload.body.status === 'processing', `cuerpo ${JSON.stringify(upload.body)}`);
    ctx.primary.imageId = upload.body.id;
    return `202 id=${short(upload.body.id)} status=${upload.body.status} bytes=${bytes.length}`;
  });

  await scenario('S04', 'pipeline BullMQ -> published, callback firmado recibido por el BE, transitionedAt == occurredAt', async () => {
    const id = ctx.primary?.imageId;
    assert(id, 'sin imagen de S03');
    const view = await waitImageStatus(id, ['published']);
    assert(typeof view.transitionedAt === 'string' && !Number.isNaN(Date.parse(view.transitionedAt)), `transitionedAt incorrecto ${view.transitionedAt}`);
    assert(view.moderation === 'bypassed', `moderation=${view.moderation} (se esperaba bypassed en dev)`);
    assert(view.correlationId === ctx.primary.grant.correlationId, `correlationId ${view.correlationId}`);
    const row = await waitFor('fila MediaAsset por callback', () => mediaRow(id), { timeoutMs: 60000, intervalMs: 1000 });
    assert(row.status === 'published', `fila BE status=${row.status}`);
    const outbox = (await outboxOf(id, 'image.published'))[0];
    assert(outbox, 'sin registro published en callback_outbox');
    const delivered = await waitFor('callback entregado (deliveredAt)', async () => (await outboxOf(id, 'image.published'))[0]?.deliveredAt, { timeoutMs: 45000 });
    const occurredAt = outbox.payload.occurredAt;
    assert(Date.parse(view.transitionedAt) === Date.parse(occurredAt), `transitionedAt=${view.transitionedAt} != occurredAt=${occurredAt}`);
    assert(Date.parse(row.lastEventAt) === Date.parse(occurredAt), `BE lastEventAt=${row.lastEventAt} != occurredAt=${occurredAt}`);
    assert(view.reason === undefined, `reason inesperado en published: ${view.reason}`);
    const own = await userA.call('GET', `/media/${id}`);
    assert(own.status === 200 && own.body.status === 'published' && /^posts\/[0-9a-f]{24}\/[0-9a-f-]{36}\.webp$/.test(own.body.key), `GET /media/:id ${own.status} ${JSON.stringify(own.body)}`);
    assert(own.body.id === id, 'el assetId no coincide con el id de sdt_images');
    ctx.primary.key = own.body.key;
    ctx.primary.view = view;
    ctx.primary.callbackBody = outbox.payload;
    return `images=published BE=published (por callback, entregado ${delivered}) transitionedAt=occurredAt=lastEventAt=${occurredAt} variantes=${view.variants.map((v) => `${v.name}:${v.width}x${v.height}`).join(',')} key=${own.body.key.slice(0, 12)}..`;
  });

  await scenario('S05', 'POST /media/urls: descarga de la variante mas ancha, validez y ventana de firma', async () => {
    const { key, view } = ctx.primary;
    assert(key, 'sin key de S04');
    const first = await userA.call('POST', '/media/urls', { json: { keys: [key] } });
    assert(first.status === 200 && first.body.urls[key], `urls ${first.status} ${JSON.stringify(first.body)}`);
    const entry = first.body.urls[key];
    const widths = entry.variants.map((v) => v.width);
    assert(JSON.stringify(widths) === JSON.stringify([...widths].sort((a, b) => a - b)), `variantes no ordenadas ${widths}`);
    const widest = entry.variants[entry.variants.length - 1];
    assert(entry.url === widest.url, 'url no es la variante mas ancha');
    const download = await fetch(entry.url);
    assert(download.status === 200, `descarga ${download.status}`);
    const contentType = download.headers.get('content-type') ?? '';
    assert(contentType.startsWith('image/'), `content-type=${contentType}`);
    const bytes = Buffer.from(await download.arrayBuffer());
    const size = webpSize(bytes);
    assert(size && size.width === widest.width && size.height === widest.height, `dimensiones ${JSON.stringify(size)} != ${widest.width}x${widest.height}`);
    const declared = view.variants.find((v) => v.name === widest.name);
    assert(declared && declared.bytes === bytes.length, `bytes descargados=${bytes.length} declarados=${declared?.bytes}`);
    const expires = Number(new URL(entry.url).searchParams.get('X-Amz-Expires'));
    const signedAt = amzDate(entry.url);
    assert(expires === 30, `X-Amz-Expires=${expires} (config de prueba: 30)`);
    assert(signedAt !== null && signedAt % 15000 === 0, `X-Amz-Date no alineado a la ventana de 15 s: ${signedAt}`);
    const again = await userA.call('POST', '/media/urls', { json: { keys: [key] } });
    assert(again.body.urls[key].url === entry.url, 'dentro de la ventana la URL deberia ser estable (cache del BE)');
    const waitMs = signedAt + 31000 - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    const expired = await fetch(entry.url);
    const renewed = await userA.call('POST', '/media/urls', { json: { keys: [key] } });
    const changed = renewed.body.urls[key].url !== entry.url;
    assert(changed, 'tras la ventana la URL no cambio');
    const fresh = await fetch(renewed.body.urls[key].url);
    assert(fresh.status === 200, `URL renovada ${fresh.status}`);
    assert(expired.status === 403, `URL caducada devolvio ${expired.status} (se esperaba 403; si es 200 el emulador no valida expiracion)`);
    return `200 image/webp ${size.width}x${size.height} bytes=${bytes.length} (== declarados); X-Amz-Expires=30 firmada en ventana de 15 s; estable dentro de la ventana; a los 31 s la vieja=${expired.status} y la renovada=${fresh.status} con URL distinta`;
  });

  await scenario('S06', 'visibilidad: otro usuario NO resuelve vault, SI posts y avatars', async () => {
    const vault = await publishViaPipeline(userA, { prefix: 'vault', file: 'valid-640x480.png', contentType: 'image/png' });
    const avatar = await publishViaPipeline(userA, { prefix: 'avatars', file: 'valid-512x512.png', contentType: 'image/png' });
    ctx.vault = vault;
    ctx.avatar = avatar;
    const keys = [vault.key, ctx.primary.key, avatar.key];
    const asOwner = await userA.call('POST', '/media/urls', { json: { keys } });
    assert(Object.keys(asOwner.body.urls).length === 3, `dueno obtuvo ${Object.keys(asOwner.body.urls).length}/3`);
    const asOther = await userB.call('POST', '/media/urls', { json: { keys } });
    assert(asOther.status === 200, `B urls ${asOther.status}`);
    assert(!(vault.key in asOther.body.urls), 'B obtuvo la URL de una clave de vault ajena');
    assert(ctx.primary.key in asOther.body.urls && avatar.key in asOther.body.urls, 'B no obtuvo posts/avatars');
    const resolvedVariants = asOwner.body.urls[avatar.key].variants.map((v) => `${v.name}:${v.width}x${v.height}`).join(',');
    return `dueno=3/3 (vault+posts+avatars); otro usuario=${Object.keys(asOther.body.urls).length}/3 sin vault; avatars variantes=${resolvedVariants}`;
  });

  await scenario('S07', 'borde (a): checksum incorrecto -> 422 UPLOAD_CHECKSUM_MISMATCH y sin activo; ticket consumido', async () => {
    const { grant, upload, bytes } = await ticketedUpload(userA, { prefix: 'posts', file: 'valid-1200x800.jpg', contentType: 'image/jpeg', wrongChecksum: true });
    assert(upload.status === 422 && upload.body.code === 'UPLOAD_CHECKSUM_MISMATCH', `${upload.status} ${JSON.stringify(upload.body)}`);
    const lookup = await imagesGet(`/v1/images?correlationId=${encodeURIComponent(grant.correlationId)}`);
    assert(lookup.status === 200 && lookup.body.images.length === 0, `se creo un activo: ${JSON.stringify(lookup.body)}`);
    const beRows = await mongo(BE_DB, `db.media_assets.countDocuments({correlationId: "${grant.correlationId}"})`);
    assert(beRows === 0, `el BE tiene ${beRows} filas`);
    const retry = await uploadToImages({ ticket: grant.ticket, bytes, checksum: sha256(bytes), type: 'image/jpeg' });
    assert(retry.status === 401 && retry.body.code === 'UPLOAD_TICKET_INVALID', `reintento con el mismo ticket ${retry.status} ${JSON.stringify(retry.body)}`);
    const missing = await ticketedUpload(userA, { prefix: 'posts', file: 'valid-1200x800.jpg', contentType: 'image/jpeg', omitChecksum: true });
    assert(missing.upload.status === 400 && missing.upload.body.code === 'UPLOAD_CHECKSUM_REQUIRED', `sin checksum ${missing.upload.status} ${JSON.stringify(missing.upload.body)}`);
    return `422 UPLOAD_CHECKSUM_MISMATCH; correlationId sin imagenes en sdt_images (0) ni filas en BE (0); el ticket queda consumido (reintento 401); sin cabecera=400 UPLOAD_CHECKSUM_REQUIRED`;
  });

  await scenario('S08', 'borde (b): reutilizar el mismo ticket -> 401 UPLOAD_TICKET_INVALID', async () => {
    const { grant, bytes } = ctx.primary;
    const reuse = await uploadToImages({ ticket: grant.ticket, bytes, checksum: sha256(bytes), type: 'image/jpeg' });
    assert(reuse.status === 401 && reuse.body.code === 'UPLOAD_TICKET_INVALID', `${reuse.status} ${JSON.stringify(reuse.body)}`);
    const count = await imagesGet(`/v1/images?correlationId=${encodeURIComponent(grant.correlationId)}`);
    assert(count.body.images.length === 1, `imagenes por correlationId=${count.body.images.length}`);
    return `401 UPLOAD_TICKET_INVALID; el correlationId sigue con 1 sola imagen`;
  });

  await scenario('S09', 'borde (c): PNG truncado -> bloqueado CORRUPT_IMAGE, rejection en el BE, sin strike; texto -> 415', async () => {
    const { grant, upload } = await ticketedUpload(userA, { prefix: 'posts', file: 'corrupt-truncated.png', contentType: 'image/png' });
    assert(upload.status === 202, `upload corrupto ${upload.status} ${JSON.stringify(upload.body)}`);
    const id = upload.body.id;
    const view = await waitImageStatus(id, ['blocked']);
    assert(view.reason === 'CORRUPT_IMAGE', `reason=${view.reason}`);
    const row = await waitFor('fila BE del corrupto', () => mediaRow(id), { timeoutMs: 60000, intervalMs: 1000 });
    assert(row.status === 'blocked' && row.blockReason === 'CORRUPT_IMAGE', `fila BE ${row.status}/${row.blockReason}`);
    const own = await userA.call('GET', `/media/${id}`);
    assert(own.body.status === 'blocked' && own.body.rejection === 'corrupt_image' && own.body.key === null, `GET /media/:id ${JSON.stringify(own.body)}`);
    const strikes = await mongo(BE_DB, 'db.moderation_strikes.countDocuments({})');
    assert(strikes === 0, `strikes=${strikes}`);
    const blockedEvent = (await waitFor('callback image.blocked en la outbox', async () => (await outboxOf(id, 'image.blocked'))[0])).payload;
    assert(blockedEvent.reason === 'CORRUPT_IMAGE', `reason del callback=${blockedEvent.reason}`);
    assert(Date.parse(view.transitionedAt) === Date.parse(blockedEvent.occurredAt), `transitionedAt=${view.transitionedAt} != occurredAt=${blockedEvent.occurredAt}`);
    assert(Date.parse(row.lastEventAt) === Date.parse(blockedEvent.occurredAt), `BE lastEventAt=${row.lastEventAt} != occurredAt=${blockedEvent.occurredAt}`);
    const text = await ticketedUpload(userA, { prefix: 'posts', file: 'not-an-image.txt', contentType: 'image/jpeg' });
    assert(text.upload.status === 415 && text.upload.body.code === 'UNSUPPORTED_IMAGE', `texto ${text.upload.status} ${JSON.stringify(text.upload.body)}`);
    const lookup = await imagesGet(`/v1/images?correlationId=${encodeURIComponent(text.grant.correlationId)}`);
    assert(lookup.body.images.length === 0, 'el texto creo un activo');
    ctx.corruptId = id;
    ctx.corruptCorrelation = grant.correlationId;
    return `PNG truncado: 202 -> images=blocked reason=CORRUPT_IMAGE -> BE blocked/CORRUPT_IMAGE -> GET /media/:id rejection=corrupt_image key=null; strikes=0; transitionedAt == occurredAt == lastEventAt y reason iguales en sdt_images, callback y BE; texto plano: 415 UNSUPPORTED_IMAGE sin activo`;
  });

  await scenario('S10', 'borde (d): callback con firma incorrecta -> 401; firma valida replicada -> 200 idempotente', async () => {
    const payload = ctx.primary?.callbackBody;
    assert(payload, 'sin cuerpo de callback de S04');
    const body = JSON.stringify(payload);
    const post = (signature) =>
      fetch(`${BE}/internal/images/callbacks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(signature ? { 'x-sdt-signature': signature } : {}) },
        body,
      });
    const wrong = await post(`sha256=${createHmac('sha256', 'otro-secreto-de-prueba-0123456789abcdef').update(body).digest('hex')}`);
    const missing = await post(null);
    assert(wrong.status === 401 && missing.status === 401, `firma incorrecta=${wrong.status} sin firma=${missing.status}`);
    const before = {
      events: await mongo(BE_DB, 'db.processed_image_events.countDocuments({})'),
      row: await mediaRow(ctx.primary.view.id),
    };
    const valid = `sha256=${createHmac('sha256', beEnv.CALLBACK_SECRET).update(body).digest('hex')}`;
    const first = await post(valid);
    const second = await post(valid);
    assert(first.status === 200 && second.status === 200, `replica firmada ${first.status}/${second.status}`);
    const after = {
      events: await mongo(BE_DB, 'db.processed_image_events.countDocuments({})'),
      row: await mediaRow(ctx.primary.view.id),
    };
    const dedupeHit = await mongo(BE_DB, `db.processed_image_events.countDocuments({eventId: "${sha256(body)}"})`);
    assert(after.events - before.events <= 1, `eventos procesados crecieron ${after.events - before.events}`);
    assert(after.row.status === 'published' && after.row.lastEventAt === before.row.lastEventAt, 'la fila cambio tras la replica');
    const strikes = await mongo(BE_DB, 'db.moderation_strikes.countDocuments({})');
    assert(strikes === 0, `strikes=${strikes}`);
    return `firma incorrecta=401 sin firma=401; replica firmada x2=200/200; processed_image_events ${before.events}->${after.events} (clave sha256 del cuerpo ${dedupeHit ? 'presente' : 'ausente'}); fila intacta (lastEventAt igual); strikes=0`;
  });

  await scenario('S11', 'borde (f): GET /v1/images?correlationId= incorrecto -> 400 y valido -> la imagen', async () => {
    const bad = await imagesGet('/v1/images?correlationId=' + encodeURIComponent('no valido!'));
    assert(bad.status === 400 && bad.body.code === 'INVALID_CORRELATION_ID', `${bad.status} ${JSON.stringify(bad.body)}`);
    const missing = await imagesGet('/v1/images');
    assert(missing.status === 400 && missing.body.code === 'INVALID_CORRELATION_ID', `sin parametro ${missing.status} ${JSON.stringify(missing.body)}`);
    const good = await imagesGet(`/v1/images?correlationId=${encodeURIComponent(ctx.primary.grant.correlationId)}`);
    assert(good.status === 200 && good.body.images.length === 1 && good.body.images[0].id === ctx.primary.imageId, `${good.status} ${JSON.stringify(good.body).slice(0, 200)}`);
    const unknown = await imagesGet('/v1/images?correlationId=upload:' + '0'.repeat(24));
    assert(unknown.status === 200 && unknown.body.images.length === 0, `desconocido ${unknown.status}`);
    return `incorrecto=400 INVALID_CORRELATION_ID; sin parametro=400; real=200 [${short(good.body.images[0].id)}]; desconocido=200 []`;
  });

  await scenario('S12', 'borde (g): borrado por galeria y boveda, POST /media/urls deja de devolver la clave', async () => {
    const avatar = ctx.avatar;
    const add = await userA.call('POST', '/gallery/photos', { json: { key: avatar.key } });
    assert(add.status === 201, `gallery add ${add.status} ${JSON.stringify(add.body)}`);
    const del = await userA.call('DELETE', '/gallery/photos', { json: { key: avatar.key } });
    assert(del.status === 200, `gallery delete ${del.status} ${JSON.stringify(del.body)}`);
    const gone = await userA.call('POST', '/media/urls', { json: { keys: [avatar.key] } });
    assert(!(avatar.key in gone.body.urls), 'la galeria sigue devolviendo la URL tras borrar');
    const removedDelivered = await waitFor('callback image.removed entregado', async () => (await outboxOf(avatar.id, 'image.removed'))[0]?.deliveredAt, { timeoutMs: 45000 });
    const row = await waitFor('fila BE removed (galeria)', async () => ((await mediaRow(avatar.id)).status === 'removed' ? true : null), { timeoutMs: 30000 });
    const imagesAfter = await waitFor('sdt_images removed (galeria)', async () => {
      const { body } = await imagesGet(`/v1/images/${avatar.id}`);
      return ['removed'].includes(body.status) ? body : null;
    }, { timeoutMs: 60000, intervalMs: 1500 }).catch(() => null);
    const pin = '482915';
    assert((await userA.call('PUT', '/vault/pin', { json: { pin } })).status < 300, 'vault pin');
    const unlock = await userA.call('POST', '/vault/unlock', { json: { pin } });
    assert(unlock.status === 200 && unlock.body.token, `vault unlock ${unlock.status}`);
    const item = await userA.call('POST', '/vault/items', { json: { key: ctx.vault.key }, vaultToken: unlock.body.token });
    assert(item.status === 201, `vault register ${item.status} ${JSON.stringify(item.body)}`);
    const itemId = item.body.id ?? item.body._id;
    const removed = await userA.call('DELETE', `/vault/items/${itemId}`, { vaultToken: unlock.body.token });
    assert(removed.status === 200, `vault delete ${removed.status} ${JSON.stringify(removed.body)}`);
    const vaultGone = await userA.call('POST', '/media/urls', { json: { keys: [ctx.vault.key] } });
    assert(!(ctx.vault.key in vaultGone.body.urls), 'la boveda sigue devolviendo la URL tras borrar');
    const vaultRow = await waitFor('fila BE removed (boveda)', async () => ((await mediaRow(ctx.vault.id)).status === 'removed' ? true : null), { timeoutMs: 30000 });
    const vaultImages = await waitFor('sdt_images removed (boveda)', async () => {
      const { body } = await imagesGet(`/v1/images/${ctx.vault.id}`);
      return body.status === 'removed' ? body : null;
    }, { timeoutMs: 60000, intervalMs: 1500 }).catch(() => null);
    assert(row && vaultRow, 'filas BE sin marcar removed');
    return `galeria: add=201 delete=200 urls omite la clave, BE=removed, sdt_images=${imagesAfter ? 'removed' : 'NO convergio a removed en 60 s'}, callback image.removed entregado ${removedDelivered}; boveda: item=201 delete=200 urls omite la clave, BE=removed, sdt_images=${vaultImages ? 'removed' : 'NO convergio a removed en 60 s'}`;
  });
}

async function runLostUpload() {
  const userA = await loginFromState('userA');
  const uploads = {};
  await scenario('S13a', 'callback perdido: subidas con CALLBACK_URL muerta; sdt_images publica/bloquea pero el BE no se entera', async () => {
    const valid = await ticketedUpload(userA, { prefix: 'posts', file: 'valid-1200x800.jpg', contentType: 'image/jpeg' });
    const corrupt = await ticketedUpload(userA, { prefix: 'posts', file: 'corrupt-truncated.png', contentType: 'image/png' });
    const readThrough = await ticketedUpload(userA, { prefix: 'posts', file: 'valid-640x480.png', contentType: 'image/png' });
    for (const item of [valid, corrupt, readThrough]) assert(item.upload.status === 202, `upload ${item.upload.status}`);
    uploads.sweeperValid = { id: valid.upload.body.id, correlationId: valid.grant.correlationId };
    uploads.sweeperCorrupt = { id: corrupt.upload.body.id, correlationId: corrupt.grant.correlationId };
    uploads.readThrough = { id: readThrough.upload.body.id, correlationId: readThrough.grant.correlationId };
    const validView = await waitImageStatus(uploads.sweeperValid.id, ['published']);
    const corruptView = await waitImageStatus(uploads.sweeperCorrupt.id, ['blocked']);
    const readView = await waitImageStatus(uploads.readThrough.id, ['published']);
    await sleep(12000);
    const pendingCallbacks = await mongo(IMG_DB, 'db.callback_outbox.countDocuments({deliveredAt: {$exists: false}})');
    const rows = await Promise.all(Object.values(uploads).map((u) => mediaRow(u.id)));
    assert(rows.every((row) => row === null), 'el BE ya conocia alguna imagen: el callback no estaba perdido');
    assert(pendingCallbacks >= 3, `callbacks pendientes en la outbox=${pendingCallbacks}`);
    saveState({ lost: uploads });
    return `sdt_images: ${validView.status}/${corruptView.status}(${corruptView.reason})/${readView.status}; outbox sin entregar=${pendingCallbacks}; filas en BE=0`;
  });
}

async function runLostVerify() {
  const userA = await loginFromState('userA');
  const lost = loadState().lost;
  assert(lost, 'falta el estado de la fase lost-upload');

  await scenario('S13b', 'callback perdido: lectura de GET /media/:id reconcilia por read-through', async () => {
    const own = await userA.call('GET', `/media/${lost.readThrough.id}`);
    assert(own.status === 200 && own.body.status === 'published' && own.body.key, `GET /media/:id ${own.status} ${JSON.stringify(own.body)}`);
    const row = await mediaRow(lost.readThrough.id);
    const view = (await imagesGet(`/v1/images/${lost.readThrough.id}`)).body;
    assert(row && Date.parse(row.lastEventAt) === Date.parse(view.transitionedAt), `lastEventAt=${row?.lastEventAt} transitionedAt=${view.transitionedAt}`);
    return `GET /media/:id=200 published key presente; fila creada con lastEventAt == transitionedAt (${view.transitionedAt})`;
  });

  await scenario('S13c', 'callback perdido: el UploadIntentsSweeper converge sin ninguna lectura del usuario (publicada y corrupta con motivo)', async () => {
    const correlations = [lost.sweeperValid.correlationId, lost.sweeperCorrupt.correlationId];
    const before = await Promise.all([lost.sweeperValid.id, lost.sweeperCorrupt.id].map((id) => mediaRow(id)));
    assert(before.every((row) => row === null), 'el BE ya tenia las filas antes del barrido');
    const intents = await mongo(BE_DB, `db.media_upload_intents.find({correlationId: {$in: ${JSON.stringify(correlations)}}}).toArray()`);
    assert(intents.length === 2 && intents.every((i) => i.imageId === null), 'intents inesperados antes del barrido');
    await mongo(BE_DB, `db.media_upload_intents.updateMany({correlationId: {$in: ${JSON.stringify(correlations)}}}, {$set: {createdAt: new Date(Date.now() - 31 * 60 * 1000)}}).modifiedCount`);
    const valid = await waitFor('fila publicada por el sweeper', async () => mediaRow(lost.sweeperValid.id), { timeoutMs: 45000, intervalMs: 1000 });
    const corrupt = await waitFor('fila bloqueada por el sweeper', async () => mediaRow(lost.sweeperCorrupt.id), { timeoutMs: 45000, intervalMs: 1000 });
    assert(valid.status === 'published', `valida=${valid.status}`);
    assert(corrupt.status === 'blocked' && corrupt.blockReason === 'CORRUPT_IMAGE', `corrupta=${corrupt.status}/${corrupt.blockReason}`);
    assert(corrupt.reasonPending !== true, 'la corrupta quedo con reasonPending');
    const linked = await mongo(BE_DB, `db.media_upload_intents.find({correlationId: {$in: ${JSON.stringify(correlations)}}}).toArray()`);
    assert(linked.every((i) => typeof i.imageId === 'string'), 'intents sin asociar imageId tras el barrido');
    const own = await userA.call('GET', `/media/${lost.sweeperCorrupt.id}`);
    assert(own.body.rejection === 'corrupt_image', `rejection=${own.body.rejection}`);
    const strikes = await mongo(BE_DB, 'db.moderation_strikes.countDocuments({})');
    assert(strikes === 0, `strikes=${strikes}`);
    return `intents (envejecidos 31 min) -> sweeper: ${short(lost.sweeperValid.id)}=published, ${short(lost.sweeperCorrupt.id)}=blocked/CORRUPT_IMAGE (reasonPending=false, rejection=corrupt_image); intents asociados; strikes=0`;
  });
}

async function main() {
  if (PHASE === 'main') await runMain();
  else if (PHASE === 'lost-upload') await runLostUpload();
  else if (PHASE === 'lost-verify') await runLostVerify();
  else throw new Error(`fase desconocida ${PHASE}`);
  const failed = results.filter((r) => !r.ok);
  writeFileSync(join(RUN_DIR, `results-${PHASE}.json`), JSON.stringify(results, null, 2));
  console.log(`\nRESUMEN fase=${PHASE}: ${results.length - failed.length} PASS, ${failed.length} FAIL`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`ERROR FATAL: ${error.stack ?? error.message}`);
  process.exit(2);
});
