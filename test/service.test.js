import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createGeneration } from '../src/generation.js';
import { gaplessMp3, makeLoop, songLoop } from '../src/loop.js';
import { mixWav, resampleWav, wavDuration } from '../src/mix.js';
import { createModels } from '../src/models.js';

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-music-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(t, handle) {
  const server = http.createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function bodyOf(req) {
  const data = [];
  for await (const chunk of req) data.push(chunk);
  return Buffer.concat(data);
}

function reply(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('Desktop session, private playback and account-scoped MP3 publication', { timeout: 20000 }, async (t) => {
  const tmp = await tempDir(t);
  const output = path.join(tmp, 'output');
  await fs.mkdir(output);
  const id = '12345678-1234-4321-a123-123456789abc';
  const audio = Buffer.from('ID3 fixture bytes');
  await fs.writeFile(path.join(output, id + '.mp3'), audio);
  await fs.writeFile(path.join(output, id + '.json'), JSON.stringify({
    id, caption: 'Jazz piano', lyrics: '', model: 'ace-step-1.5', modelName: 'ACE-Step 1.5 Turbo',
    createdAt: '2026-01-01T00:00:00Z', duration: 15, loop: false, seed: 8,
  }));

  let subject = null;
  let tokenSubject = null;
  let uploads = 0;
  let received = [];
  const errors = [];
  const issuer = 'https://crealika.com/auth';
  function accessToken() {
    const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: tokenSubject ?? subject })).toString('base64url');
    return 'header.' + payload + '.signature';
  }

  const base = await listen(t, async (req, res) => {
    const url = new URL(req.url, base);
    try {
      if (url.pathname.startsWith('/v1/')) assert.equal(req.headers.authorization, 'Bearer host-token');
      if (url.pathname === '/v1/preferences') return reply(res, { locale: 'en', theme: 'dark' });
      if (url.pathname === '/v1/services') return reply(res, { services: [{ id: 'music', current: true }] });
      if (url.pathname === '/v1/session') {
        return reply(res, subject
          ? { mode: 'signed-in', issuer, user: { sub: subject, username: 'listener' }, resources: [base] }
          : { mode: 'guest' });
      }
      if (url.pathname === '/v1/token') {
        assert.equal(url.searchParams.get('resource'), base);
        return reply(res, { access_token: accessToken() });
      }
      assert.equal(req.headers.authorization, 'Bearer ' + accessToken());
      if (url.pathname === '/api/v1/uploads') {
        const input = JSON.parse(await bodyOf(req));
        assert.deepEqual(input, { filename: id + '.mp3', size: audio.length, sha256: createHash('sha256').update(audio).digest('hex') });
        uploads++;
        received = [];
        return reply(res, { uploadId: 'receipt', chunkSize: 10, chunks: 2, chunkPath: '/upload/{index}?t=fixture' }, 201);
      }
      if (/^\/upload\/\d$/.test(url.pathname)) {
        assert.equal(url.searchParams.get('t'), 'fixture');
        const content = await bodyOf(req);
        assert.equal(Number(req.headers['content-length']), content.length);
        received.push(content);
        return reply(res, {});
      }
      assert.equal(url.pathname, '/api/v1/uploads/receipt/complete');
      assert.deepEqual(Buffer.concat(received), audio);
      const input = JSON.parse(await bodyOf(req));
      assert.equal(input.title, 'Jazz piano');
      assert.equal(input.durationMs, 15000);
      assert.equal(input.metadata.generator, 'Crealika Desktop Music');
      return reply(res, { id: 'music-asset-' + uploads }, 201);
    } catch (error) {
      errors.push(error);
      return reply(res, { error: error.message }, 400);
    }
  });
  const proc = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: {
      ...process.env, CREALIKA_HOME: tmp, CREALIKA_OUTPUT_DIR: output, CREALIKA_DATA_DIR: path.join(tmp, 'data'),
      CREALIKA_SERVICE_ID: 'music', CREALIKA_SERVICE_SECRET: 'launch-secret', CREALIKA_LAUNCHER_TOKEN: 'host-token',
      CREALIKA_LAUNCHER_URL: base, CREALIKA_MEDIA_URL: base,
    },
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    proc.kill();
    await exited;
  });
  const ready = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    proc.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const line = /^CREALIKA_READY ([^\n]+)\n/m.exec(stdout);
      if (line) resolve('http://127.0.0.1:' + JSON.parse(line[1]).port);
    });
    proc.on('error', reject);
    proc.on('exit', () => reject(new Error('Service exited: ' + stderr)));
  });
  assert.equal((await fetch(ready + '/api/state')).status, 403);
  const launch = await fetch(ready + '/crealika/launch?secret=launch-secret', { redirect: 'manual' });
  assert.equal(launch.status, 303);
  const cookie = launch.headers.get('set-cookie').split(';')[0];
  const request = (endpoint, init = {}) => fetch(ready + endpoint, { ...init, headers: { cookie, origin: ready, ...init.headers } });
  assert.match(await (await request('/')).text(), /Generate music/);
  const state = await (await request('/api/state')).json();
  assert.equal(state.media, false);
  assert.equal(state.models.length, 4);
  assert.deepEqual(Object.keys(state.engines), ['ace-step', 'yue2', 'magenta']);
  assert.equal(state.engines.magenta.accompany, true);
  assert.equal(state.engines.magenta.lyrics, false);
  assert.equal(state.tone, 'green');
  const setTone = async (tone) => (await request('/api/player', { method: 'PUT', body: JSON.stringify({ tone }) })).status;
  assert.equal(await setTone('plaid'), 400);
  assert.equal(await setTone('cycle'), 200);
  assert.equal((await (await request('/api/state')).json()).tone, 'cycle');
  const list = async (query = '') => (await request('/api/tracks?' + query)).json();
  assert.equal((await list('q=PIANO+jazz')).total, 1);
  assert.equal((await list('model=ace-step-1.5-xl')).total, 0);
  assert.equal((await (await request('/api/tracks/' + id)).json()).published, false);
  const stream = '/api/tracks/' + id + '/audio';
  const part = await request(stream, { headers: { range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/' + audio.length);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), audio.subarray(2, 6));
  assert.equal((await request(stream, { headers: { range: 'bytes=999-' } })).status, 416);

  const publish = () => request('/api/tracks/' + id + '/media', { method: 'POST' });
  assert.equal((await publish()).status, 403);
  subject = 'listener-one';
  tokenSubject = 'listener-two';
  assert.equal((await publish()).status, 401);
  tokenSubject = null;
  assert.equal((await (await request('/api/state')).json()).media, true);
  const first = await Promise.all([publish(), publish()]);
  assert.deepEqual(await Promise.all(first.map((response) => response.json())), [{ assetId: 'music-asset-1' }, { assetId: 'music-asset-1' }]);
  assert.equal((await list()).tracks[0].published, true);
  assert.equal(uploads, 1);
  subject = 'listener-two';
  assert.equal((await list()).tracks[0].published, false);
  assert.deepEqual(await (await publish()).json(), { assetId: 'music-asset-2' });
  assert.equal((await list()).tracks[0].published, true);

  const remove = async () => (await request('/api/tracks/' + id, { method: 'DELETE' })).status;
  assert.equal(await remove(), 200);
  assert.equal((await list()).total, 0);
  assert.equal((await request(stream)).status, 404);
  assert.equal(await remove(), 404);
  assert.deepEqual(errors, []);
});

test('downloads resume partial files and reuse verified weights across models', { timeout: 10000 }, async (t) => {
  const tmp = await tempDir(t);
  const content = Buffer.from('model bytes');
  const ranges = [];
  const base = await listen(t, (req, res) => {
    const start = Number(req.headers.range?.match(/\d+/)?.[0] ?? 0);
    ranges.push(start);
    if (start) res.writeHead(206, { 'content-range': 'bytes ' + start + '-' + (content.length - 1) + '/' + content.length });
    res.end(content.subarray(start));
  });
  const files = Object.fromEntries(['encoder', 'planner', 'vae', 'standard', 'xl'].map((key) => [
    key, { dir: 'engine', name: key + '.gguf', url: base + '/model', size: content.length, sha256: createHash('sha256').update(content).digest('hex') },
  ]));
  const options = {
    catalog: { files, models: ['standard', 'xl'].map((id) => ({ id, files: { encoder: 'encoder', planner: 'planner', vae: 'vae', synth: id } })) },
    dir: tmp, verificationFile: path.join(tmp, 'verified.json'),
  };
  await fs.mkdir(path.join(tmp, 'engine'));
  await fs.writeFile(path.join(tmp, 'engine', 'encoder.gguf.part'), content.subarray(0, 3));
  const db = await createModels(options);
  async function download(id) {
    db.download(id);
    for (;;) {
      const { download: status } = await db.status();
      if (!status) return;
      assert.notEqual(status.stage, 'failed', status.error);
      await delay(10);
    }
  }
  await download('standard');
  assert.deepEqual(ranges, [3, 0, 0, 0]);
  await download('xl');
  assert.deepEqual(ranges, [3, 0, 0, 0, 0]);
  const restarted = await createModels(options);
  assert.equal(await restarted.ready(restarted.model('xl')), true);
  await fs.writeFile(path.join(tmp, 'engine', 'encoder.gguf'), Buffer.alloc(content.length));
  assert.equal(await restarted.ready(restarted.model('xl')), false);
});

// A stereo WAV file with 1000 samples a second; level(i) is the left channel, the right one is negated.
function wavOf(seconds, level, rate = 1000) {
  const frames = seconds * rate;
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write('RIFF', 0); wav.write('WAVEfmt ', 8); wav.write('data', 36);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt16LE(16, 34); wav.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    wav.writeInt16LE(level(i), 44 + i * 4);
    wav.writeInt16LE(-level(i), 46 + i * 4);
  }
  return wav;
}
// Two silent seconds, 18 loud ones, four that fade out; a bar takes two seconds.
const SONG = wavOf(24, (i) => (i < 2000 ? 0 : i < 20000 ? 8000 : 100));
const SCORE = 'X:1\nM:4/4\nL:1/16\nQ:1/4=120\nK:C\n';

