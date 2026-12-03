import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MusicError, stat, writeJson } from './storage.js';

export async function createModels({ catalog, dir, verificationFile }) {
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  const filesFor = (model) => Object.values(model.files).map((key) => catalog.files[key]);
  for (const file of Object.values(catalog.files)) {
    const url = new URL(file.url);
    if (!/^[\w-]+$/.test(file.dir) || !/^[\w.-]+\.gguf$/.test(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0
        || !/^[a-f0-9]{64}$/.test(file.sha256)
        || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
      throw new Error('Invalid model file in catalog.');
    }
  }
  if (!byId.size || byId.size !== catalog.models.length
      || catalog.models.some((model) => !filesFor(model).every(Boolean))) throw new Error('Invalid model in catalog.');

  const previous = await fs.readFile(verificationFile, 'utf8').then(JSON.parse).catch(() => null);
  const verified = Object.assign(Object.create(null), previous);
  const target = (file) => path.join(dir, file.dir, file.name);
  let job = null;
  let failure = null;

  async function isReady(file) {
    const current = await stat(target(file));
    const record = verified[file.name];
    return Boolean(current?.isFile() && current.size === file.size && record?.sha256 === file.sha256
      && record.mtimeMs === current.mtimeMs && record.ctimeMs === current.ctimeMs);
  }

  async function markVerified(file) {
    const { mtimeMs, ctimeMs } = await fs.stat(target(file));
    verified[file.name] = { sha256: file.sha256, mtimeMs, ctimeMs };
    try {
      await writeJson(verificationFile, verified);
    } catch (error) {
      delete verified[file.name];
      throw error;
    }
  }

  async function hashFromDisk(file, hash, active) {
    for await (const chunk of createReadStream(file, { signal: active.controller.signal })) {
      hash.update(chunk);
      active.received += chunk.length;
    }
  }

  async function downloadFile(file, active) {
    const { signal } = active.controller;
    const destination = target(file);
    const part = destination + '.part';
    const start = active.received;
    active.file = file.name;
    active.stage = 'checking';

    if ((await stat(destination))?.size === file.size) {
      const hash = createHash('sha256');
      await hashFromDisk(destination, hash, active);
      if (hash.digest('hex') === file.sha256) return markVerified(file);
      active.received = start;
      await fs.rm(destination);
    }

    let have = (await stat(part))?.size ?? 0;
    if (have > file.size) {
      await fs.rm(part);
      have = 0;
    }
    const hash = createHash('sha256');
    if (have) await hashFromDisk(part, hash, active);
    active.stage = 'downloading';
    if (have < file.size) {
      const headers = have ? { Range: 'bytes=' + have + '-' } : {};
      const response = await fetch(file.url, { headers, signal });
      if (have && response.status === 200) {
        await response.body?.cancel();
        await fs.rm(part);
        active.received = start;
        return downloadFile(file, active);
      }
      const expectedRange = 'bytes ' + have + '-' + (file.size - 1) + '/' + file.size;
      const valid = have
        ? response.status === 206 && response.headers.get('content-range') === expectedRange
        : response.status === 200;
      if (!valid || !response.body) {
        await response.body?.cancel();
        throw new Error(file.name + ': unexpected download response (HTTP ' + response.status + ')');
      }
      await pipeline(Readable.fromWeb(response.body), new Transform({
        transform(chunk, encoding, callback) {
          if (have + chunk.length > file.size) return callback(new Error(file.name + ': download is larger than expected'));
          have += chunk.length;
          active.received += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
      }), createWriteStream(part, { flags: have ? 'a' : 'w' }), { signal });
    }
    if (have !== file.size) throw new Error(file.name + ': download is incomplete');
    if (hash.digest('hex') !== file.sha256) {
      await fs.rm(part);
      throw new Error(file.name + ': SHA-256 mismatch. Download again to retry.');
    }
    signal.throwIfAborted();
    await fs.rename(part, destination);
    await markVerified(file);
  }

  async function run(active, model) {
    try {
      const missing = [];
      let required = 0;
      for (const file of filesFor(model)) {
        active.controller.signal.throwIfAborted();
        await fs.mkdir(path.dirname(target(file)), { recursive: true });
        if (await isReady(file)) continue;
        missing.push(file);
        const partial = (await stat(target(file) + '.part'))?.size ?? 0;
        if ((await stat(target(file)))?.size !== file.size) required += file.size - Math.min(partial, file.size);
      }
      active.total = missing.reduce((size, file) => size + file.size, 0);
      const { bavail, bsize } = await fs.statfs(dir);
      if (bavail * bsize < required) throw new Error('There is not enough disk space to download this model.');
      for (const file of missing) {
        active.controller.signal.throwIfAborted();
        await downloadFile(file, active);
      }
    } catch (error) {
      if (!active.controller.signal.aborted) failure = { model: model.id, stage: 'failed', error: error.message };
    } finally {
      job = null;
    }
  }

  return {
    model: (id) => byId.get(id),
    async ready(model) {
      return (await Promise.all(filesFor(model).map(isReady))).every(Boolean);
    },
    async status() {
      const ready = new Map(await Promise.all(Object.values(catalog.files).map(async (file) => [file.name, await isReady(file)])));
      return {
        dir,
        models: catalog.models.map((model) => {
          const files = filesFor(model);
          const { id, name, description, engine, sources, license } = model;
          return {
            id, name, description, engine, sources, license,
            size: files.reduce((size, file) => size + file.size, 0),
            missingBytes: files.reduce((size, file) => size + (ready.get(file.name) ? 0 : file.size), 0),
            ready: files.every((file) => ready.get(file.name)),
          };
        }),
        download: job ? { model: job.model, file: job.file, stage: job.stage, received: job.received, total: job.total } : failure,
      };
    },
    download(id) {
      const model = byId.get(id);
      if (!model) throw new MusicError(404, 'unknown_model', 'This model is not in the catalog.');
      if (job?.model === id) return;
      if (job) throw new MusicError(409, 'download_busy', 'Another model is downloading.');
      failure = null;
      job = { model: id, file: null, stage: 'checking', received: 0, total: 0, controller: new AbortController() };
      job.done = run(job, model);
    },
    async pause() {
      const active = job;
      if (!active) return;
      active.controller.abort();
      await active.done;
    },
    // The files of a model by what the engine uses them for.
    paths(model) {
      return Object.fromEntries(Object.entries(model.files).map(([role, key]) => [role, target(catalog.files[key])]));
    },
  };
}
