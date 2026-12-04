import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  accessToken, launcherGet, preferences, preferencesMeta, readEnv, readJson, sendJson,
  sendText, serve, servicesRoute, serveUiCore, setPreferences,
} from './lib/crealika-service.js';
import { createEngines } from './src/engine.js';
import { createGeneration } from './src/generation.js';
import { createPublishing, mediaUrl } from './src/media.js';
import { createModels } from './src/models.js';
import { createTracks, MusicError, stat, TRACK_ID, writeJson } from './src/storage.js';

const cfg = readEnv();
const local = (file) => new URL(file, import.meta.url);
const manifest = JSON.parse(await fs.readFile(local('./crealika-service.json'), 'utf8'));
const catalog = JSON.parse(await fs.readFile(process.env.CREALIKA_MUSIC_CATALOG || local('./models.json'), 'utf8'));
const modelsDir = cfg.modelsDir ?? path.join(cfg.home, 'models');
const models = await createModels({ catalog, dir: modelsDir, verificationFile: path.join(cfg.dataDir, 'models-verified.json') });
const engines = createEngines({ dir: cfg.enginesDir ?? path.join(cfg.home, 'engines') });
const tracks = createTracks(cfg.outputDir);
const generator = createGeneration({ engines, models, tracks, device: process.env.CREALIKA_MUSIC_DEVICE });
const publishing = createPublishing({
  dir: path.join(cfg.dataDir, 'publications'), tracks, token: (base) => accessToken(cfg, base), version: manifest.version,
});
const playerFile = path.join(cfg.dataDir, 'player.json');
const player = await stat(playerFile) ? JSON.parse(await fs.readFile(playerFile, 'utf8')) : { tone: 'green' };
const session = () => launcherGet(cfg, '/v1/session');

process.on('exit', () => engines.terminate());

const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

const TONES = new Set(['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'cycle']);

function rangeOf(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const pair = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!pair || (!pair[1] && !pair[2])) return null;
  const start = pair[1] ? Number(pair[1]) : Math.max(0, size - Number(pair[2]));
  const end = pair[1] && pair[2] ? Math.min(size - 1, Number(pair[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

async function sendAudio(req, res, track) {
  const file = tracks.audioPath(track.id);
  const info = await stat(file);
  if (!info?.isFile() || !info.size) return sendText(res, 404, 'Track not found.');
  const range = rangeOf(req.headers.range, info.size);
  if (!range) {
    res.writeHead(416, { 'content-range': 'bytes */' + info.size });
    return res.end();
  }
  const { start, end } = range;
  const headers = {
    'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'cache-control': 'private, no-cache',
    'content-length': end - start + 1,
  };
  if (req.headers.range) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + info.size;
  res.writeHead(req.headers.range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file, range), res).catch((error) => {
    if (!res.destroyed) throw error;
  });
}

async function withPublication(account, track) {
  return { ...track, published: await publishing.published(account, track.id) };
}

async function json(req) {
  try {
    return await readJson(req, 32768);
  } catch {
    throw new MusicError(400, 'invalid_json', 'Invalid request body.');
  }
}

async function route(req, res, url) {
  const { pathname, searchParams } = url;
  const { method } = req;
  if (method === 'GET' && await serveUiCore(res, pathname)) return;
  if (await servicesRoute(cfg, req, res, url)) return;
  const file = STATIC.get(pathname);
  if (file && method === 'GET') {
    let body = await fs.readFile(local('./public/' + file[0]), 'utf8');
    if (pathname === '/') body = body.replace('<!--preferences-->', preferencesMeta(await preferences(cfg)));
    res.writeHead(200, {
      'content-type': file[1],
      'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    return res.end(body);
  }

  if (pathname === '/api/state' && method === 'GET') {
    const [account, prefs, modelState, engineState] = await Promise.all([
      session().catch(() => null), preferences(cfg), models.status(), engines.status(),
    ]);
    return sendJson(res, 200, {
      user: account?.user ? {
        name: account.user.username ?? account.user.name ?? account.user.sub,
        id: createHash('sha256').update(JSON.stringify([account.issuer, account.user.sub])).digest('hex'),
      } : null,
      media: Boolean(mediaUrl(account)),
      preferences: prefs, ...modelState, outputDir: cfg.outputDir, engines: engineState, generation: generator.current(),
      tone: player.tone,
    });
  }
  if (pathname === '/api/preferences' && method === 'PUT') {
    const value = await json(req);
    // The Music interface is in English. Preserve the launcher language preference when applying a theme.
    const current = await preferences(cfg);
    return sendJson(res, 200, await setPreferences(cfg, { locale: current.locale, theme: value?.theme }));
  }
  if (pathname === '/api/player' && method === 'PUT') {
    const { tone } = await json(req) ?? {};
    if (!TONES.has(tone)) throw new MusicError(400, 'invalid_tone', 'Unknown player colour.');
    player.tone = tone;
    await writeJson(playerFile, player);
    return sendJson(res, 200, player);
  }
  const modelId = /^\/api\/models\/([a-z0-9.-]+)\/download$/.exec(pathname)?.[1];
  if (modelId && method === 'POST') {
    models.download(modelId);
    return sendJson(res, 202, { download: (await models.status()).download });
  }
  if (pathname === '/api/download/pause' && method === 'POST') {
    await models.pause();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/generate' && method === 'POST') {
    return sendJson(res, 202, generator.start(await json(req)));
  }
  if (pathname === '/api/generate/cancel' && method === 'POST') {
    return sendJson(res, 200, await generator.cancel());
  }
  if (pathname === '/api/tracks' && method === 'GET') {
    const integer = (key, fallback, max) => Math.min(max, Math.max(1, Number.parseInt(searchParams.get(key), 10) || fallback));
    const [result, account] = await Promise.all([
      tracks.list({
        q: (searchParams.get('q') ?? '').slice(0, 200), model: searchParams.get('model'),
        page: integer('page', 1, 1e7), limit: integer('limit', 12, 100),
      }),
      session().catch(() => null),
    ]);
    result.tracks = await Promise.all(result.tracks.map((track) => withPublication(account, track)));
    return sendJson(res, 200, result);
  }
  const match = /^\/api\/tracks\/([^/]+)(?:\/(audio|media))?$/.exec(pathname);
  if (match && TRACK_ID.test(match[1])) {
    const track = await tracks.get(match[1]);
    if (track && !match[2] && method === 'GET') return sendJson(res, 200, await withPublication(await session().catch(() => null), track));
    if (track && !match[2] && method === 'DELETE') {
      await tracks.remove(track.id);
      return sendJson(res, 200, { ok: true });
    }
    if (track && match[2] === 'audio' && ['GET', 'HEAD'].includes(method)) return sendAudio(req, res, track);
    if (track && match[2] === 'media' && method === 'POST') {
      return sendJson(res, 200, await publishing.upload(await session(), track));
    }
  }
  return sendText(res, 404, 'Not found.');
}

serve(cfg, async (req, res, url) => {
  try {
    return await route(req, res, url);
  } catch (error) {
    if (error instanceof MusicError) return sendJson(res, error.status, { error: error.code, message: error.message });
    throw error;
  }
});
