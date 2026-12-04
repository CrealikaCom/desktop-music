/**
 * Crealika music player: a spinning record with a spectrum analyzer, and track rows played by it.
 * Styles: crealika-player.css.
 */
import { createIconButton, setIconButton, showToast, text } from './crealika-ui.js';

const TONES = {
  red: '#e88a80', orange: '#f0ac6c', yellow: '#e8d57c', green: '#b5d68f', cyan: '#7fd5d2', blue: '#8ab0f2', violet: '#bd9df0',
};
const SHADES = { ...TONES, green: '#93d3ae' }; // of the background and the record
const NAMES = Object.keys(TONES);
/** Colours of the player; `cycle` changes them smoothly. */
export const PLAYER_TONES = Object.freeze([...NAMES, 'cycle']);

/** @returns {string} Seconds as mm:ss. */
export const formatTime = (seconds) => [seconds / 60, seconds % 60].map((part) => String(Math.floor(part)).padStart(2, '0')).join(':');

function node(tag, className, attributes = {}, ...children) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

const range = (className, attributes) => node('input', `cr-slider-input ${className}`, { type: 'range', min: 0, ...attributes });

function setSlider(input, value) {
  input.value = value;
  input.style.setProperty('--cr-slider-fill', `${100 * value / input.max}%`);
}

/**
 * @param {{ locale?: string, tone?: string, onTone?: (tone: string) => void, onShow?: (track: object|null) => void }} [options]
 *   onTone fires when the user picks a colour, onShow when another track (or none) gets into the player, also from a row.
 */
export function createPlayer({ locale = 'en', tone = 'green', onTone, onShow } = {}) {
  const audio = new Audio(); // outside the page: it plays on while the player is taken off the page
  audio.preload = 'metadata';
  const play = createIconButton('play', '', { class: 'cr-play', onclick: () => playPause() });
  const mute = createIconButton('volume', '', { class: 'cr-player-mute', onclick: () => setVolume(volume ? 0 : loudness) });
  const status = node('span', 'cr-player-status', { role: 'status' });
  const volumeInput = range('cr-player-volume', { max: 1, step: 0.01 });
  const seek = range('', { step: 0.1 });
  const time = node('span', 'cr-player-time');
  const position = node('div', 'cr-player-position', {}, time, seek);
  const tones = node('div', 'cr-player-tones', { role: 'group' }, ...PLAYER_TONES.map((name) => {
    const button = node('button', '', { type: 'button', 'data-tone': name });
    button.style.color = TONES[name] ?? '';
    button.onclick = () => {
      setTone(name);
      onTone?.(name);
    };
    return button;
  }));
  const canvas = node('canvas', 'cr-player-spectrum', { 'aria-hidden': 'true' });
  const element = node('div', 'cr-player', { role: 'group' },
    node('div', 'cr-player-record', { 'aria-hidden': 'true' }), canvas, play, status, volumeInput, mute, tones, position);
  const spectrum = createSpectrum(canvas, audio);
  let track = null;
  let job = { label: '', live: false };
  let volume;
  let loudness = 1; // for unmuting
  let toneTimer;

  const rows = () => document.querySelectorAll('.cr-track');
  const label = (key) => text(locale, key);

  function renderPlay(button, active) {
    setIconButton(button, active ? 'pause' : 'play', label(active ? 'pause' : 'play'));
  }

  function renderRow(row) {
    const current = row.dataset.track === track?.id;
    const active = current && (!audio.paused || audio.currentTime > 0);
    const cell = row.querySelector('.cr-track-time');
    renderPlay(row.querySelector('.cr-play'), current && !audio.paused);
    cell.textContent = active ? time.textContent : cell.dataset.duration;
    cell.classList.toggle('is-active', active);
    cell.style.setProperty('--progress', active ? `${100 * audio.currentTime / seek.max}%` : '0%');
  }

  function renderPosition() {
    if (track) {
      const duration = audio.duration || track.duration;
      seek.max = duration;
      setSlider(seek, audio.currentTime);
      time.textContent = `${formatTime(audio.currentTime)} / ${formatTime(Math.round(duration))}`;
    }
    rows().forEach(renderRow);
  }

  function render() {
    const playing = !audio.paused;
    const next = job.live ? job.label : playing ? label('playing') : audio.currentTime ? label('paused') : job.label || (track ? label('ready') : '');
    if (status.textContent !== next) status.textContent = next;
    status.classList.toggle('is-live', job.live || playing);
    element.classList.toggle('is-playing', playing);
    for (const control of [play, position, volumeInput, mute, tones]) control.hidden = !track;
    renderPlay(play, playing);
    renderPosition();
  }

  function setVolume(value) {
    volume = value;
    spectrum.setVolume(value);
    setSlider(volumeInput, value);
    setIconButton(mute, value ? 'volume' : 'muted', label(value ? 'mute' : 'unmute'));
  }

  function setTone(name) {
    const apply = (next) => {
      element.dataset.tone = next;
      element.style.setProperty('--cr-tone', TONES[next]);
      element.style.setProperty('--cr-shade', SHADES[next]);
    };
    clearInterval(toneTimer);
    element.classList.toggle('is-cycling', name === 'cycle');
    if (name === 'cycle') {
      const step = () => apply(NAMES[(NAMES.indexOf(element.dataset.tone) + 1) % NAMES.length]);
      step();
      toneTimer = setInterval(step, 6000); // as long as the transition in crealika-player.css
    } else {
      apply(name);
    }
    for (const button of tones.children) button.setAttribute('aria-pressed', String(button.dataset.tone === name));
  }

  function show(next) {
    const changed = next?.id !== track?.id;
    if (changed) {
      audio.pause();
      if (next) {
        audio.src = next.src;
        audio.loop = Boolean(next.loop);
      } else {
        audio.removeAttribute('src');
        audio.load();
      }
    }
    track = next;
    render();
    if (changed) onShow?.(track);
  }

  function toggle(next) {
    show(next);
    playPause();
  }

  function playPause() {
    if (!audio.paused) return audio.pause();
    audio.play().catch((error) => {
      if (error.name !== 'AbortError') showToast(label('playFailed'));
    });
  }

  function setLocale(next) {
    locale = next;
    element.setAttribute('aria-label', label('player'));
    tones.setAttribute('aria-label', label('playerColour'));
    for (const [control, key] of [[volumeInput, 'volume'], [seek, 'position'], ...[...tones.children].map((button) => [button, button.dataset.tone])]) {
      control.title = label(key);
      control.setAttribute('aria-label', label(key));
    }
    setVolume(volume);
    render();
  }

  seek.oninput = () => { audio.currentTime = seek.value; };
  volumeInput.oninput = () => setVolume(Number(volumeInput.value));
  volumeInput.onchange = () => { loudness = volume || loudness; };
  audio.ontimeupdate = audio.onloadedmetadata = renderPosition;
  audio.onplay = () => { spectrum.start(); render(); };
  audio.onpause = audio.onseeked = render;
  audio.onended = () => { audio.currentTime = 0; render(); };
  volume = loudness;
  setTone(PLAYER_TONES.includes(tone) ? tone : 'green');
  setLocale(locale);

  return {
    element,
    get track() { return track; },
    show,
    toggle,
    setTone,
    setLocale,
    setStatus(next = '', live = false) {
      job = { label: next, live };
      render();
    },
    createRow({ track: item, title, note = '', onOpen, actions = [] }) {
      const button = createIconButton('play', '', { class: 'cr-play', disabled: !item.src, onclick: () => toggle(item) });
      const cell = node('span', 'cr-track-time', { 'data-duration': item.src ? formatTime(Math.round(item.duration)) : '' });
      const open = node('button', 'cr-track-open', { type: 'button', title },
        node('span', 'cr-track-title', {}, title), node('span', 'cr-track-note', {}, note));
      open.onclick = onOpen;
      const row = node('article', 'cr-track', { 'data-track': item.id }, button, cell, open, ...actions);
      renderRow(row);
      return row;
    },
  };
}

