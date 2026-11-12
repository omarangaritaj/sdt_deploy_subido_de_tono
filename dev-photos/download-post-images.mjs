import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argument, here, sleep } from './lib.mjs';

const TARGET = Number(argument('count', '120'));
const WIDTH = 1080;
const CATEGORY = argument('category', 'Category:Featured pictures on Wikimedia Commons');
const API = 'https://commons.wikimedia.org/w/api.php';
const HEADERS = { 'user-agent': 'sdt-dev-photos/1.0 (local development fixtures)' };
const PAUSE_MS = 400;
const outputDir = join(here, 'posts');

const apiGet = async (params) => {
  const url = `${API}?${new URLSearchParams({ format: 'json', ...params })}`;
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`Commons API ${response.status}`);
  return response.json();
};

const listCandidates = async () => {
  const titles = [];
  let cursor;
  while (titles.length < TARGET * 3) {
    const body = await apiGet({
      action: 'query',
      list: 'categorymembers',
      cmtitle: CATEGORY,
      cmtype: 'file',
      cmlimit: '200',
      ...(cursor && { cmcontinue: cursor }),
    });
    titles.push(...body.query.categorymembers.map((member) => member.title).filter((title) => /\.jpe?g$/i.test(title)));
    cursor = body.continue?.cmcontinue;
    if (!cursor) break;
  }
  return titles;
};

const describe = async (title) => {
  const body = await apiGet({
    action: 'query',
    titles: title,
    prop: 'imageinfo',
    iiprop: 'url|extmetadata',
    iiurlwidth: String(WIDTH),
    iiextmetadatafilter: 'LicenseShortName|Artist',
  });
  const [page] = Object.values(body.query.pages);
  const info = page.imageinfo?.[0];
  if (!info?.thumburl) return null;
  return {
    title,
    url: info.thumburl,
    width: info.thumbwidth,
    height: info.thumbheight,
    license: info.extmetadata?.LicenseShortName?.value ?? 'desconocida',
    artist: (info.extmetadata?.Artist?.value ?? '').replace(/<[^>]*>/g, '').trim(),
    page: info.descriptionurl,
  };
};

const download = async (url, file) => {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.byteLength < 5000) throw new Error('archivo demasiado pequeño');
  writeFileSync(file, data);
};

const main = async () => {
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  const candidates = await listCandidates();
  console.log(`Candidatas en ${CATEGORY}: ${candidates.length}`);
  const manifest = [];
  for (const title of candidates) {
    if (manifest.length >= TARGET) break;
    try {
      const info = await describe(title);
      if (!info) continue;
      const index = manifest.length;
      await download(info.url, join(outputDir, `${index}.jpg`));
      manifest.push({ file: `${index}.jpg`, ...info });
      console.log(`OK ${index} ${title}`);
    } catch (error) {
      console.log(`SALTADA ${title}: ${error.message}`);
    }
    await sleep(PAUSE_MS);
  }
  writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Descargadas: ${manifest.length}`);
};

await main();
