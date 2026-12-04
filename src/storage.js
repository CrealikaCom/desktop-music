import fs from 'node:fs/promises';
import path from 'node:path';

export class MusicError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function stat(file) {
  return fs.stat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export const TRACK_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function createTracks(dir) {
  const audioPath = (id) => path.join(dir, id + '.mp3');
  const infoPath = (id) => path.join(dir, id + '.json');

  async function get(id) {
    if (!TRACK_ID.test(id) || !(await stat(audioPath(id)))?.isFile()) return null;
    return fs.readFile(infoPath(id), 'utf8').then(JSON.parse).catch(() => null);
  }

  return {
    audioPath,
    get,
    async list({ q, model, page, limit }) {
      const names = await fs.readdir(dir).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      const matches = [];
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      // Read in batches to bound filesystem operations in large libraries.
      for (let i = 0; i < names.length; i += 32) {
        const entries = await Promise.all(names.slice(i, i + 32)
          .filter((name) => name.endsWith('.json')).map((name) => get(name.slice(0, -5))));
        for (const track of entries) {
          if (!track || (model && track.model !== model)) continue;
          const text = [track.caption, track.lyrics, track.modelName].join(' ').toLowerCase();
          if (words.every((word) => text.includes(word))) matches.push(track);
        }
      }
      matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      const offset = (page - 1) * limit;
      return { tracks: matches.slice(offset, offset + limit), total: matches.length, page, limit };
    },
    async remove(id) {
      await fs.rm(audioPath(id), { force: true });
      await fs.rm(infoPath(id), { force: true });
    },
    async save(track, from, signal) {
      await fs.mkdir(dir, { recursive: true });
      const audio = audioPath(track.id);
      const temporary = audio + '.tmp';
      try {
        await fs.copyFile(from, temporary);
        await writeJson(infoPath(track.id), track);
        signal.throwIfAborted();
        await fs.rename(temporary, audio);
      } catch (error) {
        await fs.rm(infoPath(track.id), { force: true });
        throw error;
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
  };
}
