import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, argument, here, openUploadSession, runInContainer, uploadAndPublish } from './lib.mjs';

const LIMIT = Number(argument('limit', '0'));
const ONLY = argument('email', '');
const APPLY = process.argv.includes('--apply');
const PORTRAIT_POOL_SIZE = 100;

const gallery = JSON.parse(readFileSync(join(here, 'gallery', 'manifest.json'), 'utf8'));

const cursors = { men: 0, women: 0, gallery: 0 };

const nextPortrait = (pool) => join(here, pool, `${cursors[pool]++ % PORTRAIT_POOL_SIZE}.jpg`);
const nextGalleryImage = () => join(here, 'gallery', gallery[cursors.gallery++ % gallery.length].file);

const portraitPool = (gender, position) => {
  if (gender === 'male') return 'men';
  if (gender === 'female') return 'women';
  return position % 2 === 0 ? 'women' : 'men';
};

const listPending = () => JSON.parse(runInContainer('list-placeholder-photos.cjs', [ONLY]));

const mintToken = (email) => JSON.parse(runInContainer('mint-sessions.cjs', ['0', email]))[0].token;

const applyKeys = (payload) => JSON.parse(runInContainer('apply-photo-keys.cjs', [JSON.stringify(payload)]));

const photoFile = (photo, pending) =>
  photo.isProfile ? nextPortrait(portraitPool(pending.memberGenders[0], pending.photos.indexOf(photo))) : nextGalleryImage();

const restoreProfile = async (pending) => {
  const client = new Client(mintToken(pending.email));
  const uploadSessionId = await openUploadSession(client);
  const replaced = { photos: [], members: [] };
  let failure = null;
  try {
    for (const photo of pending.photos) {
      const file = photoFile(photo, pending);
      const newKey = await uploadAndPublish(client, uploadSessionId, 'photos', file);
      replaced.photos.push({
        photoId: photo.photoId,
        oldKey: photo.key,
        newKey,
        isProfile: photo.isProfile,
        file: file.slice(here.length + 1),
      });
    }
    for (const member of pending.members) {
      const file = nextPortrait(portraitPool(member.gender, member.index));
      const newKey = await uploadAndPublish(client, uploadSessionId, 'avatars', file);
      replaced.members.push({ index: member.index, oldKey: member.key, newKey, file: file.slice(here.length + 1) });
    }
  } catch (error) {
    failure = error;
  }
  const counts = applyKeys({ profileId: pending.profileId, ...replaced });
  if (failure) throw failure;
  return { email: pending.email, profileId: pending.profileId, counts, replaced };
};

const describePending = (pendingList) => {
  const photos = pendingList.reduce((sum, item) => sum + item.photos.length, 0);
  const members = pendingList.reduce((sum, item) => sum + item.members.length, 0);
  return { photos, members };
};

const main = async () => {
  let pendingList = listPending();
  if (LIMIT > 0) pendingList = pendingList.slice(0, LIMIT);
  const { photos, members } = describePending(pendingList);
  console.log(`Perfiles con placeholders: ${pendingList.length}, fotos: ${photos}, avatares de integrantes: ${members}`);
  if (!APPLY) {
    console.log('Simulación: no se subió nada. Repite con --apply para subir y reemplazar las claves.');
    return;
  }
  const done = [];
  const failed = [];
  for (const pending of pendingList) {
    try {
      const result = await restoreProfile(pending);
      done.push(result);
      console.log(`OK    ${pending.email} (${result.counts.photos} fotos, ${result.counts.members} integrantes)`);
    } catch (error) {
      failed.push({ email: pending.email, error: error.message });
      console.log(`FALLO ${pending.email}: ${error.message}`);
    }
  }
  writeFileSync(join(here, 'last-run.json'), JSON.stringify({ done, failed }, null, 2));
  console.log(`Terminado: ${done.length} ok, ${failed.length} con error`);
  process.exitCode = failed.length ? 1 : 0;
};

await main();
