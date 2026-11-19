import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));

export const argument = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
};

export const argumentList = (name) =>
  process.argv.filter((value) => value.startsWith(`--${name}=`)).map((value) => value.slice(name.length + 3));

export const BACKEND = argument('backend', 'http://127.0.0.1:3000/api/v1');
export const IMAGES = argument('images', 'http://127.0.0.1:3002');
export const CONTAINER = argument('container', 'sdt_dev_backend');

const LEGAL_LOCALE = 'es';
const POLL_ATTEMPTS = 40;
const POLL_INTERVAL_MS = 500;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RETRY_ATTEMPTS = 4;
const RETRY_DELAY_MS = 1500;

const isTransportError = (error) => error?.message === 'fetch failed';

const withRetry = async (operation) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransportError(error) || attempt >= RETRY_ATTEMPTS) throw error;
      await sleep(RETRY_DELAY_MS * attempt);
    }
  }
};

export const runInContainer = (script, args, input) =>
  execFileSync('docker', ['exec', '-i', '-w', '/home/node/app', CONTAINER, 'node', '-', ...args], {
    input: input ?? readFileSync(join(here, script)),
    maxBuffer: 64 * 1024 * 1024,
  }).toString();

export class Client {
  constructor(token) {
    this.token = token;
    this.csrf = '';
  }

  cookies() {
    return `access_token=${this.token}${this.csrf ? `; csrf_token=${this.csrf}` : ''}`;
  }

  async prime() {
    const response = await fetch(`${BACKEND}/media`, { headers: { cookie: this.cookies() } });
    const raw = response.headers.getSetCookie().find((value) => value.startsWith('csrf_token='));
    if (!raw) throw new Error('El backend no entregó csrf_token');
    this.csrf = raw.split(';')[0].slice('csrf_token='.length);
  }

  graphql(query, variables) {
    return withRetry(() => this.graphqlOnce(query, variables));
  }

  async graphqlOnce(query, variables) {
    const response = await fetch(`${BACKEND}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: this.cookies(),
        'x-csrf-token': this.csrf,
        'apollo-require-preflight': 'true',
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json();
    if (body.errors?.length) throw new Error(`GraphQL: ${body.errors.map((error) => error.message).join('; ')}`);
    return body.data;
  }

  async rest(path, body) {
    const response = await fetch(`${BACKEND}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.cookies(), 'x-csrf-token': this.csrf },
      body: JSON.stringify(body),
    });
    const parsed = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`POST ${path} -> ${response.status} ${JSON.stringify(parsed)}`);
    return parsed.data ?? parsed;
  }
}

const ensureLegalDocuments = async (client) => {
  const { myLegalConsents } = await client.graphql('query { myLegalConsents { pending { documentId version } } }');
  if (myLegalConsents.pending.length === 0) return;
  const documents = [];
  for (const { documentId, version } of myLegalConsents.pending) {
    const { legalDocument } = await client.graphql(
      'query($id: String!, $locale: String) { legalDocument(id: $id, locale: $locale) { contentHash version } }',
      { id: documentId, locale: LEGAL_LOCALE },
    );
    documents.push({ documentId, version: legalDocument.version ?? version, contentHash: legalDocument.contentHash });
  }
  await client.graphql(
    'mutation($input: LegalSubmissionInput!) { acceptLegalDocuments(input: $input) { accepted { terms } } }',
    { input: { locale: LEGAL_LOCALE, documents, sensitiveData: true, marketing: false } },
  );
};

const ensureConsent = async (client) => {
  const { moderationConsentStatus: status } = await client.graphql(
    'query { moderationConsentStatus { version accepted consentId } }',
  );
  if (status.accepted && status.consentId) return status.consentId;
  const { currentModerationConsent: current } = await client.graphql(
    'query { currentModerationConsent { version readToken acceptDelayMs } }',
  );
  await sleep(current.acceptDelayMs + 250);
  const { acceptModerationConsent: accepted } = await client.graphql(
    'mutation($input: AcceptModerationConsentInput!) { acceptModerationConsent(input: $input) { consentId } }',
    { input: { version: current.version, readToken: current.readToken } },
  );
  return accepted.consentId;
};

export const openUploadSession = async (client) => {
  await client.prime();
  await ensureLegalDocuments(client);
  const consentId = await ensureConsent(client);
  const { openUploadSession: session } = await client.graphql(
    'mutation($input: OpenUploadSessionInput!) { openUploadSession(input: $input) { id } }',
    { input: { consentId } },
  );
  return session.id;
};

const uploadImage = async (client, uploadSessionId, prefix, file) => {
  const data = readFileSync(file);
  const grant = await client.rest('/media/upload-tickets', {
    uploadSessionId,
    prefix,
    contentType: 'image/jpeg',
    size: data.byteLength,
  });
  const form = new FormData();
  form.append('file', new Blob([data], { type: 'image/jpeg' }), 'upload');
  const response = await fetch(`${IMAGES}/v1/images`, {
    method: 'POST',
    body: form,
    headers: {
      'x-upload-ticket': grant.ticket,
      'x-content-sha256': createHash('sha256').update(data).digest('hex'),
    },
  });
  if (response.status !== 202) throw new Error(`sdt_images ${response.status}: ${await response.text()}`);
  return (await response.json()).id;
};

const waitPublished = async (client, assetId) => {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    const { ownMediaAsset: asset } = await client.graphql(
      'query($assetId: ID!) { ownMediaAsset(assetId: $assetId) { status key } }',
      { assetId },
    );
    if (asset.status === 'published' && asset.key) return asset.key;
    if (['blocked', 'removed', 'pending_review'].includes(asset.status)) {
      throw new Error(`La imagen ${assetId} quedó en estado ${asset.status}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`La imagen ${assetId} no se publicó a tiempo`);
};

export const uploadAndPublish = (client, uploadSessionId, prefix, file) =>
  withRetry(async () => waitPublished(client, await uploadImage(client, uploadSessionId, prefix, file)));
