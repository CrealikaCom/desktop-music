const BARS = 32;
const ROWS = 12;
const LOW = 50; // Hz
const HIGH = 16000;
const FLOOR = -72; // dB
const RANGE = 48;
const TILT = 3; // dB per octave: music gets quieter towards the high notes.

/**
 * Spectrum analyzer of an audio element on a canvas. Call `start` when the audio starts playing.
 * The volume is applied after the analyzer, so quiet or muted music still moves the bars.
 */
export function createSpectrum(canvas, audio) {
  // Drawn by the CPU: with Vulkan on Linux a GPU canvas stays invisible in the Crealika Desktop window.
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
