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

const showSpectrum = createSpectrum($('spectrum'));
const tabs = ['generate', 'history', 'models'];
const running = new Set(['starting', 'planning', 'synthesizing', 'looping', 'saving']);
const phaseLabels = {
  starting: 'Preparing the model', planning: 'Planning the track', synthesizing: 'Synthesizing audio',
  looping: 'Joining the loop', saving: 'Saving MP3', done: 'MP3 ready', cancelled: 'Generation cancelled',
  failed: 'Generation failed',
};
const bytes = (value) => (value / 1e9).toFixed(2) + ' GB';
let tab = 'generate';
let state = null;
let activePlayer = null;
let currentPage = 1;
let historyRequest = 0;
let latestRequest = 0;
let latestTrack = null;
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

// Durations, lyrics and loops depend on the engine of the selected model.
function renderEngineOptions(id) {
  if ($('duration').dataset.engine === id) return;
  $('duration').dataset.engine = id;
  const { durations, defaultDuration, songs, loops } = state.engines[id];
  $('duration').replaceChildren(...durations.map((duration) => node('option', {
    value: duration, textContent: songs ? duration / 60 + ' min' : duration + ' sec', selected: duration === defaultDuration,
  })));
  $('duration-label').textContent = songs ? 'Maximum duration' : 'Duration';
  $('lyrics').required = songs;
  $('lyrics').placeholder = songs ? '[verse]\n…\n\n[chorus]\n…' : 'Leave blank for an instrumental track';
  $('lyrics-optional').hidden = songs;
  $('loop-setting').hidden = !loops;
}

function renderComposer() {
  if (!state) return;
  const model = state.models.find(({ id }) => id === $('model').value);
  const engine = state.engines[model.engine];
  renderEngineOptions(model.engine);
  const phase = state.generation?.phase;
  const busy = running.has(phase);
  const engineMissing = !engine.ready;
  $('generate').disabled = action || busy || !model.ready || engineMissing || (engine.loops && $('loop').checked && !engine.looping);
  $('cancel').hidden = !busy;
  $('cancel').disabled = action;
  $('model-notice').hidden = model.ready && !engineMissing;
  $('model-notice-text').textContent = engineMissing ? 'Install the ' + engine.name + ' engine in Crealika Desktop to use this model.' : 'Download this model to use it offline.';
  $('loop-hint').hidden = engineMissing || engine.looping;
  $('generation-progress').hidden = !busy;
  message('job-status', phaseLabels[phase]);
  message('job-error', state.generation?.error);
  const playing = Boolean(activePlayer && !activePlayer.paused && $('latest').contains(activePlayer));
  $('record').classList.toggle('is-active', playing);
  if (playing) showSpectrum(activePlayer);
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
      duration: Number($('duration').value), loop: $('loop').checked && !$('loop-setting').hidden, seed: seed ? Number(seed) : null,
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

function trackCard(track, preload = 'none') {
  const url = '/api/tracks/' + track.id + '/audio';
  const detail = [
    track.modelName, track.duration + ' sec', track.bpm && track.bpm + ' BPM', track.key, track.loop && 'Loop',
  ].filter(Boolean).join(' · ');
  const audio = node('audio', { src: url, controls: true, loop: track.loop, preload });
  audio.setAttribute('aria-label', 'Play ' + track.caption);
  audio.onplay = () => {
    if (activePlayer !== audio) activePlayer?.pause();
    activePlayer = audio;
    renderComposer();
  };
  audio.onpause = audio.onended = renderComposer;
  const publish = node('button', { type: 'button', className: 'cr-button' });
  const publicationStatus = node('span', { className: 'muted track-status' });
  publicationStatus.setAttribute('role', 'status');
  function status(saved, available) {
    publish.dataset.saved = String(saved);
    publish.disabled = saved || !available || publish.dataset.uploading === 'true';
    publish.textContent = saved ? 'Saved to Media Library' : 'Save to Media Library';
    publicationStatus.textContent = available ? '' : state?.user
      ? 'Allow Media Library access in Crealika Desktop.'
      : 'Sign in from Crealika Desktop to save online.';
  }
  publish.dataset.track = track.id;
  publish.updatePublication = status;
  status(track.published, state?.media);
  publish.onclick = async () => {
    publish.dataset.uploading = 'true';
    publish.disabled = true;
    publish.textContent = 'Saving…';
    try {
      await api('/api/tracks/' + track.id + '/media', 'POST');
      document.querySelectorAll('button[data-track="' + track.id + '"]').forEach((button) => {
        button.updatePublication(true, state?.media);
      });
      if (latestTrack?.id === track.id) latestTrack.published = true;
      showToast('Saved to the Media Library.');
    } catch (error) {
      status(false, state?.media);
      publicationStatus.textContent = error.message;
    } finally {
      delete publish.dataset.uploading;
      publish.disabled = publish.dataset.saved === 'true' || !state?.media;
    }
  };
  const info = node('details', {}, node('summary', {}, 'Track details'),
    node('p', { className: 'track-description' },
      [new Date(track.createdAt).toLocaleString(), 'Seed ' + track.seed, track.lyrics].filter(Boolean).join('\n')),
  );
  const download = node('a', { className: 'cr-button', href: url, download: track.id + '.mp3' }, 'Download MP3');
  return node('article', { className: 'track' }, node('h3', {}, track.caption), node('p', { className: 'muted' }, detail),
    audio, node('div', { className: 'track-actions' }, download, publish), publicationStatus, info);
}

async function loadLatest() {
  const request = ++latestRequest;
  try {
    const { tracks } = await api('/api/tracks?limit=1');
    if (request !== latestRequest) return;
    const next = tracks[0] ?? null;
    if (next?.id !== latestTrack?.id) {
      if ($('latest').contains(activePlayer)) activePlayer.pause();
      $('latest').replaceChildren(next ? trackCard(next, 'metadata') : node('p', { className: 'muted' }, 'Your latest track will appear here.'));
    } else if (next) {
      $('latest').querySelector('button[data-track]').updatePublication(next.published, state?.media);
    }
    latestTrack = next;
  } catch (error) {
    if (request === latestRequest) showToast(error.message);
  }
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
    if ($('history-list').contains(activePlayer)) activePlayer.pause();
    $('history-list').replaceChildren(...(result.tracks.length
      ? result.tracks.map((track) => trackCard(track))
      : [node('p', { className: 'muted' }, search.get('q') || search.get('model') ? 'No matching tracks.' : 'No tracks yet.')]));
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
    $('output-dir').textContent = state.outputDir;
    $('models-dir').textContent = state.dir;
    const missing = Object.values(state.engines).filter((engine) => !engine.ready).map((engine) => engine.name);
    message('engine-notice-text', missing.length ? 'Not installed: ' + missing.join(', ') : '');
    $('engine-notice').hidden = !missing.length;
    renderOptions();
    renderComposer();
    renderModels();
    message('connection-error');
    if (accountChanged || (next.generation?.trackId && next.generation.trackId !== latestTrack?.id)) {
      void loadLatest();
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
