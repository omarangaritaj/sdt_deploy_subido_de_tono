import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { argument, argumentList, here, sleep } from './lib.mjs';

const TARGET = Number(argument('count', '120'));
const WIDTH = Number(argument('width', '1080'));
const OUT = argument('out', 'posts');
const CATEGORIES = argumentList('category').flatMap((value) => value.split('|')).map((value) => value.trim()).filter(Boolean);
const SOURCES = CATEGORIES.length ? CATEGORIES : ['Category:Featured pictures on Wikimedia Commons'];
const SEED = Number(argument('seed', '7'));
const API = 'https://commons.wikimedia.org/w/api.php';
const HEADERS = { 'user-agent': 'dev-photo-fixtures/1.0 (local development fixtures; free-licensed images only)' };
const PAUSE_MS = 700;
const MAX_ATTEMPTS = 6;
const CANDIDATES_PER_SOURCE = 600;
const outputDir = isAbsolute(OUT) ? OUT : join(here, OUT);

const BLOCKED_WORDS = new RegExp(
  [
    'nude',
    'naked',
    'nudity',
    'topless',
    'erotic',
    'sex',
    'porn',
    'fetish',
    'bdsm',
    'lingerie',
    'underwear',
    'bikini',
    'swimsuit',
    'child',
    'children',
    'kid',
    'kids',
    'boy',
    'boys',
    'girl',
    'girls',
    'baby',
    'babies',
    'infant',
    'toddler',
    'teen',
    'teenager',
    'minor',
    'pupil',
    'pupils',
    'schoolchildren',
    'school',
    'kindergarten',
    'youth',
    'juvenile',
    'family',
    'son',
    'daughter',
  ].map((word) => `\\b${word}\\b`).join('|'),
  'i',
);

const apiGet = async (params) => {
  const url = `${API}?${new URLSearchParams({ format: 'json', ...params })}`;
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { headers: HEADERS });
    if (response.ok) return response.json();
    if (attempt >= MAX_ATTEMPTS || ![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(`Commons API ${response.status}`);
    }
    const waited = Number(response.headers.get('retry-after')) || attempt * 15;
    console.log(`Commons API ${response.status}, espero ${waited}s`);
    await sleep(waited * 1000);
  }
};

const random = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

const shuffled = (items, seed) => {
  const next = random(seed);
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(next() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
};

const listCategory = async (category) => {
  const titles = [];
  let cursor;
  while (titles.length < CANDIDATES_PER_SOURCE) {
    const body = await apiGet({
      action: 'query',
      list: 'categorymembers',
      cmtitle: category,
      cmtype: 'file',
      cmlimit: '200',
      ...(cursor && { cmcontinue: cursor }),
    });
    titles.push(...body.query.categorymembers.map((member) => member.title));
    cursor = body.continue?.cmcontinue;
    await sleep(PAUSE_MS);
    if (!cursor) break;
  }
  return titles.filter((title) => /\.jpe?g$/i.test(title) && !BLOCKED_WORDS.test(title));
};

const listCandidates = async () => {
  const queues = [];
  for (const [index, category] of SOURCES.entries()) {
    const titles = await listCategory(category);
    console.log(`Candidatas en ${category}: ${titles.length}`);
    queues.push({ category, titles: shuffled(titles, SEED + index) });
  }
  return queues;
};

const plainText = (value) => (value ?? '').replace(/<[^>]*>/g, '').trim();

const describe = async (title, category) => {
  const body = await apiGet({
    action: 'query',
    titles: title,
    prop: 'imageinfo|categories',
    cllimit: 'max',
    iiprop: 'url|extmetadata',
    iiurlwidth: String(WIDTH),
    iiextmetadatafilter: 'LicenseShortName|Artist|ImageDescription',
  });
  const [page] = Object.values(body.query.pages);
  const info = page.imageinfo?.[0];
  if (!info?.thumburl) return null;
  const labels = [...(page.categories ?? []).map((entry) => entry.title), plainText(info.extmetadata?.ImageDescription?.value)];
  if (labels.some((label) => BLOCKED_WORDS.test(label))) return null;
  return {
    title,
    category,
    url: info.thumburl,
    license: info.extmetadata?.LicenseShortName?.value ?? 'desconocida',
    artist: plainText(info.extmetadata?.Artist?.value),
    page: info.descriptionurl,
  };
};

const jpegSize = (data) => {
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) return null;
    const marker = data[offset + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + data.readUInt16BE(offset + 2);
  }
  return null;
};

const download = async (url, file) => {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { headers: HEADERS });
    if (response.ok) {
      const data = Buffer.from(await response.arrayBuffer());
      if (data.byteLength < 5000) throw new Error('archivo demasiado pequeño');
      const size = jpegSize(data);
      if (!size) throw new Error('no es un JPEG legible');
      writeFileSync(file, data);
      return size;
    }
    if (attempt >= MAX_ATTEMPTS || ![429, 500, 502, 503, 504].includes(response.status)) throw new Error(`${response.status}`);
    await sleep((Number(response.headers.get('retry-after')) || attempt * 15) * 1000);
  }
};

const main = async () => {
  const queues = await listCandidates();
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  const manifest = [];
  const seen = new Set();
  while (manifest.length < TARGET && queues.some((queue) => queue.titles.length)) {
    for (const queue of queues) {
      if (manifest.length >= TARGET) break;
      const title = queue.titles.shift();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      try {
        const info = await describe(title, queue.category);
        if (!info) {
          console.log(`DESCARTADA ${title}`);
          continue;
        }
        const index = manifest.length;
        const { width, height } = await download(info.url, join(outputDir, `${index}.jpg`));
        manifest.push({ file: `${index}.jpg`, ...info, width, height });
        console.log(`OK ${index} ${title}`);
      } catch (error) {
        console.log(`SALTADA ${title}: ${error.message}`);
      }
      await sleep(PAUSE_MS);
    }
  }
  writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Descargadas: ${manifest.length}`);
};

await main();
