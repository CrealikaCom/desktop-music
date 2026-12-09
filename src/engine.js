import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MusicError } from './storage.js';

function executableName(name) {
  return process.platform === 'win32' ? name + '.exe' : name;
}

async function findExecutable(name, directories) {
  for (const dir of directories) {
    if (!dir) continue;
    const file = path.resolve(dir, executableName(name));
    try {
      const info = await fs.stat(file);
      if (!info.isFile()) continue;
      await fs.access(file, constants.X_OK);
      return file;
    } catch {
      // Look in the next directory.
    }
  }
  return null;
}

// Every loop is encoded with the mp3-codec of acestep.cpp. Engines that write only WAV (`codec`) need it for
// every track.
const LOOP_TOOLS = { codec: 'mp3-codec' };

// Durations are in seconds. ACE-Step makes a track of the chosen length; YuE2 writes a song that ends by itself
// and stops at the chosen length. Magenta RealTime 3 takes no lyrics: it makes instrumental music, or a new part
// for a track (`accompany`), as long as that track.
export const ENGINES = {
  'ace-step': {
    name: 'acestep.cpp', tools: { planner: 'ace-lm', synth: 'ace-synth' },
    durations: [15, 30, 60, 90, 120], defaultDuration: 30,
  },
  yue2: {
    name: 'yue2.cpp', tools: { synth: 'yue-synth' },
    durations: [60, 120, 180, 240, 300, 360], defaultDuration: 360, songs: true,
  },
  magenta: {
    name: 'audio.cpp (Magenta RealTime 3)', tools: { synth: 'audiocpp_cli' },
    durations: [15, 30, 60, 90, 120], defaultDuration: 30, lyrics: false, accompany: true, codec: true,
  },
};

export function createEngines({ dir, env = process.env }) {
  const paths = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter((item) => path.isAbsolute(item));
  let child = null;

  // The programs by role, or null when one of them is missing.
  async function find(id, tools) {
    const directories = env.CREALIKA_MUSIC_ENGINE_DIR ? [env.CREALIKA_MUSIC_ENGINE_DIR] : [path.join(dir, id), ...paths];
    const found = await Promise.all(Object.entries(tools).map(async ([role, name]) => [role, await findExecutable(name, directories)]));
    return found.every(([, file]) => file) ? Object.fromEntries(found) : null;
  }

  function run(file, args, label, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const envForChild = { ...env };
      for (const key of Object.keys(envForChild)) {
        if (key.startsWith('CREALIKA_') || key === 'ELECTRON_RUN_AS_NODE') delete envForChild[key];
      }
      const processHandle = spawn(file, args, {
        cwd: path.dirname(file), env: envForChild, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      });
      child = processHandle;
      let details = '';
      let spawnError = null;
      let killTimer;
      const stop = () => {
        processHandle.kill();
        killTimer = setTimeout(() => processHandle.kill('SIGKILL'), 1500);
        killTimer.unref();
      };
      signal.addEventListener('abort', stop, { once: true });
      processHandle.stderr.setEncoding('utf8');
      processHandle.stderr.on('data', (chunk) => { details = (details + chunk).slice(-4096); });
      processHandle.on('error', (error) => { spawnError = error; });
      processHandle.once('close', (code) => {
        child = null;
        signal.removeEventListener('abort', stop);
        clearTimeout(killTimer);
        if (signal.aborted) return reject(signal.reason);
        if (code === 0 && !spawnError) return resolve();
        const report = details.trim().split(/[\r\n]+/).slice(-4).join(' ').slice(-600);
        reject(new Error(label + ' failed: ' + (spawnError?.message ?? (report || 'exit code ' + code))));
      });
    });
  }

  return {
    async status() {
      const looping = Boolean(await find('ace-step', LOOP_TOOLS));
      return Object.fromEntries(await Promise.all(Object.entries(ENGINES).map(async ([id, engine]) => {
        const { name, durations, defaultDuration, songs = false, lyrics = true, accompany = false, codec = false } = engine;
        const ready = Boolean(await find(id, engine.tools)) && (!codec || looping);
        return [id, { name, durations, defaultDuration, songs, lyrics, accompany, ready, looping }];
      })));
    },
    async require(id, loop) {
      const { name, tools, codec } = ENGINES[id];
      const selected = await find(id, tools);
      if (!selected) throw new MusicError(409, 'engine_missing', 'Install the ' + name + ' engine in Crealika Desktop to use this model.');
      if (!loop && !codec) return selected;
      const codecs = await find('ace-step', LOOP_TOOLS);
      if (!codecs) {
        throw new MusicError(409, 'engine_outdated', 'Install or update the acestep.cpp engine in Crealika Desktop to '
          + (codec ? 'encode MP3 files.' : 'create a loop.'));
      }
      return { ...selected, ...codecs };
    },
    run,
    terminate() {
      child?.kill('SIGKILL');
    },
  };
}
