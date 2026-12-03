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

export function createEngine({ dir, env = process.env }) {
  const paths = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter((item) => path.isAbsolute(item));
  const directories = env.CREALIKA_MUSIC_ENGINE_DIR ? [env.CREALIKA_MUSIC_ENGINE_DIR] : [dir, ...paths];
  let child = null;

  async function binaries() {
    const [planner, synth, codec] = await Promise.all([
      findExecutable('ace-lm', directories),
      findExecutable('ace-synth', directories),
      findExecutable('mp3-codec', directories),
    ]);
    return { planner, synth, codec };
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
      const { planner, synth, codec } = await binaries();
      return { ready: Boolean(planner && synth), looping: Boolean(codec), dir };
    },
    async require(loop) {
      const selected = await binaries();
      if (!selected.planner || !selected.synth) {
        throw new MusicError(409, 'engine_missing', 'Install the acestep.cpp engine in Crealika Desktop to generate music.');
      }
      if (loop && !selected.codec) throw new MusicError(409, 'engine_outdated', 'Update the acestep.cpp engine in Crealika Desktop to create a loop.');
      return selected;
    },
    run,
    terminate() {
      child?.kill('SIGKILL');
    },
  };
}