test('YuE2 makes a song from lyrics in one run and saves its real length', async () => {
  const model = { id: 'yue2-3b', name: 'YuE2 3B', engine: 'yue2' };
  const saved = [];
  let args;
  let request;
  const generation = createGeneration({
    models: { model: (id) => (id === model.id ? model : undefined), ready: async () => true, paths: () => ({ model: '/m.gguf', vae: '/v.gguf' }) },
    engines: {
      require: async () => ({ synth: 'yue-synth', codec: 'mp3-codec' }),
      async run(file, list) {
        if (file === 'mp3-codec') return fs.writeFile(list[list.indexOf('-o') + 1], Buffer.from([0xff, 0xfb, 0xb4, 0x00]));
        args = list;
        request = JSON.parse(await fs.readFile(list[list.indexOf('--request') + 1], 'utf8'));
        await fs.writeFile(list[list.indexOf('--request') + 1], JSON.stringify({ ...request, abc: SCORE }));
        // The MP3 is 10 seconds at 192 kbit/s.
        await fs.writeFile(list[list.indexOf('--out') + 1], request.output_format === 'wav16' ? SONG : Buffer.alloc(240000));
      },
    },
    tracks: { save: async (track) => saved.push(track) },
  });
  const body = { caption: 'pop', lyrics: '[verse]\nHello', model: model.id, duration: 60, seed: 7 };
  assert.throws(() => generation.start({ ...body, lyrics: '' }), /needs lyrics/);
  assert.throws(() => generation.start({ ...body, duration: 15 }), /duration/);
  generation.start(body);
  while (generation.running()) await delay(5);
  assert.equal(generation.current().error, undefined);
  assert.deepEqual(args.slice(0, 4), ['--model', '/m.gguf', '--vae', '/v.gguf']);
  assert.deepEqual([request.style, request.lyrics, request.duration, request.lm_seed], ['pop', '[verse]\nHello', 60, 7]);
  assert.deepEqual([saved[0].duration, saved[0].maxDuration], [10, 60]);
  generation.start({ ...body, loop: true });
  while (generation.running()) await delay(5);
  assert.equal(generation.current().error, undefined);
  assert.deepEqual([saved[1].duration, saved[1].loop], [14, true]);
});

