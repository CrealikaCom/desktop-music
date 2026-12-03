import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ENGINES } from './engine.js';
import { gaplessMp3, makeLoop, songLoop } from './loop.js';
import { MusicError, stat } from './storage.js';

const LOOP_HINT = ', seamless loop, consistent groove, no intro, no outro, no fade';
const SONG_BITRATE = 192;
const MAX_SEED = 2 ** 31 - 1;

function inputOf(body, models) {
  const caption = typeof body?.caption === 'string' ? body.caption.trim() : '';
  const lyrics = typeof body?.lyrics === 'string' ? body.lyrics.trim() : '';
  const model = models.model(body?.model);
  const duration = body?.duration;
  const loop = body?.loop ?? false;
  const seed = body?.seed ?? randomInt(MAX_SEED + 1);
  if (!caption || caption.length > 1000) throw new MusicError(400, 'caption', 'Describe your music in 1 to 1,000 characters.');
  if ((body.lyrics != null && typeof body.lyrics !== 'string') || lyrics.length > 5000) {
    throw new MusicError(400, 'lyrics', 'Lyrics must be at most 5,000 characters.');
  }
  if (!model) throw new MusicError(400, 'model', 'Choose a model.');
  const engine = ENGINES[model.engine];
  if (!engine.durations.includes(duration)) throw new MusicError(400, 'duration', 'Choose a supported duration.');
  if (engine.songs && !lyrics) throw new MusicError(400, 'lyrics', model.name + ' needs lyrics to sing.');
  if (typeof loop !== 'boolean') throw new MusicError(400, 'loop', 'Invalid loop setting.');
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) throw new MusicError(400, 'seed', 'Seed must be between 0 and 2147483647.');
  return { caption, lyrics, duration, loop, seed, model };
}

async function encodeLoop(engines, codec, { wav, length }, output, signal) {
  const joined = path.join(path.dirname(output), 'loop.wav');
  await fs.writeFile(joined, wav, { mode: 0o600 });
  await engines.run(codec, ['-i', joined, '-o', output, '-b', '192'], 'Loop encoding', signal);
  await fs.writeFile(output, gaplessMp3(await fs.readFile(output), length));
}

