import { applyTheme, confirmDialog, createIconButton, mountAppHeader, setIconButton, showToast } from '/crealika-ui-core/crealika-ui.js';
import { createPlayer, formatTime } from '/crealika-ui-core/crealika-player.js';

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

const player = createPlayer({
  onShow: renderLatest,
  onTone: (tone) => api('/api/player', 'PUT', { tone }).catch((error) => showToast(error.message)),
});
$('player').replaceWith(player.element);
const tabs = ['generate', 'history', 'models'];
const running = new Set(['starting', 'planning', 'synthesizing', 'looping', 'saving']);
const phaseLabels = {
  starting: 'Preparing the model', planning: 'Planning the track', synthesizing: 'Synthesizing audio',
  looping: 'Joining the loop', saving: 'Saving MP3', cancelled: 'Generation cancelled', failed: 'Generation failed',
};
const bytes = (value) => (value / 1e9).toFixed(2) + ' GB';
let tab = 'generate';
let state = null;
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
  player.setStatus(phaseLabels[phase], busy);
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

function renderSave(button, published, saving = false) {
  setIconButton(button, published ? 'saved' : 'save', published ? 'Saved to Media Library' : saving ? 'Saving to Media Library…'
    : state.media ? 'Save to Media Library' : 'Allow Media Library access in Crealika Desktop to save online');
  button.disabled = published || saving || !state.media;
}

const playable = (item) => Object.assign(item, { src: '/api/tracks/' + item.id + '/audio' });

// Download, delete and, for a signed-in user, save to the Media Library.
function trackActions(item) {
  const download = createIconButton('download', 'Download MP3', { href: item.src, download: item.id + '.mp3' });
  const remove = createIconButton('trash', 'Delete', { class: 'is-danger', onclick: () => removeTrack(item) });
  if (!state?.user) return [download, remove];
  const save = createIconButton('save', '', { 'data-save': item.id });
  renderSave(save, item.published);
  save.onclick = async () => {
    const render = (...status) => document.querySelectorAll('[data-save="' + item.id + '"]').forEach((button) => renderSave(button, ...status));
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
  return [download, save, remove];
}

async function removeTrack(item) {
  if (!await confirmDialog({
    title: 'Delete “' + item.caption + '”?',
    message: 'The file will be deleted from this computer.',
    note: 'If you saved a copy to the Media Library, it will stay there.',
    action: 'Delete',
    danger: true,
  })) return;
  try {
    await api('/api/tracks/' + item.id, 'DELETE');
  } catch (error) {
    return showToast(error.message);
  }
  if (player.track?.id === item.id) player.show(null);
  if (tab === 'history') void loadHistory();
}

// Under the player: the track in it.
function renderLatest() {
  const { track } = player;
  if (!track) return $('latest').replaceChildren(node('p', { className: 'muted' }, 'Your track will appear here.'));
  const detail = [track.modelName, formatTime(track.duration), track.bpm && track.bpm + ' BPM', track.key, track.loop && 'Loop'];
  $('latest').replaceChildren(
    node('div', { className: 'track-heading' }, node('h3', { title: track.caption }, track.caption), ...trackActions(track)),
    node('p', { className: 'muted' }, detail.filter(Boolean).join(' · ')),
    node('p', { className: 'muted' }, new Date(track.createdAt).toLocaleString() + ' · Seed ' + track.seed),
  );
}

async function loadTrack(id) {
  const request = ++trackRequest;
  try {
    const next = await api('/api/tracks/' + id);
    if (request !== trackRequest) return;
    player.show(playable(next));
    renderLatest(); // the same track in another account
  } catch (error) {
    if (request === trackRequest) showToast(error.message);
  }
}

// Shows the track on the Generate tab with its settings in the form, ready for another take.
function openTrack(item) {
  player.show(item);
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
  const row = player.createRow({
    track: playable(item), title: item.caption, note: item.modelName, onOpen: () => openTrack(item), actions: trackActions(item),
  });
  // The model has its own column in a wide window and goes under the title in a narrow one.
  row.querySelector('.cr-track-time').after(node('span', { className: 'track-model' }, item.modelName));
  return row;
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
    if (!previous) player.setTone(next.tone);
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
    const newTrack = previous && made !== previous.generation?.trackId && made;
    if (accountChanged || newTrack) {
      const id = newTrack || player.track?.id;
      if (id) void loadTrack(id);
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