test('a song loop is a whole number of bars without the silence and the ending', () => {
  assert.deepEqual(songLoop(SONG, SCORE, 60), { start: 3, duration: 14 });
  assert.deepEqual(songLoop(SONG, SCORE, 9), { start: 3, duration: 8 });
  assert.throws(() => songLoop(SONG, SCORE, 1), /too short/);
});

test('a loop has the chosen length and its end leads into its start', () => {
  const rate = 1000;
  // Every sample holds its own position.
  const wav = wavOf(24, (i) => i);
  const { wav: loop, length } = makeLoop(wav, 15);
  // One MP3 frame of the loop's end comes first, then the loop, then its start again.
  const left = (i) => loop.readInt16LE(44 + (1152 + i) * 4);
  assert.equal(length, 15 * rate);
  assert.equal((loop.length - 44) / 4 % 1152, 0);
  assert.equal(loop.readUInt32LE(40), loop.length - 44);
  assert.equal(left(length - 1), 16999);
  assert.equal(left(0), 17000);
  assert.equal(loop.readInt16LE(46 + 1152 * 4), -17000);
  assert.equal(left(180), 2180);
  assert.equal(left(-1), left(length - 1));
  assert.equal(left(length), left(0));

  const mp3 = gaplessMp3(Buffer.from([0xff, 0xfb, 0xb4, 0x00]), length);
  const trim = mp3.readUIntBE(177, 3);
  assert.equal(mp3.readUInt32BE(44) * 1152 - (trim >> 12) - (trim & 4095), length);
  assert.throws(() => makeLoop(wav, 22), /too short/);
  assert.throws(() => makeLoop(Buffer.alloc(64), 15), /no WAV/);
});