export function createGeneration({ engines, models, tracks, device }) {
  let job = null;
  const deviceArgs = device ? ['--device', device] : [];

  // ACE-Step: ace-lm plans the track, ace-synth renders it.
  async function makeTrack({ active, input, tools, dir, output, signal }) {
    const { model, caption, lyrics, duration, seed, loop } = input;
    const request = path.join(dir, 'request.json');
    const files = models.paths(model);
    const selection = { lm_model: path.basename(files.planner), synth_model: path.basename(files.synth) };
    const generatedDuration = loop ? Math.round(duration * 1.4) + 2 : duration;
    await fs.writeFile(request, JSON.stringify({
      caption: caption + (loop ? LOOP_HINT : ''),
      lyrics: lyrics || '[Instrumental]',
      duration: generatedDuration,
      seed,
      lm_model: selection.lm_model,
      use_cot_caption: !loop,
    }), { mode: 0o600 });
    const args = ['--models', path.dirname(files.planner), ...deviceArgs];
    active.phase = 'planning';
    await engines.run(tools.planner, [...args, '--request', request], 'Music planning', signal);
    const plan = JSON.parse(await fs.readFile(path.join(dir, 'request0.json'), 'utf8'));
    if (typeof plan.audio_codes !== 'string' || !plan.audio_codes) throw new Error('ACE-Step returned no audio codes.');
    const synthesis = path.join(dir, 'track.json');
    await fs.writeFile(synthesis, JSON.stringify({
      ...plan, ...selection, duration: generatedDuration, seed,
      synth_batch_size: 1, output_format: loop ? 'wav16' : 'mp3',
    }), { mode: 0o600 });
    active.phase = 'synthesizing';
    await engines.run(tools.synth, [...args, '--request', synthesis], 'Audio synthesis', signal);
    if (loop) {
      active.phase = 'looping';
      await encodeLoop(engines, tools.codec, makeLoop(await fs.readFile(path.join(dir, 'track0.wav')), duration), output, signal);
    } else {
      await fs.rename(path.join(dir, 'track0.mp3'), output);
    }
    return {
      ...(Number.isFinite(plan.bpm) && plan.bpm > 0 ? { bpm: plan.bpm } : {}),
      ...(typeof plan.keyscale === 'string' && plan.keyscale ? { key: plan.keyscale } : {}),
    };
  }

  // YuE2: yue-synth writes the score and the song in one run. The song may end before the chosen duration.
  async function makeSong({ active, input, tools, dir, output, signal }) {
    const { model, caption, lyrics, duration, seed, loop } = input;
    const request = path.join(dir, 'request.json');
    const files = models.paths(model);
    const song = loop ? path.join(dir, 'song.wav') : output;
    await fs.writeFile(request, JSON.stringify({
      style: caption, lyrics, duration, lm_seed: seed, seed,
      ...(loop ? { output_format: 'wav16' } : { output_format: 'mp3', mp3_bitrate: SONG_BITRATE }),
    }), { mode: 0o600 });
    active.phase = 'synthesizing';
    await engines.run(tools.synth, [
      '--model', files.model, '--vae', files.vae, '--request', request, '--out', song, ...deviceArgs,
    ], 'Song generation', signal);
    if (loop) {
      active.phase = 'looping';
      // yue-synth adds the score it wrote to the request.
      const { abc } = JSON.parse(await fs.readFile(request, 'utf8'));
      const wav = await fs.readFile(song);
      const part = songLoop(wav, abc, duration);
      await encodeLoop(engines, tools.codec, makeLoop(wav, part.duration, part.start), output, signal);
      return { duration: Math.round(part.duration), maxDuration: duration };
    }
    const size = (await stat(output))?.size ?? 0;
    return { duration: Math.round(size * 8 / (SONG_BITRATE * 1000)), maxDuration: duration };
  }

  function current() {
    if (!job) return null;
    const { id, phase, title, trackId, error } = job;
    return { id, phase, title, trackId, error };
  }

  async function run(active, input) {
    const { signal } = active.controller;
    const { model, caption, lyrics, duration, seed, loop } = input;
    let dir;
    try {
      if (!await models.ready(model)) throw new Error('Download and verify the selected model first.');
      const tools = await engines.require(model.engine, loop);
      signal.throwIfAborted();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crealika-music-'));
      const output = path.join(dir, 'output.mp3');
      const make = ENGINES[model.engine].songs ? makeSong : makeTrack;
      const details = await make({ active, input, tools, dir, output, signal });
      const audio = await stat(output);
      if (!audio?.isFile() || !audio.size) throw new Error('The engine returned no MP3 file.');
      active.phase = 'saving';
      await tracks.save({
        id: active.id, createdAt: new Date().toISOString(), caption, lyrics, seed, loop,
        model: model.id, modelName: model.name,
        duration, ...details,
      }, output, signal);
      active.trackId = active.id;
      active.phase = 'done';
    } catch (error) {
      active.phase = signal.aborted ? 'cancelled' : 'failed';
      if (!signal.aborted) active.error = error.message;
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(console.error);
      active.running = false;
    }
  }

  return {
    current,
    running: () => job?.running ?? false,
    start(body) {
      if (job?.running) throw new MusicError(409, 'generation_busy', 'A track is already being generated.');
      const input = inputOf(body, models);
      job = { id: randomUUID(), phase: 'starting', title: input.caption, running: true, controller: new AbortController() };
      job.done = run(job, input);
      return current();
    },
    async cancel() {
      const active = job;
      if (active?.running && active.phase !== 'done') {
        active.controller.abort();
        await active.done;
      }
      return current();
    },
  };
}
