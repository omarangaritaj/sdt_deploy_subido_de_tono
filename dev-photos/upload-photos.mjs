import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, argument, here, openUploadSession, runInContainer, uploadAndPublish } from './lib.mjs';

const LIMIT = argument('limit', '0');
const ONLY = argument('email', '');
const POOL_SIZE = 100;

const mintSessions = () => JSON.parse(runInContainer('mint-sessions.cjs', [LIMIT, ONLY]));

const cursors = { men: 0, women: 0 };
const nextPhoto = (pool) => join(here, pool, `${cursors[pool]++ % POOL_SIZE}.jpg`);

const poolFor = (gender, position) => {
  if (gender === 'male') return 'men';
  if (gender === 'female') return 'women';
  return position % 2 === 0 ? 'women' : 'men';
};

const photosFor = (session) =>
  Array.from({ length: session.photoCount }, (_, position) =>
    nextPhoto(poolFor(session.memberGenders[position % Math.max(session.memberGenders.length, 1)], position)),
  );

const restoreProfile = async (session) => {
  const client = new Client(session.token);
  const uploadSessionId = await openUploadSession(client);
  const files = photosFor(session);
  const keys = [];
  for (const file of files) keys.push(await uploadAndPublish(client, uploadSessionId, 'avatars', file));
  await client.graphql('mutation($input: UpdateOwnProfileInput!) { updateOwnProfile(input: $input) { profilePhotos } }', {
    input: { profilePhotos: keys },
  });
  return { email: session.email, profileId: session.profileId, files: files.map((file) => file.slice(here.length + 1)), keys };
};

const main = async () => {
  const sessions = mintSessions();
  console.log(`Perfiles a procesar: ${sessions.length}`);
  const done = [];
  const failed = [];
  for (const session of sessions) {
    try {
      const result = await restoreProfile(session);
      done.push(result);
      console.log(`OK    ${session.email} (${result.keys.length} fotos)`);
    } catch (error) {
      failed.push({ email: session.email, error: error.message });
      console.log(`FALLO ${session.email}: ${error.message}`);
    }
  }
  writeFileSync(join(here, 'last-run.json'), JSON.stringify({ done, failed }, null, 2));
  console.log(`Terminado: ${done.length} ok, ${failed.length} con error`);
  process.exitCode = failed.length ? 1 : 0;
};

await main();