// Magenta RealTime 3 with fake engines: audiocpp_cli writes a part at 2000 samples a second, mp3-codec
// decodes a track from the history at 1000 and keeps the WAV file it is asked to encode.
function magentaGeneration({ source = null } = {}) {
  const model = { id: 'magenta-rt3', name: 'Magenta RealTime 3', engine: 'magenta' };
  const ace = { id: 'ace-step-1.5', name: 'ACE-Step 1.5 Turbo', engine: 'ace-step' };
  const runs = [];
  const inputs = [];
  const encoded = [];
  const saved = [];
  const generation = createGeneration({
    models: {
      model: (id) => [model, ace].find((item) => item.id === id), ready: async () => true, paths: () => ({ model: '/rt3.gguf' }),
    },
    engines: {
      require: async () => ({ synth: 'audiocpp_cli', codec: 'mp3-codec' }),
      async run(file, list) {
        runs.push([file, list]);
        const out = list[list.indexOf(file === 'mp3-codec' ? '-o' : '--out') + 1];
        if (file === 'audiocpp_cli') {
          if (list.includes('--audio')) inputs.push(await fs.readFile(list[list.indexOf('--audio') + 1]));
          return fs.writeFile(out, wavOf(3, () => 1000, 2000));
        }
        if (out.endsWith('.wav')) return fs.writeFile(out, wavOf(2, () => 2000));
        encoded.push(await fs.readFile(list[list.indexOf('-i') + 1]));
        return fs.writeFile(out, Buffer.from([0xff, 0xfb, 0xb4, 0x00]));
      },
    },
    tracks: {
      get: async (id) => (id === source?.id ? source : null),
      audioPath: (id) => '/history/' + id + '.mp3',
      save: async (track) => saved.push(track),
    },
  });
  async function make(body) {
    generation.start({ caption: 'warm bass', model: model.id, duration: 30, seed: 7, ...body });
    while (generation.running()) await delay(5);
    assert.equal(generation.current().error, undefined);
    return saved.at(-1);
  }
  return { generation, make, runs, inputs, encoded, ace };
}

const option = (args, name) => args.filter((arg, i) => args[i - 1] === '--request-option' && arg.startsWith(name + '='));

test('Magenta RealTime 3 makes instrumental music of the chosen length on the best device', async () => {
  const { make, runs, encoded } = magentaGeneration();
  const track = await make({ lyrics: 'not sung', role: 'drums' });
  const [[file, args]] = runs;
  assert.equal(file, 'audiocpp_cli');
  assert.deepEqual(args.slice(0, 8), ['--model', '/rt3.gguf', '--family', 'magenta_realtime_3', '--task', 'gen', '--backend', 'best']);
  assert.equal(args[args.indexOf('--text') + 1], 'warm bass');
  assert.equal(args[args.indexOf('--seed') + 1], '7');
  assert.deepEqual(option(args, 'duration_sec'), ['duration_sec=30']);
  assert.deepEqual(option(args, 'target_role'), ['target_role=drums']);
  assert.equal(args.includes('--audio'), false);
  assert.equal(wavDuration(encoded[0]), 3);
  assert.deepEqual([track.lyrics, track.duration, track.role, track.accompany], ['', 30, 'drums', undefined]);
});

