import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicError, stat } from './storage.js';

export const DURATIONS = [15, 30, 60, 90, 120];
const LOOP_HINT = ', seamless loop, consistent groove, no intro, no outro, no fade';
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
  if (!model) throw new MusicError(400, 'model', 'Choose an ACE-Step model.');
  if (!DURATIONS.includes(duration)) throw new MusicError(400, 'duration', 'Choose a supported duration.');
  if (typeof loop !== 'boolean') throw new MusicError(400, 'loop', 'Invalid loop setting.');
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) throw new MusicError(400, 'seed', 'Seed must be between 0 and 2147483647.');
  return { caption, lyrics, duration, loop, seed, model };
}

async function encodeLoop(engine, ffmpeg, input, output, duration, signal) {
  // Mix the continuation after the cut into the start, so the last sample leads into the crossfade.
  const start = 2;
  const fade = 0.18;
  const end = start + duration;
  const filters = [
    '[0:a]asplit=3[begin][middle][continuation]',
    '[begin]atrim=start=' + start + ':duration=' + fade + ',asetpts=PTS-STARTPTS[head]',
    '[middle]atrim=start=' + (start + fade) + ':end=' + end + ',asetpts=PTS-STARTPTS[body]',
    '[continuation]atrim=start=' + end + ':duration=' + fade + ',asetpts=PTS-STARTPTS[tail]',
    '[tail][head]acrossfade=d=' + fade + '[seam]',
    '[seam][body]concat=n=2:v=0:a=1[out]',
  ].join(';');
  await engine.run(ffmpeg, [
    '-loglevel', 'error', '-nostdin', '-i', input, '-filter_complex', filters,
    '-map', '[out]', '-c:a', 'libmp3lame', '-q:a', '2', output,
  ], 'Loop encoding', signal);
}

export function createGeneration({ engine, models, modelsDir, tracks, device }) {
  let job = null;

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
      const { planner, synth, ffmpeg } = await engine.require(loop);
      signal.throwIfAborted();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crealika-music-'));
      const request = path.join(dir, 'request.json');
      const planFile = path.join(dir, 'request0.json');
      const selection = models.engineFiles(model);
      const generatedDuration = loop ? Math.round(duration * 1.4) + 2 : duration;
      await fs.writeFile(request, JSON.stringify({
        caption: caption + (loop ? LOOP_HINT : ''),
        lyrics: lyrics || '[Instrumental]',
        duration: generatedDuration,
        seed,
        lm_model: selection.lm_model,
        use_cot_caption: !loop,
      }), { mode: 0o600 });
      const args = ['--models', modelsDir, ...(device ? ['--device', device] : [])];
      active.phase = 'planning';
      await engine.run(planner, [...args, '--request', request], 'Music planning', signal);
      const plan = JSON.parse(await fs.readFile(planFile, 'utf8'));
      if (typeof plan.audio_codes !== 'string' || !plan.audio_codes) throw new Error('ACE-Step returned no audio codes.');
      const synthesis = path.join(dir, 'track.json');
      await fs.writeFile(synthesis, JSON.stringify({
        ...plan, ...selection, duration: generatedDuration, seed,
        synth_batch_size: 1, output_format: loop ? 'wav16' : 'mp3',
      }), { mode: 0o600 });
      active.phase = 'synthesizing';
      await engine.run(synth, [...args, '--request', synthesis], 'Audio synthesis', signal);

      const output = path.join(dir, 'track0.mp3');
      if (loop) {
        active.phase = 'looping';
        await encodeLoop(engine, ffmpeg, path.join(dir, 'track0.wav'), output, duration, signal);
      }
      const audio = await stat(output);
      if (!audio?.isFile() || !audio.size) throw new Error('ACE-Step returned no MP3 file.');
      active.phase = 'saving';
      await tracks.save({
        id: active.id, createdAt: new Date().toISOString(), caption, lyrics, seed, loop,
        model: model.id, modelName: model.name,
        duration,
        ...(Number.isFinite(plan.bpm) && plan.bpm > 0 ? { bpm: plan.bpm } : {}),
        ...(typeof plan.keyscale === 'string' && plan.keyscale ? { key: plan.keyscale } : {}),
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
