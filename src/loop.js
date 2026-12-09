const START = 2;
const FADE = 0.18;
const MP3_FRAME = 1152;
// Samples mp3-codec puts before the audio, not counting the 529 of the decoder.
const ENCODER_DELAY = 528;

// The samples of a 16-bit PCM WAV file, as the engines write it, with the offset of its audio data.
export function pcmOf(wav) {
  if (wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') throw new Error('The engine returned no WAV file.');
  let format = null;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString('latin1', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ') {
      format = {
        tag: wav.readUInt16LE(body), channels: wav.readUInt16LE(body + 2),
        rate: wav.readUInt32LE(body + 4), bits: wav.readUInt16LE(body + 14),
      };
    }
    if (id === 'data' && format) {
      if (format.tag !== 1 || format.bits !== 16 || !format.channels) throw new Error('Unsupported WAV format.');
      return { ...format, data: wav.subarray(body, body + size) };
    }
    at = body + size + (size % 2);
  }
  throw new Error('The engine returned an empty WAV file.');
}

// Where a song repeats in time: a whole number of bars, without a quiet start and the ending that
// fades out. The score is in ABC notation and names the meter and the tempo.
export function songLoop(wav, score, longest) {
  const { channels, rate, data } = pcmOf(wav);
  const size = rate * channels * 2;
  const levels = []; // one per second
  for (let at = 0; at + size <= data.length; at += size) {
    let sum = 0;
    for (let i = at; i < at + size; i += 2) sum += data.readInt16LE(i) ** 2;
    levels.push(Math.sqrt(sum / (size / 2)));
  }
  const mean = levels.reduce((sum, level) => sum + level, 0) / levels.length;
  const loud = (level) => level > mean * 0.3;
  // The first and the last loud second can be partly silent: the loop lies between them.
  const start = levels.findIndex(loud) + 1;
  const end = levels.findLastIndex(loud);
  const room = Math.min(longest, end - start - FADE);
  const [, beats, unit] = /^M:(\d+)\/(\d+)/m.exec(score) ?? [null, 4, 4];
  const tempo = /^Q:(\d+)\/(\d+)=(\d+)/m.exec(score);
  const bar = tempo ? (beats / unit) / (tempo[1] / tempo[2]) * 60 / tempo[3] : room;
  const duration = Math.floor(room / bar) * bar;
  if (!(duration > 0)) throw new Error('The generated song is too short for a loop.');
  return { start, duration };
}

// Cuts `duration` seconds out of a longer track so that they repeat without a seam: the audio right
// after the cut fades into the start, so the last sample leads into the first. MP3 needs some audio
// around the loop: it is taken from the loop itself and cut off again by the tag of gaplessMp3.
export function makeLoop(wav, duration, from = START) {
  const { channels, rate, data } = pcmOf(wav);
  const frame = channels * 2;
  const start = Math.round(from * rate);
  const length = Math.round(duration * rate);
  const fade = Math.round(FADE * rate);
  if (data.length < (start + length + fade) * frame) throw new Error('The generated track is too short for this loop.');

  const body = Buffer.from(data.subarray(start * frame, (start + length) * frame));
  for (let i = 0; i < fade; i++) {
    const gain = i / fade;
    for (let offset = i * frame; offset < (i + 1) * frame; offset += 2) {
      const next = data.readInt16LE((start + length) * frame + offset);
      body.writeInt16LE(Math.round(next * (1 - gain) + body.readInt16LE(offset) * gain), offset);
    }
  }
  const total = paddedLength(length);
  const around = [body.subarray((length - MP3_FRAME) * frame), body, body.subarray(0, (total - length - MP3_FRAME) * frame)];
  return { wav: Buffer.concat([wavHeader(channels, rate, total * frame), ...around]), length };
}

// Whole MP3 frames: one before the loop, at least two after it.
function paddedLength(length) {
  return Math.ceil((length + 3 * MP3_FRAME) / MP3_FRAME) * MP3_FRAME;
}

// Adds the LAME tag that tells players where the loop starts and ends inside the MP3, so it repeats
// without the silence MP3 encoding adds. mp3-codec does not write it.
export function gaplessMp3(mp3, length) {
  if (mp3[0] !== 0xff || (mp3[1] & 0xfe) !== 0xfa) throw new Error('mp3-codec returned no MP3 file.');
  const total = paddedLength(length);
  const before = MP3_FRAME + ENCODER_DELAY;
  const after = total - length - before;
  const rate = [44100, 48000, 32000][(mp3[2] >> 2) & 3];
  // An empty 128 kbit/s frame in the format of the others; the tag follows its 32 bytes of side information.
  const tag = Buffer.alloc(Math.floor(144 * 128000 / rate));
  tag.set([0xff, 0xfb, 0x90 | (mp3[2] & 0x0c), mp3[3]]);
  tag.write('Info', 36, 'latin1');
  tag.writeUInt32BE(15, 40); // frame count, size, seek table and quality follow
  tag.writeUInt32BE(total / MP3_FRAME, 44);
  tag.writeUInt32BE(tag.length + mp3.length, 48);
  for (let i = 0; i < 100; i++) tag[52 + i] = Math.floor(i * 256 / 100);
  tag.write('LAME3.100', 156, 'latin1');
  tag.writeUIntBE(before * 4096 + after, 177, 3);
  return Buffer.concat([tag, mp3]);
}

export function wavHeader(channels, rate, size) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + size, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(size, 40);
  return header;
}
