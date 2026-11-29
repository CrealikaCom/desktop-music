import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MusicError, writeJson } from './storage.js';

export function mediaUrl(session, env = process.env) {
  if (session?.mode !== 'signed-in' || !session.user?.sub) return null;
  const url = env.CREALIKA_MEDIA_URL || (session.issuer === 'https://crealika.com/auth' ? 'https://media.crealika.com' : null);
  return url && session.resources?.includes(url) ? url : null;
}

export function createPublishing({ dir, tracks, token, version }) {
  const pending = new Map();

  function receipt(session, id) {
    const account = createHash('sha256').update(JSON.stringify([session.issuer, session.user.sub])).digest('hex');
    return path.join(dir, account, id + '.json');
  }

  async function readReceipt(file) {
    return fs.readFile(file, 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  }

  async function publish(session, base, track, file) {
    const previous = await readReceipt(file);
    if (previous) return previous;

    const access = (await token(base))?.access_token;
    let claims;
    if (typeof access === 'string') {
      try {
        claims = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'));
      } catch {
        // The media API requires a JWT access token.
      }
    }
    if (claims?.iss !== session.issuer || claims?.sub !== session.user.sub) {
      throw new MusicError(401, 'sign_in', 'Sign in again in Crealika Desktop to use the Media Library.');
    }

    const headers = { authorization: 'Bearer ' + access, 'user-agent': 'CrealikaDesktopMusic/' + version };
    async function call(endpoint, method, body, type = 'application/json') {
      const url = new URL(endpoint, base);
      if (url.origin !== new URL(base).origin) throw new Error('Media Library returned an invalid upload address.');
      const res = await fetch(url, {
        method, headers: { ...headers, 'content-type': type }, body,
        signal: AbortSignal.timeout(120000), redirect: 'error',
      });
      const value = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new MusicError(res.status === 401 || res.status === 403 ? res.status : 502,
          'media_upload', 'Media Library: ' + (value.error || 'HTTP ' + res.status));
      }
      return value;
    }

    const bytes = await fs.readFile(tracks.audioPath(track.id));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upload = await call('/api/v1/uploads', 'POST', JSON.stringify({
      size: bytes.length, sha256, filename: track.id + '.mp3',
    }));
    if (typeof upload.uploadId !== 'string' || !Number.isSafeInteger(upload.chunkSize) || upload.chunkSize <= 0
        || upload.chunks !== Math.ceil(bytes.length / upload.chunkSize) || typeof upload.chunkPath !== 'string' || !upload.chunkPath.includes('{index}')) {
      throw new Error('Media Library returned an invalid upload session.');
    }
    for (let i = 0; i < upload.chunks; i++) {
      await call(upload.chunkPath.replace('{index}', String(i)), 'PUT',
        bytes.subarray(i * upload.chunkSize, (i + 1) * upload.chunkSize), 'application/octet-stream');
    }
    const asset = await call('/api/v1/uploads/' + encodeURIComponent(upload.uploadId) + '/complete', 'POST', JSON.stringify({
      title: track.caption.slice(0, 120).toWellFormed(),
      durationMs: Math.round(track.duration * 1000),
      metadata: {
        generator: 'Crealika Desktop Music', generatorVersion: version,
        model: track.modelName, prompt: track.caption, lyrics: track.lyrics,
        seed: track.seed, loop: track.loop, bpm: track.bpm, key: track.key,
      },
    }));
    if (typeof asset.id !== 'string' || !asset.id) throw new Error('Media Library did not return an asset ID.');
    const result = { assetId: asset.id };
    await writeJson(file, result);
    return result;
  }

  return {
    async published(session, id) {
      return mediaUrl(session) ? Boolean(await readReceipt(receipt(session, id))) : false;
    },
    async upload(session, track) {
      const base = mediaUrl(session);
      if (!base) throw new MusicError(403, 'sign_in', 'Sign in with Crealika ID in Crealika Desktop to use the Media Library.');
      const file = receipt(session, track.id);
      if (pending.has(file)) return pending.get(file);
      const upload = publish(session, base, track, file).catch((error) => {
        if (error instanceof MusicError) throw error;
        console.error(error);
        throw new MusicError(502, 'media_upload', 'Could not save the track to the Media Library.');
      }).finally(() => pending.delete(file));
      pending.set(file, upload);
      return upload;
    },
  };
}
