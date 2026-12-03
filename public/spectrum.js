const BARS = 32;
const ROWS = 12;
const LOW = 50; // Hz
const HIGH = 16000;
const FLOOR = -72; // dB
const RANGE = 48;
const TILT = 3; // dB per octave: music gets quieter towards the high notes.

const rowColor = (row) => (row < 7 ? '#b5d68f' : row < 10 ? '#f3c583' : '#f0a05f');

/** Spectrum analyzer on a canvas. Call the result with an audio element when it starts playing. */
export function createSpectrum(canvas) {
  const paint = canvas.getContext('2d');
  let context;
  let analyser;
  let source;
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
    bars.forEach((level, bar) => {
      for (let row = 0; row < level; row++) {
        paint.fillStyle = rowColor(row);
        paint.fillRect(Math.round(bar * column + column * .14), Math.round(height - (row + .8) * line), Math.round(column * .72), Math.round(line * .6));
      }
    });
    // After a pause the bars fall to the bottom, then the analyzer sleeps.
    if (source.mediaElement.paused && !bars.some(Boolean)) {
      frame = 0;
      void context.suspend();
    } else {
      frame = requestAnimationFrame(draw);
    }
  }

  return (audio) => {
    if (!context) {
      context = new AudioContext();
      analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: .75 });
      analyser.connect(context.destination);
      bins = new Float32Array(analyser.frequencyBinCount);
    }
    if (source?.mediaElement !== audio) {
      source?.disconnect();
      source = context.createMediaElementSource(audio);
      source.connect(analyser);
    }
    void context.resume();
    frame ||= requestAnimationFrame(draw);
  };
}