const BARS = 32;
const ROWS = 12;
const LOW = 50; // Hz
const HIGH = 16000;
const FLOOR = -72; // dB
const RANGE = 48;
const TILT = 3; // dB per octave: music gets quieter towards the high notes.

/** Spectrum analyzer. The volume is applied after it, so quiet or muted music still moves the bars. */
function createSpectrum(canvas, audio) {
  // Drawn by the CPU: with Vulkan on Linux a GPU canvas stays invisible in an Electron window.
  const paint = canvas.getContext('2d', { willReadFrequently: true });
  let context;
  let analyser;
  let gain;
  let volume = 1;
  let bins;
  let frame = 0;

  function levels() {
    analyser.getFloatFrequencyData(bins);
    const hzPerBin = context.sampleRate / analyser.fftSize;
    const edge = (bar) => Math.round(LOW * (HIGH / LOW) ** (bar / BARS) / hzPerBin);
    return Array.from({ length: BARS }, (_, bar) => {
      const start = edge(bar);
      const peak = Math.max(...bins.subarray(start, Math.max(start + 1, edge(bar + 1))));
      const tilt = TILT * Math.log2(HIGH / LOW) * bar / BARS;
      return Math.round(ROWS * Math.min(1, Math.max(0, (peak + tilt - FLOOR) / RANGE)));
    });
  }

  function draw() {
    const width = Math.round(canvas.clientWidth * devicePixelRatio);
    const height = Math.round(canvas.clientHeight * devicePixelRatio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    paint.clearRect(0, 0, width, height);
    const column = width / BARS;
    const line = height / ROWS;
    const bars = levels();
    const tone = getComputedStyle(canvas).color;
    const warm = 'oklch(from ' + tone + ' l calc(c + .01) calc(h - 50))';
    const hot = 'oklch(from ' + tone + ' calc(l - .06) calc(c + .03) calc(h - 68))';
    bars.forEach((level, bar) => {
      for (let row = 0; row < level; row++) {
        paint.fillStyle = row < 7 ? tone : row < 10 ? warm : hot;
        paint.fillRect(Math.round(bar * column + column * .14), Math.round(height - (row + .8) * line), Math.round(column * .72), Math.round(line * .6));
      }
    });
    // After a pause the bars fall to the bottom, then the analyzer sleeps.
    if (audio.paused && !bars.some(Boolean)) {
      frame = 0;
      void context.suspend();
    } else {
      frame = requestAnimationFrame(draw);
    }
  }

  function start() {
    if (!context) {
      context = new AudioContext();
      analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: .75 });
      gain = new GainNode(context, { gain: volume });
      analyser.connect(gain).connect(context.destination);
      bins = new Float32Array(analyser.frequencyBinCount);
      context.createMediaElementSource(audio).connect(analyser);
    }
    void context.resume();
    frame ||= requestAnimationFrame(draw);
  }

  function setVolume(value) {
    volume = value;
    gain?.gain.setTargetAtTime(value, context.currentTime, .015); // without clicks
  }

  return { start, setVolume };
}
