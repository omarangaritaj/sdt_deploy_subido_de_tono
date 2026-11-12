import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, argument, here, openUploadSession, runInContainer, uploadAndPublish } from './lib.mjs';

const ONLY = argument('email', '');
const LIMIT = Number(argument('limit', '0'));

const pool = JSON.parse(readFileSync(join(here, 'posts', 'manifest.json'), 'utf8'));

let cursor = 0;
const nextImage = () => pool[cursor++ % pool.length];

const imagesPerPost = (index) => {
  if (index % 9 === 0) return 3;
  if (index % 4 === 0) return 2;
  return 1;
};

const mediaOf = (key, image) => ({ key, type: 'image', width: image.width, height: image.height, isExplicit: false });

const processAuthor = async (author, postOffset) => {
  const [session] = JSON.parse(runInContainer('mint-sessions.cjs', ['0', author.email]));
  const client = new Client(session.token);
  const uploadSessionId = await openUploadSession(client);
  const attachments = [];
  for (const [position, postId] of author.postIds.entries()) {
    const media = [];
    for (let count = 0; count < imagesPerPost(postOffset + position); count++) {
      const image = nextImage();
      const key = await uploadAndPublish(client, uploadSessionId, 'posts', join(here, 'posts', image.file));
      media.push(mediaOf(key, image));
    }
    attachments.push({ postId, media });
  }
  const { updated } = JSON.parse(runInContainer('attach-post-media.cjs', [JSON.stringify(attachments)]));
  return { email: author.email, posts: attachments.length, updated, attachments };
};

const main = async () => {
  let authors = JSON.parse(runInContainer('list-post-authors.cjs', [ONLY]));
  if (LIMIT > 0) authors = authors.slice(0, LIMIT);
  const total = authors.reduce((sum, author) => sum + author.postIds.length, 0);
  console.log(`Autores: ${authors.length}, posts sin imagen: ${total}, imágenes en el pool: ${pool.length}`);
  const done = [];
  const failed = [];
  let offset = 0;
  for (const author of authors) {
    try {
      const result = await processAuthor(author, offset);
      done.push(result);
      console.log(`OK    ${author.email} (${result.updated}/${result.posts} posts)`);
    } catch (error) {
      const reason = error.cause ? `${error.message} (${error.cause.message ?? error.cause.code})` : error.message;
      failed.push({ email: author.email, error: reason });
      console.log(`FALLO ${author.email}: ${reason}`);
    }
    offset += author.postIds.length;
  }
  writeFileSync(join(here, 'last-post-run.json'), JSON.stringify({ done, failed }, null, 2));
  console.log(`Terminado: ${done.length} autores ok, ${failed.length} con error`);
  process.exitCode = failed.length ? 1 : 0;
};

await main();
