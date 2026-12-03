import { applyTheme, mountAppHeader, showToast } from '/crealika-ui-core/crealika-ui.js';
import { createSpectrum } from '/spectrum.js';

const $ = (id) => document.getElementById(id);
const node = (tag, props = {}, ...children) => {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
};

async function api(url, method = 'GET', body) {
  const res = await fetch(url, {
    method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(result.message ?? 'Request failed (HTTP ' + res.status + ').');
  return result;
}

function message(id, value = '') {
  const element = $(id);
  if (element.textContent !== value) element.textContent = value;
  element.hidden = !value;
}

// Line icons, 24×24. Download and save match the Crealika image editor.
const ICONS = {
  play: 'M8 5v14l11-7z',
  pause: 'M6.5 5h3v14h-3zM14.5 5h3v14h-3z',
  mute: 'M4 9.5v5h3.5L12 18V6L7.5 9.5zM15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10',
  unmute: 'M4 9.5v5h3.5L12 18V6L7.5 9.5zM15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10M4 4l16 16',
  download: 'M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14',
  save: 'M12 15V4M7.5 8.5 12 4l4.5 4.5M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5',
  saved: 'm5 12.5 4.5 4.5L19 7.5',
};
function setIcon(button, name, label) {
  if (button.title === label) return;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + ICONS[name] + '"/></svg>';
}
function iconButton(name, label, props, tag = 'button') {
  const button = node(tag, { className: 'icon-button', ...props });
  if (tag === 'button') button.type = 'button';
  setIcon(button, name, label);
  return button;
}

const audio = $('audio');
const spectrum = createSpectrum($('spectrum'), audio);
const tabs = ['generate', 'history', 'models'];
const running = new Set(['starting', 'planning', 'synthesizing', 'looping', 'saving']);
const phaseLabels = {
  starting: 'Preparing the model', planning: 'Planning the track', synthesizing: 'Synthesizing audio',
  looping: 'Joining the loop', saving: 'Saving MP3', done: 'Ready', cancelled: 'Generation cancelled',
  failed: 'Generation failed',
};
const bytes = (value) => (value / 1e9).toFixed(2) + ' GB';
let tab = 'generate';
let state = null;
let track = null; // in the player
let currentPage = 1;
let historyRequest = 0;
let trackRequest = 0;
let refreshTimer;
let refreshing = null;
let refreshAgain = false;
let action = false;
let downloadAction = false;
let historyDebounce;
let modelSignature = '';

function selectTab(name, focus = false) {
  tab = name;
  for (const id of tabs) {
    const selected = name === id;
    $('tab-' + id).setAttribute('aria-selected', String(selected));
    $('tab-' + id).tabIndex = selected ? 0 : -1;
    $('panel-' + id).hidden = !selected;
  }
  if (focus) $('tab-' + name).focus();
  if (name === 'history') void loadHistory();
}

for (const id of tabs) {
  const button = $('tab-' + id);
  button.addEventListener('click', () => selectTab(id));
  button.addEventListener('keydown', (event) => {
    const i = tabs.indexOf(id);
    const next = { ArrowLeft: tabs.at(i - 1), ArrowRight: tabs[(i + 1) % tabs.length], Home: tabs[0], End: tabs.at(-1) }[event.key];
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  });
}
$('choose-models').onclick = () => selectTab('models', true);

const header = mountAppHeader({
  locale: 'en', locales: ['en'], title: 'Music',
  switcher: await api('/api/services').then(({ services }) => ({
    current: services.find((service) => service.current)?.id,
    guests: true,
    items: services.map((service) => ({
      id: service.id, name: service.name,
      summary: service.installed ? undefined : 'Not installed: opens Crealika Desktop',
      onSelect: () => api('/api/services/' + service.id + '/open', 'POST').catch((error) => showToast(error.message)),
    })),
  })).catch(() => undefined),
  preferences: {
    get: () => ({ locale: 'en', theme: state?.preferences.theme ?? 'system' }),
    preview: ({ theme }) => applyTheme(theme),
    store: ({ theme }) => api('/api/preferences', 'PUT', { theme }).then(refresh).catch((error) => showToast(error.message)),
  },
});

// Durations and lyrics depend on the engine of the selected model.
function renderEngineOptions(id) {
  if ($('duration').dataset.engine === id) return;
  $('duration').dataset.engine = id;
  const { durations, defaultDuration, songs } = state.engines[id];
  $('duration').replaceChildren(...durations.map((duration) => node('option', {
    value: duration, textContent: songs ? duration / 60 + ' min' : duration + ' sec', selected: duration === defaultDuration,
  })));
  $('duration-label').textContent = songs ? 'Maximum duration' : 'Duration';
  $('lyrics').required = songs;
  $('lyrics').placeholder = songs ? '[verse]\n…\n\n[chorus]\n…' : 'Leave blank for an instrumental track';
  $('lyrics-optional').hidden = songs;
}

function renderComposer() {
  if (!state) return;
  const model = state.models.find(({ id }) => id === $('model').value);
  const engine = state.engines[model.engine];
  renderEngineOptions(model.engine);
  const phase = state.generation?.phase;
  const busy = running.has(phase);
  const engineMissing = !engine.ready;
  $('generate').disabled = action || busy || !model.ready || engineMissing || ($('loop').checked && !engine.looping);
  $('cancel').hidden = !busy;
  $('cancel').disabled = action;
  $('model-notice').hidden = model.ready && !engineMissing;
  $('model-notice-text').textContent = engineMissing ? 'Install the ' + engine.name + ' engine in Crealika Desktop to use this model.' : 'Download this model to use it offline.';
  $('loop-hint').hidden = engineMissing || engine.looping;
  message('job-error', state.generation?.error);
  renderPlayer();
}

$('model').onchange = renderComposer;
$('loop').onchange = renderComposer;
$('form').onsubmit = async (event) => {
  event.preventDefault();
  action = true;
  message('form-error');
  renderComposer();
  try {
    const seed = $('seed').value;
    state.generation = await api('/api/generate', 'POST', {
      caption: $('caption').value, lyrics: $('lyrics').value, model: $('model').value,
      duration: Number($('duration').value), loop: $('loop').checked, seed: seed ? Number(seed) : null,
    });
  } catch (error) {
    message('form-error', error.message);
  } finally {
    action = false;
    renderComposer();
    void refresh();
  }
};

$('cancel').onclick = async () => {
  action = true;
  renderComposer();
  try {
    state.generation = await api('/api/generate/cancel', 'POST');
  } catch (error) {
    message('form-error', error.message);
  } finally {
    action = false;
    renderComposer();
    void refresh();
  }
};

const formatTime = (seconds) => [seconds / 60, seconds % 60].map((part) => String(Math.floor(part)).padStart(2, '0')).join(':');

function setSlider(input, value) {
  input.value = value;
  input.style.setProperty('--cr-slider-fill', 100 * value / input.max + '%');
}

function renderPosition() {
  if (!track) return;
  const duration = audio.duration || track.duration;
  $('seek').max = duration;
  setSlider($('seek'), audio.currentTime);
  const time = formatTime(audio.currentTime) + ' / ' + formatTime(Math.round(duration));
  $('time').textContent = time;
  for (const cell of document.querySelectorAll('.track-time')) {
    const active = cell.dataset.track === track.id && (!audio.paused || audio.currentTime > 0);
    cell.textContent = active ? time : cell.dataset.duration;
    cell.classList.toggle('is-active', active);
    cell.style.setProperty('--progress', 100 * audio.currentTime / duration + '%');
  }
}

function renderPlayer() {
  const playing = !audio.paused;
  const phase = state?.generation?.phase;
  const busy = running.has(phase);
  message('job-status', busy ? phaseLabels[phase] : playing ? 'Playing' : audio.currentTime ? 'Paused' : phaseLabels[phase] ?? (track ? 'Ready' : ''));
  $('job-status').classList.toggle('is-live', busy || playing);
  $('player').classList.toggle('is-playing', playing);
  for (const id of ['play', 'position', 'volume', 'mute']) $(id).hidden = !track;
  for (const button of document.querySelectorAll('.play')) {
    const active = playing && button.dataset.track === track.id;
    setIcon(button, active ? 'pause' : 'play', active ? 'Pause' : 'Play');
  }
  renderPosition();
}

function togglePlay(next) {
  showTrack(next);
  if (!audio.paused) return audio.pause();
  audio.play().catch((error) => {
    if (error.name !== 'AbortError') showToast(error.message);
  });
}

$('play').onclick = () => togglePlay(track);
$('seek').oninput = () => { audio.currentTime = $('seek').value; };
let volume;
let loudness = 1; // for unmuting
function setVolume(value) {
  volume = value;
  spectrum.setVolume(value);
  setSlider($('volume'), value);
  setIcon($('mute'), value ? 'mute' : 'unmute', value ? 'Mute' : 'Unmute');
}
$('volume').oninput = () => setVolume(Number($('volume').value));
$('volume').onchange = () => { loudness = volume || loudness; };
$('mute').onclick = () => setVolume(volume ? 0 : loudness);
audio.ontimeupdate = audio.onloadedmetadata = renderPosition;
audio.onplay = () => { spectrum.start(); renderPlayer(); };
audio.onpause = audio.onseeked = renderPlayer;
audio.onended = () => { audio.currentTime = 0; renderPlayer(); };
setVolume(loudness);

const TONES = {
  red: '#e88a80', orange: '#f0ac6c', yellow: '#e8d57c', green: '#b5d68f', cyan: '#7fd5d2', blue: '#8ab0f2', violet: '#bd9df0',
};
const SHADES = { ...TONES, green: '#93d3ae' }; // of the background and the record
let toneTimer;
function setTone(name) {
  const names = Object.keys(TONES);
  const { style, dataset, classList } = $('player');
  const apply = (tone) => {
    dataset.tone = tone;
    style.setProperty('--tone', TONES[tone]);
    style.setProperty('--shade', SHADES[tone]);
  };
  clearInterval(toneTimer);
  classList.toggle('is-cycling', name === 'cycle');
  if (name === 'cycle') {
    const step = () => apply(names[(names.indexOf(dataset.tone) + 1) % names.length]);
    step();
    toneTimer = setInterval(step, 6000); // as long as the transition in style.css
  } else {
    apply(name);
  }
  for (const button of $('tones').children) button.setAttribute('aria-pressed', String(button.dataset.tone === name));
}
for (const name of [...Object.keys(TONES), 'cycle']) {
  const label = name === 'cycle' ? 'Change colours smoothly' : name[0].toUpperCase() + name.slice(1);
  const button = node('button', { type: 'button', title: label, onclick: () => {
    setTone(name);
    api('/api/player', 'PUT', { tone: name }).catch((error) => showToast(error.message));
  } });
  button.setAttribute('aria-label', label);
  button.dataset.tone = name;
  button.style.color = TONES[name] ?? '';
  $('tones').append(button);
}

function renderSave(button, published, saving = false) {
  setIcon(button, published ? 'saved' : 'save', published ? 'Saved to Media Library' : saving ? 'Saving to Media Library…'
    : state.media ? 'Save to Media Library' : 'Allow Media Library access in Crealika Desktop to save online');
  button.disabled = published || saving || !state.media;
}

// Download and, for a signed-in user, save to the Media Library.
function trackActions(item) {
  const download = iconButton('download', 'Download MP3', { href: '/api/tracks/' + item.id + '/audio', download: item.id + '.mp3' }, 'a');
  if (!state?.user) return [download];
  const save = node('button', { type: 'button', className: 'icon-button save' });
  save.dataset.track = item.id;
  renderSave(save, item.published);
  save.onclick = async () => {
    const render = (...status) => document.querySelectorAll('.save[data-track="' + item.id + '"]').forEach((button) => renderSave(button, ...status));
    render(false, true);
    try {
      await api('/api/tracks/' + item.id + '/media', 'POST');
      item.published = true;
      showToast('Saved to the Media Library.');
    } catch (error) {
      showToast(error.message);
    }
    render(item.published);
  };
  return [download, save];
}

function showTrack(next) {
  if (next.id !== track?.id) {
    audio.src = '/api/tracks/' + next.id + '/audio';
    audio.loop = next.loop;
  }
  track = next;
  $('play').dataset.track = next.id;
  const detail = [next.modelName, formatTime(next.duration), next.bpm && next.bpm + ' BPM', next.key, next.loop && 'Loop'];
  $('latest').replaceChildren(
    node('div', { className: 'track-heading' }, node('h3', { title: next.caption }, next.caption), ...trackActions(next)),
    node('p', { className: 'muted' }, detail.filter(Boolean).join(' · ')),
    node('p', { className: 'muted' }, new Date(next.createdAt).toLocaleString() + ' · Seed ' + next.seed),
  );
  renderPlayer();
}

async function loadTrack(id) {
  const request = ++trackRequest;
  try {
    const next = id ? await api('/api/tracks/' + id) : (await api('/api/tracks?limit=1')).tracks[0];
    if (next && request === trackRequest) showTrack(next);
  } catch (error) {
    if (request === trackRequest) showToast(error.message);
  }
}

// Shows the track on the Generate tab with its settings in the form, ready for another take.
function openTrack(item) {
  showTrack(item);
  $('caption').value = item.caption;
  $('lyrics').value = item.lyrics;
  $('seed').value = '';
  if (state.models.some(({ id }) => id === item.model)) $('model').value = item.model;
  $('loop').checked = item.loop;
  renderComposer();
  // A song can be shorter than the duration it was made with.
  const durations = [...$('duration').options].map(({ value }) => Number(value));
  $('duration').value = durations.find((value) => value >= (item.maxDuration ?? item.duration)) ?? durations.at(-1);
  message('form-error');
  selectTab('generate', true);
}

function historyItem(item) {
  const play = node('button', { type: 'button', className: 'icon-button play', onclick: () => togglePlay(item) });
  play.dataset.track = item.id;
  const time = node('span', { className: 'track-time' });
  time.dataset.track = item.id;
  time.dataset.duration = time.textContent = formatTime(item.duration);
  // The model has its own column in a wide window and goes under the title in a narrow one.
  const model = () => node('span', { className: 'track-model' }, item.modelName);
  return node('article', { className: 'track' }, play, time, model(),
    node('button', { type: 'button', className: 'track-open', title: item.caption, onclick: () => openTrack(item) },
      node('span', { className: 'track-title' }, item.caption), model()),
    ...trackActions(item));
}

async function loadHistory() {
  const request = ++historyRequest;
  const search = new URLSearchParams({ page: currentPage, q: $('history-query').value, model: $('history-model').value });
  try {
    const result = await api('/api/tracks?' + search);
    if (request !== historyRequest) return;
    const lastPage = Math.max(1, Math.ceil(result.total / result.limit));
    if (currentPage > lastPage) {
      currentPage = lastPage;
      return loadHistory();
    }
    $('history-list').replaceChildren(...(result.tracks.length
      ? result.tracks.map(historyItem)
      : [node('p', { className: 'muted' }, search.get('q') || search.get('model') ? 'No matching tracks.' : 'No tracks yet.')]));
    renderPlayer();
    $('history-pages').hidden = lastPage === 1;
    $('page-number').textContent = 'Page ' + currentPage + ' of ' + lastPage;
    $('previous').disabled = currentPage <= 1;
    $('next').disabled = currentPage >= lastPage;
  } catch (error) {
    if (request === historyRequest) showToast(error.message);
  }
}
$('history-query').oninput = () => {
  clearTimeout(historyDebounce);
  historyRequest++;
  currentPage = 1;
  historyDebounce = setTimeout(loadHistory, 200);
};
$('history-model').onchange = () => { currentPage = 1; void loadHistory(); };
$('previous').onclick = () => { currentPage--; void loadHistory(); };
$('next').onclick = () => { currentPage++; void loadHistory(); };

const modelCards = new Map();
function modelCard(model) {
  const status = node('p', { className: 'muted' });
  status.setAttribute('role', 'status');
  const progress = node('progress', { hidden: true });
  progress.setAttribute('aria-label', model.name + ' download');
  const button = node('button', { type: 'button', className: 'cr-button' });
  const link = ({ name, url }) => node('a', { href: url, target: '_blank', rel: 'noreferrer' }, name);
  const { license } = model;
  const terms = node('div', { className: 'model-license' },
    node('p', {}, 'License: ', license.url ? link(license) : license.name),
    ...(license.terms ? [node('p', { className: 'muted' }, license.terms)] : []),
    node('p', { className: 'model-sources' }, 'Source:', ...model.sources.map(link)));
  const card = node('article', { className: 'model-card' }, node('h2', {}, model.name), node('p', {}, model.description),
    terms, status, progress, node('div', { className: 'track-actions' }, button));
  $('model-list').append(card);
  modelCards.set(model.id, { status, progress, button });
  button.onclick = async () => {
    const active = state.download?.model === model.id && state.download.stage !== 'failed';
    downloadAction = true;
    renderModels();
    try {
      if (active) {
        await api('/api/download/pause', 'POST');
        state.download = null;
      } else {
        const { download } = await api('/api/models/' + model.id + '/download', 'POST');
        state.download = download;
      }
    } catch (error) {
      showToast(error.message);
    } finally {
      downloadAction = false;
      renderModels();
      void refresh();
    }
  };
}

function renderModels() {
  const active = state.download && state.download.stage !== 'failed' ? state.download : null;
  for (const model of state.models) {
    if (!modelCards.has(model.id)) modelCard(model);
    const { status, progress, button } = modelCards.get(model.id);
    const working = active?.model === model.id;
    const error = state.download?.model === model.id && state.download.error;
    const actionText = working ? (active.stage === 'checking' ? 'Verifying' : 'Downloading') + (active.file ? ' ' + active.file : '…') : '';
    const next = error || actionText || (model.ready ? 'Ready · ' + bytes(model.size) : bytes(model.missingBytes) + ' to download');
    if (status.textContent !== next) status.textContent = next;
    status.classList.toggle('error', Boolean(error));
    progress.hidden = !working;
    if (working && active.total > 0) {
      progress.max = active.total;
      progress.value = active.received;
    } else {
      progress.removeAttribute('value');
    }
    button.hidden = model.ready && !working;
    button.disabled = downloadAction || Boolean(active && !working);
    button.textContent = working ? 'Pause' : error ? 'Retry download' : 'Download / Resume';
  }
}

function renderOptions() {
  const signature = state.models.map(({ id, ready }) => id + ':' + ready).join();
  if (signature === modelSignature) return;
  modelSignature = signature;
  const previousModel = $('model').value;
  const previousFilter = $('history-model').value;
  $('model').replaceChildren(...state.models.map((model) => node('option', {
    value: model.id, textContent: model.name + (model.ready ? '' : ' · download required'),
  })));
  $('history-model').replaceChildren(node('option', { value: '' }, 'All models'),
    ...state.models.map((model) => node('option', { value: model.id, textContent: model.name })));
  $('model').value = previousModel || state.models.find((model) => model.ready)?.id || state.models[0].id;
  $('history-model').value = previousFilter;
}

function refresh() {
  clearTimeout(refreshTimer);
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = api('/api/state').then((next) => {
    const previous = state;
    state = next;
    const accountChanged = !previous || next.user?.id !== previous.user?.id || next.media !== previous.media;
    if (accountChanged || next.user?.name !== previous?.user?.name) header.setAccount(next.user ? { name: next.user.name } : null);
    if (next.preferences.theme !== previous?.preferences.theme) applyTheme(next.preferences.theme);
    if (!previous) setTone(next.tone);
    $('output-dir').textContent = state.outputDir;
    $('models-dir').textContent = state.dir;
    const missing = Object.values(state.engines).filter((engine) => !engine.ready).map((engine) => engine.name);
    message('engine-notice-text', missing.length ? 'Not installed: ' + missing.join(', ') : '');
    $('engine-notice').hidden = !missing.length;
    renderOptions();
    renderComposer();
    renderModels();
    message('connection-error');
    const made = next.generation?.trackId;
    const newTrack = made !== previous?.generation?.trackId && made;
    if (accountChanged || newTrack) {
      void loadTrack(newTrack || track?.id);
      if (tab === 'history') void loadHistory();
    }
  }).catch((error) => {
    message('connection-error', 'Could not refresh Music. ' + error.message);
  }).finally(() => {
    refreshing = null;
    const delay = refreshAgain ? 0 : running.has(state?.generation?.phase) || (state?.download && state.download.stage !== 'failed') ? 600 : 3500;
    refreshAgain = false;
    refreshTimer = setTimeout(refresh, delay);
  });
  return refreshing;
}

void refresh();
