import { pcmOf, wavHeader } from './loop.js';

// The length of a 16-bit PCM WAV file in seconds.
export function wavDuration(wav) {
  const { channels, rate, data } = pcmOf(wav);
  return data.length / (channels * 2 * rate);
}

// Reads the audio of a WAV file at another sample rate, by linear interpolation, and in the channels of another
// file: a mono target gets the mean of the source's channels. Past its end the audio is silent.
function reader(pcm, rate, channels) {
  const frames = Math.floor(pcm.data.length / (pcm.channels * 2));
  const step = pcm.rate / rate;
  const sample = (frame, channel) => pcm.data.readInt16LE((frame * pcm.channels + channel) * 2);
  const at = (frame, channel) => {
    if (frame >= frames) return 0;
    if (channels === 1 && pcm.channels > 1) {
      let sum = 0;
      for (let c = 0; c < pcm.channels; c++) sum += sample(frame, c);
      return sum / pcm.channels;
    }
    return sample(frame, Math.min(channel, pcm.channels - 1));
  };
  return {
    frames: Math.floor(frames / step),
    read(frame, channel) {
      const position = frame * step;
      const left = Math.floor(position);
      const weight = position - left;
      return at(left, channel) * (1 - weight) + (weight ? at(left + 1, channel) * weight : 0);
    },
  };
}

function wavOf(samples, channels, rate, gain = 1) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * gain))), i * 2);
  }
  return Buffer.concat([wavHeader(channels, rate, data.length), data]);
}

// A WAV file at another sample rate, stereo. Magenta RealTime 3 resamples other rates only with libsoxr, which
// a computer may not have, so it gets 48 kHz audio.
export function resampleWav(wav, rate, channels = 2) {
  const pcm = pcmOf(wav);
  if (pcm.rate === rate && pcm.channels === channels) return wav;
  const source = reader(pcm, rate, channels);
  const samples = new Float32Array(source.frames * channels);
  for (let i = 0; i < source.frames; i++) {
    for (let c = 0; c < channels; c++) samples[i * channels + c] = source.read(i, c);
  }
  return wavOf(samples, channels, rate);
}

// Puts a new part over the track it was made for, in the format and length of the track. The part starts with
// the track. The sum is scaled down only when it would clip.
export function mixWav(track, part) {
  const a = pcmOf(track);
  const frames = Math.floor(a.data.length / (a.channels * 2));
  const added = reader(pcmOf(part), a.rate, a.channels);
  const sum = new Float32Array(frames * a.channels);
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < a.channels; c++) {
      const value = a.data.readInt16LE((i * a.channels + c) * 2) + added.read(i, c);
      sum[i * a.channels + c] = value;
      peak = Math.max(peak, Math.abs(value));
    }
  }
  return wavOf(sum, a.channels, a.rate, peak > 32767 ? 32767 / peak : 1);
}