test('Magenta RealTime 3 adds a part to a track from the history, mixed or alone', async () => {
  const source = { id: '12345678-1234-4321-a123-123456789abc', caption: 'Jazz piano' };
  const { generation, make, runs, inputs, encoded, ace } = magentaGeneration({ source });
  const body = { accompany: source.id, role: 'bass', duration: undefined };
  const mixed = await make(body);
  const [decode, synth] = runs;
  assert.deepEqual(decode[1].slice(0, 2), ['-i', '/history/' + source.id + '.mp3']);
  // The track goes to the model at 48 kHz.
  assert.deepEqual([inputs[0].readUInt32LE(24), wavDuration(inputs[0])], [48000, 2]);
  assert.deepEqual(option(synth[1], 'duration_sec'), []);
  // The mix has the format and length of the track: 2000 + 1000.
  assert.equal(wavDuration(encoded[0]), 2);
  assert.equal(encoded[0].readInt16LE(44), 3000);
  assert.deepEqual([mixed.duration, mixed.role, mixed.accompany, mixed.mix], [2, 'bass', { id: source.id, caption: 'Jazz piano' }, true]);

  const alone = await make({ ...body, mix: false });
  assert.equal(wavDuration(encoded[1]), 3);
  assert.deepEqual([alone.duration, alone.mix], [3, false]);

  assert.throws(() => generation.start({ caption: 'x', model: ace.id, duration: 30, accompany: source.id }), /cannot add a part/);
  assert.throws(() => generation.start({ caption: 'x', model: ace.id, duration: 30, role: 'bass' }), /instruments/);
  assert.throws(() => generation.start({ caption: 'x', model: 'magenta-rt3', ...body, loop: true }), /cannot be a loop/);
  assert.throws(() => generation.start({ caption: 'x', model: 'magenta-rt3', ...body, role: 'vocals' }), /instruments/);
  assert.throws(() => generation.start({ caption: 'x', model: 'magenta-rt3', accompany: '../etc' }), /Choose a track/);
  generation.start({ caption: 'x', model: 'magenta-rt3', accompany: '12345678-1234-4321-a123-000000000000' });
  while (generation.running()) await delay(5);
  assert.match(generation.current().error, /no longer in the history/);
});

test('a part is mixed into the track at its rate and scaled down only when it would clip', () => {
  const track = wavOf(1, (i) => i);
  // At twice the rate: every other sample is on the track's grid, the others are between them.
  const quiet = mixWav(track, wavOf(1, (i) => 10 * i, 2000));
  assert.equal(wavDuration(quiet), 1);
  assert.equal(quiet.readInt16LE(44 + 100 * 4), 100 + 2000);
  assert.equal(quiet.readInt16LE(46 + 100 * 4), -2100);
  // A shorter part leaves the end of the track as it was.
  const short = mixWav(track, wavOf(1, () => 50, 4000).subarray(0, 44 + 400 * 4));
  assert.equal(short.readInt16LE(44 + 900 * 4), 900);
  const loud = mixWav(wavOf(1, () => 30000), wavOf(1, () => 30000));
  assert.equal(loud.readInt16LE(44), 32767);
  assert.equal(loud.readInt16LE(46), -32767);
});

test('a track is resampled for the model, and left alone when it already fits', () => {
  const track = wavOf(1, (i) => 4 * i);
  const up = resampleWav(track, 4000);
  assert.deepEqual([up.readUInt32LE(24), up.readUInt16LE(22), wavDuration(up)], [4000, 2, 1]);
  // Between two samples of the source: 4 * 100.25.
  assert.equal(up.readInt16LE(44 + 401 * 4), 401);
  assert.equal(up.readInt16LE(46 + 401 * 4), -401);
  assert.equal(resampleWav(track, 1000), track);
});
