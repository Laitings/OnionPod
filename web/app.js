import { catalog, categories, podcastCategory, directoryShows, chartIds, rankedShows, mergeShows, unfollowedShows, showTerms, searchKeywords, rankSimilar, httpsUrl, parseFeed, readArtwork, readFeedEpisodes, episodeInboxUpdate, inboxNewestFirst, enqueue, episodeFeed, recentProgress, savedPosition, filterEpisodes, queueItems, resumeEpisode, time, durationLabel, readSettings, settingChoices, readBookmarks, addBookmark, groupBookmarks } from './model.js';
import { createSync } from './sync.js';

const $ = selector => document.querySelector(selector);
const native = window.OnionNative;
const audio = native ? null : new Audio();
const key = 'onionpod-v1';
let saved;
try { saved = JSON.parse(localStorage.getItem(key)) ?? {}; } catch { saved = {}; }
const state = {
  follows: saved.follows ?? [], queue: saved.queue ?? [], progress: saved.progress ?? {},
  episodeDetails: saved.episodeDetails ?? {}, nativeProgressAt: saved.nativeProgressAt ?? {},
  episodeActivity: saved.episodeActivity ?? {},
  inbox: saved.inbox ?? [],
  favorites: saved.favorites ?? [],
  hideListened: Boolean(saved.hideListened), inboxAll: Boolean(saved.inboxAll),
  hideAbout: Boolean(saved.hideAbout),
  showSettings: saved.showSettings ?? {}, oldestFirst: Boolean(saved.oldestFirst), episodeQuery: '',
  downloads: saved.downloads ?? [], current: saved.current ?? null, rate: saved.rate ?? 1,
  volume: Number.isFinite(saved.volume) ? Math.max(0, Math.min(1, saved.volume)) : 1,
  muted: Boolean(saved.muted), settings: readSettings(saved.settings), bookmarks: readBookmarks(saved.bookmarks),
  openEpisodeNotes: new Set(),
  page: 'discover', show: null, query: '', results: null, message: '', loading: false
};
let position = state.progress[state.current?.key] ?? 0;
let duration = 0;
let playing = false;
let activeKey = '';
let busy = false;
let lastCheckpoint = 0;
const observedPositions = new Map();
const episodePlayButtons = new Map();
let playingCard;
let queueSignature = signatureOf(saved.queue ?? []);
let followSignature;
let sleepAt = 0;
let sleepAtEnd = false;
let sleepRequest = 0;
let notifications = false;
let generation = 0;
let noticeTimer;
let nativeId = 0;
let endedKey = '';
let nativeQueueRevision = -1;
let nativeQueueReady;
const resumeLookups = new Map();
const waiting = new Map();
const feedCheckAfter = new Map();
const feedCheckInterval = 5 * 60_000;
let checkingFollows = false;
const chartCache = new Map();
const categoryPageSize = 25;
let loadingMoreCategory = false;
const exploreKey = 'onionpod-explore-v2';
const exploreMaxAge = 60 * 60_000;
let explore = readExploreCache();
let exploreJob = false;
let exploreRetryAfter = 0;
const searchCache = new Map();
const suggestKey = 'onionpod-suggest-v2';
const suggestMaxAge = 24 * 60 * 60_000;
let suggestions = readSuggestionCache();
let suggestJob = false;
let suggestRetryAfter = 0;
const initialRoute = { page: 'discover', depth: 0 };
const tabs = {
  discover: 'Discover', categories: 'Categories', category: 'Categories', show: 'Podcast',
  library: 'Library', favorites: 'Favorites', inbox: 'Inbox', queue: 'Queue', downloads: 'Downloads',
  settings: 'Settings', bookmarks: 'Bookmarks'
};
const coverUrls = new Map(catalog.map(show => [show.url, show.artwork]));
const coverJobs = new Map();
let activeCoverJobs = 0;
const pendingCovers = [];
const artworkWorkerScript = new URL('./artwork-worker.js?v=2', window.location.href).href;
const artworkReady = setupArtworkCache();
const sync = createSync({
  saved: saved.syncState,
  call: syncRequest,
  persist: save,
  local: () => ({ follows: state.follows, progress: state.progress, episodeDetails: state.episodeDetails, queue: queueItems(state.queue), inbox: state.inbox }),
  collect: native ? async ingest => {
    // The playback service can change the queue while the app is closed.
    await initializeNativeQueue();
    if (applyNativeQueue(await android('queue', { op: 'snapshot' }))) render();
    const pending = await android('local-progress');
    if (!pending.length) return;
    ingest(pending);
    if (save()) await android('local-progress-ack', { events: pending });
  } : null,
  apply: applySync,
  paint: paintSync
});
const coverObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    coverObserver.unobserve(entry.target);
    pendingCovers.push(entry.target);
  }
  loadVisibleCovers();
});

if (native) {
  $('[data-page=downloads]').hidden = false;
  // Sync lives in Settings on Android, where the top bar is narrow.
  $('#open-sync').hidden = true;
  $('#volume-control').hidden = true;
  native.onmessage = event => {
    const { id, value, error } = JSON.parse(event.data);
    const pending = waiting.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    waiting.delete(id);
    if (error) pending.reject(new Error(error));
    else pending.resolve(value);
  };
}
function android(action, data = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nativeId;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('Android did not respond. Try again.'));
    }, 20000);
    waiting.set(id, { timer, resolve, reject });
    native.postMessage(JSON.stringify({ id, action, data }));
  });
}

// On Android only podcasts with new episode alerts switched on fill the inbox, unless the inbox
// is set to take every followed podcast. The web has no alert switch, so every followed podcast does.
const inboxFeed = feed => !native || state.inboxAll || Boolean(state.showSettings[feed]?.notify);

// Released episodes of followed shows. Synced entries can arrive before their follow does.
function visibleInbox() {
  const now = Date.now();
  const followed = new Set(state.follows.map(show => show.url));
  return state.inbox.filter(episode => followed.has(episode.feed) && inboxFeed(episode.feed) && !(Date.parse(episode.date) > now));
}

function paintInboxCount() {
  const count = visibleInbox().length;
  $('#inbox-count').textContent = count > 99 ? '99+' : count || '';
}

function save() {
  const { follows, queue, progress, current, rate, volume, muted, downloads, episodeActivity, episodeDetails, nativeProgressAt, inbox, favorites, hideListened, inboxAll, hideAbout, showSettings, oldestFirst, settings, bookmarks } = state;
  publishQueue();
  shareFollows();
  paintInboxCount();
  try {
    localStorage.setItem(key, JSON.stringify({ follows, queue, progress, current, rate, volume, muted, downloads, episodeActivity, episodeDetails, nativeProgressAt, inbox, favorites, hideListened, inboxAll, hideAbout, showSettings, oldestFirst, settings, bookmarks, syncState: sync.data }));
    return true;
  } catch {
    notice('OnionPod could not save changes on this device.');
    return false;
  }
}

async function syncRequest(action, data) {
  let status, body;
  if (native) {
    ({ status, body } = await android('sync-' + action, data));
  } else {
    const response = await fetch('/api/sync/' + action, data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    status = response.status;
    try { body = await response.json(); } catch { body = {}; }
  }
  if (status >= 200 && status < 300 && (action !== 'session' || typeof body?.enabled === 'boolean')) return body;
  const error = new Error(body?.error || (status === 403
    ? 'This network cannot reach the private sync server.' : 'The sync server is unavailable.'));
  error.status = status;
  throw error;
}

function signatureOf(items) {
  return items.map(item => item.key).join('\n');
}

// Web queue edits are recorded here. Android records them from the service's snapshot.
function publishQueue() {
  const signature = signatureOf(state.queue);
  if (native || signature === queueSignature) return;
  queueSignature = signature;
  if (sync.data.queueAt) sync.recordQueue(queueItems(state.queue));
}

function applyQueue(items, at) {
  // The first sync keeps both queues instead of dropping one.
  const merge = !sync.data.queueAt && state.queue.length > 0;
  const next = merge ? queueItems([...items, ...state.queue.filter(own => !items.some(item => item.key === own.key))]) : items;
  const stamp = merge ? Math.max(Date.now(), at + 1) : at;
  if (native) {
    android('queue', { op: 'replace', items: next, at: stamp })
      .then(snapshot => { if (applyNativeQueue(snapshot)) render(); })
      .catch(() => {});
  } else {
    state.queue = next;
    queueSignature = signatureOf(next);
    if (state.page === 'queue') render();
    $('#queue-count').textContent = next.length || '';
  }
  if (merge) sync.recordQueue(next, stamp);
}

function applySync(changes) {
  let libraryChanged = false;
  let progressChanged = false;
  let inboxChanged = false;
  for (const { type, key, value, at, episode } of changes) {
    if (type === 'inbox') {
      const present = state.inbox.some(item => item.key === key);
      if (value === null && present) {
        state.inbox = state.inbox.filter(item => item.key !== key);
        inboxChanged = true;
      } else if (value && !present) {
        state.inbox.push({ ...value, discoveredAt: value.discoveredAt ?? Date.now() });
        inboxChanged = true;
      }
    } else if (type === 'queue') {
      if (at > sync.data.queueAt) applyQueue(value, at);
    } else if (type === 'follow') {
      const existing = state.follows.some(show => show.url === key);
      if (value === null && existing) {
        state.follows = state.follows.filter(show => show.url !== key);
        delete state.episodeActivity[key];
        feedCheckAfter.delete(key);
        state.inbox = state.inbox.filter(episode => episode.feed !== key);
        libraryChanged = true;
      } else if (value && !existing) {
        state.follows.push(value);
        libraryChanged = true;
      }
    } else if (type === 'progress') {
      if (episode) state.episodeDetails[key] = episode;
      if (at >= (state.nativeProgressAt[key] ?? 0) && state.progress[key] !== value) {
        state.progress[key] = value;
        progressChanged = true;
        if (state.current?.key === key && !playing && !activeKey) {
          position = value;
          player();
        }
      }
    }
  }
  if (libraryChanged || (progressChanged && !playing && ['show', 'queue', 'downloads', 'favorites'].includes(state.page))) render();
  else if (inboxChanged && state.page === 'inbox') render();
  if (inboxChanged) paintInboxCount();
  if (state.page === 'discover') paintContinueListening();
  if (libraryChanged) refreshFollowedFeeds();
}

function paintSync() {
  const { enabled, message } = sync.status();
  const connected = sync.data.signedIn;
  $('#sync-form').hidden = connected || enabled === false;
  $('#sync-controls').hidden = !connected;
  $('#sync-status').textContent = message || (connected ? 'Signed in. Your follows and listening progress sync here.'
    : enabled === false ? 'Sync is waiting for the server account to be set up.'
      : 'Sign in with the same OnionPod sync password on both devices.');
  refreshExplore();
  refreshSuggestions();
}

function notice(message) {
  const element = $('#notice');
  element.hidden = false;
  element.textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element.hidden = true; }, 4800);
}

function el(tag, cls, label) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (label !== undefined) element.textContent = label;
  return element;
}
function button(label, fn, cls = 'outline') {
  const element = el('button', cls, label);
  element.type = 'button';
  element.addEventListener('click', fn);
  return element;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function backButton(label) {
  const control = button(label, goBack, 'back');
  control.prepend(icon('back'));
  return control;
}

function paintRange(slider) {
  const max = Number(slider.max) || 0;
  slider.style.setProperty('--fill', (max ? Number(slider.value) / max * 100 : 0) + '%');
}

function paintEpisodeButton(control, symbol, action, title) {
  control.replaceChildren(icon(symbol));
  control.title = action;
  control.setAttribute('aria-label', action + ' ' + title);
}

function episodeButton(symbol, action, episode, fn) {
  const control = button('', fn, 'outline episode-icon');
  paintEpisodeButton(control, symbol, action, episode.title);
  return control;
}

function paintFavorite(control, selected) {
  control.replaceChildren(icon('heart'));
  control.title = selected ? 'Remove from favorites' : 'Save to favorites';
  control.setAttribute('aria-pressed', String(selected));
}
function setupArtworkCache() {
  if (!('serviceWorker' in navigator)) return Promise.resolve();
  const worker = navigator.serviceWorker;
  worker.register(artworkWorkerScript).catch(() => {});
  if (worker.controller?.scriptURL === artworkWorkerScript) return Promise.resolve();
  return new Promise(resolve => {
    const ready = () => {
      clearTimeout(timer);
      worker.removeEventListener('controllerchange', changed);
      resolve();
    };
    const changed = () => {
      if (worker.controller?.scriptURL === artworkWorkerScript) ready();
    };
    const timer = setTimeout(ready, 1200);
    worker.addEventListener('controllerchange', changed);
  });
}

function showImage(panel, source, retryAfterUpdate = true) {
  if (!httpsUrl(source)) return;
  const image = el('img');
  image.alt = '';
  image.loading = 'lazy';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    const worker = navigator.serviceWorker;
    worker?.controller?.postMessage({ type: 'forget-artwork', url: source });
    image.remove();
    if (retryAfterUpdate && worker?.controller && worker.controller.scriptURL !== artworkWorkerScript) {
      worker.addEventListener('controllerchange', () => showImage(panel, source, false), { once: true });
    }
  });
  artworkReady.then(() => {
    if (!panel.isConnected) return;
    image.src = source;
    panel.append(image);
  });
}

function loadVisibleCovers() {
  while (activeCoverJobs < 3 && pendingCovers.length) {
    const panel = pendingCovers.shift();
    if (!panel.isConnected) continue;
    const url = panel.dataset.artworkFeed;
    let job = coverJobs.get(url);
    if (coverUrls.has(url)) {
      showImage(panel, coverUrls.get(url));
      continue;
    }
    if (!job) {
      activeCoverJobs++;
      job = request('/api/feed?url=' + encodeURIComponent(url), url)
        .then(data => {
          const source = readArtwork(data.body, data.url);
          coverUrls.set(url, source);
          return source;
        })
        .catch(() => '')
        .finally(() => {
          coverJobs.delete(url);
          activeCoverJobs--;
          loadVisibleCovers();
        });
      coverJobs.set(url, job);
    }
    job.then(source => { if (panel.isConnected) showImage(panel, source); });
  }
}

function artwork(item, cls = 'cover', lookup = false) {
  const fallback = item.mark ?? item.title?.slice(0, 1) ?? '◉';
  const panel = el('div', cls + (item.color ? ' ' + item.color : ''), fallback);
  panel.setAttribute('aria-hidden', 'true');
  const source = item.artwork || coverUrls.get(item.url ?? item.feed);
  if (source) showImage(panel, source);
  else if (lookup && httpsUrl(item.url ?? item.feed)) {
    panel.dataset.artworkFeed = item.url ?? item.feed;
    coverObserver.observe(panel);
  }
  return panel;
}

function updateEpisodeBadges() {
  for (const badge of document.querySelectorAll('[data-episode-badge]')) {
    const count = state.episodeActivity[badge.dataset.episodeBadge]?.unread ?? 0;
    badge.hidden = count === 0;
    badge.firstChild.textContent = String(count);
    badge.lastChild.textContent = count === 1 ? ' new episode' : ' new episodes';
  }
}

function toggleFollow(show) {
  const url = show.url;
  const following = state.follows.some(item => item.url === url);
  if (following) {
    state.follows = state.follows.filter(item => item.url !== url);
    delete state.episodeActivity[url];
    feedCheckAfter.delete(url);
    state.inbox = state.inbox.filter(episode => episode.feed !== url);
    sync.record('follow', url, null, true);
  } else {
    const { episodes, notesFor, releaseTiming, reason, ...details } = show;
    details.artwork ||= coverUrls.get(url);
    state.follows.push(details);
    if (episodes) markShowOpened(show);
    sync.record('follow', url, details, true);
  }
  save();
  if (!following) refreshFollowedFeeds();
  return !following;
}

function paintFollowButton(control, title, following) {
  control.replaceChildren(icon(following ? 'check' : 'plus'));
  control.setAttribute('aria-pressed', String(following));
  control.title = (following ? 'Unfollow ' : 'Follow ') + title;
}

function grid(items) {
  const panel = el('div', 'grid');
  const followed = new Set(state.follows.map(show => show.url));
  const inLibrary = state.page === 'library';
  for (const item of items) {
    const wrapper = el('article', 'podcast-card');
    const card = button('', () => openFeed(item.url, item), 'card');
    card.append(artwork(item, 'cover', true), el('strong', '', item.title), el('small', '', item.author || 'Podcast'));
    if (item.reason) card.append(el('small', 'reason', item.reason));
    const badge = el('span', 'episode-badge');
    badge.dataset.episodeBadge = item.url;
    badge.hidden = true;
    badge.append(el('span'), el('span', 'sr-only'));
    card.append(badge);
    const followButton = button('', () => {
      const isFollowing = toggleFollow(item);
      if (inLibrary && !isFollowing) {
        const index = Array.from(panel.children).indexOf(wrapper);
        render();
        const controls = document.querySelectorAll('#content .card-follow');
        (controls[Math.min(index, controls.length - 1)] ?? $('[data-page=library]')).focus();
      } else {
        paintFollowButton(followButton, item.title, isFollowing);
        updateEpisodeBadges();
      }
    }, 'card-follow');
    followButton.setAttribute('aria-label', 'Follow ' + item.title);
    paintFollowButton(followButton, item.title, followed.has(item.url));
    const actions = el('div', 'card-actions');
    const category = podcastCategory(item);
    if (category) {
      const categoryButton = button(category.title, () => openCategory(category), 'card-category');
      categoryButton.setAttribute('aria-label', 'Browse ' + category.title);
      actions.append(categoryButton);
    }
    actions.append(followButton);
    wrapper.append(card, actions);
    panel.append(wrapper);
  }
  return panel;
}

function navigate(route) {
  const previous = history.state?.onionPod ?? initialRoute;
  if (route.page === previous.page && route.query === previous.query &&
      route.categoryId === previous.categoryId && route.url === previous.url) return;
  const next = { ...route, depth: previous.depth + 1 };
  history.pushState({ onionPod: next }, '');
  showRoute(next);
}

function openCategory(category) {
  const from = state.page === 'category' ? state.category.title : tabs[state.page].toLowerCase();
  navigate({ page: 'category', categoryId: category.id, categoryTitle: category.title, backLabel: 'Back to ' + from });
}

function showRoute(route) {
  const version = ++generation;
  state.page = route.page;
  state.loading = false;
  state.message = '';
  $('#feed-dialog').close();
  if (route.page === 'category') {
    state.categoryBackLabel = route.backLabel ?? 'Back to categories';
    const category = categories.find(item => item.id === route.categoryId)
      ?? { id: route.categoryId, title: route.categoryTitle };
    loadCategory(category, version);
  } else if (route.page === 'show') {
    state.returnPage = route.from;
    state.backLabel = route.backLabel;
    loadFeed(route.url, route.hint, version);
  } else if (route.page === 'discover' && route.query) {
    loadSearch(route.query, version);
  } else {
    if (route.page === 'discover') { state.query = ''; state.results = null; }
    render();
  }
  if (route.page === 'library' || route.page === 'inbox') refreshFollowedFeeds();
  if (route.page === 'inbox') refreshInboxPlayback();
  if (route.page === 'discover' && !route.query) refreshExplore();
  window.scrollTo(0, 0);
}

function goBack() {
  if (history.state?.onionPod?.depth > 0) history.back();
}

function episodeWithResume(episode) {
  return { ...episode, resume: state.progress[episode.key], resumeAt: sync.data.progressAt[episode.key] };
}

function applyNativeQueue(snapshot) {
  if (!snapshot || snapshot.revision < 1 || snapshot.revision <= nativeQueueRevision) return false;
  nativeQueueRevision = snapshot.revision;
  state.queue = snapshot.items;
  if (sync.data.queueAt && snapshot.at > sync.data.queueAt) sync.recordQueue(queueItems(snapshot.items), snapshot.at);
  save();
  return true;
}

function initializeNativeQueue() {
  if (!nativeQueueReady) {
    nativeQueueReady = android('queue', { op: 'initialize', items: state.queue.map(episodeWithResume) })
      .then(snapshot => { if (applyNativeQueue(snapshot)) render(); })
      .catch(error => { nativeQueueReady = undefined; throw error; });
  }
  return nativeQueueReady;
}

async function editQueue(op, episode, index) {
  try {
    if (native) {
      await initializeNativeQueue();
      applyNativeQueue(await android('queue', {
        op, key: episode.key, ...(op === 'add' ? { episode: episodeWithResume(episode) } : {})
      }));
    } else if (op === 'add') {
      state.queue = enqueue(state.queue, episode);
    } else if (op === 'remove') {
      state.queue = state.queue.filter(item => item.key !== episode.key);
    } else if (index > 0 && state.queue[index]?.key === episode.key) {
      [state.queue[index - 1], state.queue[index]] = [state.queue[index], state.queue[index - 1]];
    }
    save();
    render();
    if (op === 'add') notice('Added to your queue.');
  } catch (error) { notice(error.message); }
}

const rateFor = feed => state.showSettings[feed]?.rate ?? state.rate;
const introFor = feed => state.showSettings[feed]?.intro ?? 0;

function shareShowSettings() {
  if (native) android('show-settings', { defaultRate: state.rate, shows: state.showSettings }).catch(() => {});
}

function bookmarkCurrent() {
  const current = state.current;
  if (!current) return;
  const moment = Math.floor(position);
  const id = crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
  const next = addBookmark(state.bookmarks, { ...current, feed: episodeFeed(current.key) }, moment, id, Date.now());
  if (!next) {
    notice(state.bookmarks.some(item => item.episode.key === current.key && Math.abs(item.position - moment) < 1)
      ? 'This moment is already bookmarked.' : 'This episode cannot be bookmarked.');
    return;
  }
  state.bookmarks = next;
  if (save()) notice('Bookmarked at ' + time(moment) + '.');
  if (state.page === 'bookmarks') render();
}

async function playBookmark(bookmark) {
  const { episode, position: moment } = bookmark;
  if (episode.key === activeKey && duration) {
    await seek(moment);
    if (!playing) await start(episode);
  } else await start(episode, false, moment);
}

function slideOut(row, delay = 0) {
  return row.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateX(105%)', opacity: 0 }],
    { duration: 300, delay, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'forwards' }).finished.catch(() => {});
}

// Takes bookmarks away and lets what is left glide up into the gap.
function removeBookmarks(ids) {
  const before = new Map([...document.querySelectorAll('[data-glide]')].map(item => [item.dataset.glide, item.getBoundingClientRect()]));
  state.bookmarks = state.bookmarks.filter(item => !ids.has(item.id));
  save();
  render();
  if (!reducedMotion.matches) {
    glide(new Map([...document.querySelectorAll('[data-glide]')].map(item => [item, before.get(item.dataset.glide)])), '[data-glide]');
  }
}

// The first press arms the button, so one stray tap cannot delete a group of bookmarks.
function armedButton(label, armedLabel, action) {
  let timer;
  const control = button(label, () => {
    if (control.dataset.armed === undefined) {
      control.dataset.armed = '';
      control.textContent = armedLabel;
      timer = setTimeout(() => {
        delete control.dataset.armed;
        control.textContent = label;
      }, 4000);
      return;
    }
    clearTimeout(timer);
    action();
  });
  return control;
}

function bookmarksPage() {
  const page = el('div', 'bookmarks');
  if (!state.bookmarks.length) {
    page.append(el('p', 'empty', 'Tap the bookmark button in the player to save a moment in an episode. It will be listed here.'));
    return page;
  }
  for (const group of groupBookmarks(state.bookmarks)) {
    const section = el('section', 'bookmark-group');
    const header = el('header');
    const names = el('div', 'bookmark-names');
    names.append(el('strong', '', group.episode.title), el('small', '', group.episode.show));
    header.dataset.glide = 'episode:' + group.episode.key;
    const clear = armedButton('Delete all', 'Confirm', async () => {
      if (section.dataset.leaving !== undefined) return;
      section.dataset.leaving = '';
      clear.disabled = true;
      if (!reducedMotion.matches) {
        await Promise.all([...section.querySelectorAll('.bookmark')].slice(0, 8).map((row, index) => slideOut(row, index * 70)));
      }
      removeBookmarks(new Set(group.bookmarks.map(item => item.id)));
      ($('.bookmark-jump') ?? $('[data-page=bookmarks]')).focus();
    });
    clear.setAttribute('aria-label', 'Delete all bookmarks in ' + group.episode.title);
    header.append(artwork(group.episode, 'mini-cover', true), names, clear);
    section.append(header);
    for (const bookmark of group.bookmarks) {
      const row = el('div', 'bookmark');
      row.dataset.glide = bookmark.id;
      const jump = button('', () => playBookmark(bookmark), 'bookmark-jump');
      jump.append(el('b', '', time(bookmark.position)), el('small', '', 'Saved ' + new Date(bookmark.at).toLocaleDateString()));
      jump.setAttribute('aria-label', 'Play ' + group.episode.title + ' from ' + time(bookmark.position));
      const remove = button('', async () => {
        if (row.dataset.leaving !== undefined) return;
        row.dataset.leaving = '';
        const index = [...document.querySelectorAll('.bookmark-jump')].indexOf(jump);
        if (!reducedMotion.matches) await slideOut(row);
        removeBookmarks(new Set([bookmark.id]));
        const left = document.querySelectorAll('.bookmark-jump');
        (left[Math.min(index, left.length - 1)] ?? $('#app-back'))?.focus();
      }, 'outline episode-icon');
      remove.append(icon('close'));
      remove.title = 'Delete bookmark';
      remove.setAttribute('aria-label', 'Delete bookmark at ' + time(bookmark.position));
      row.append(jump, remove);
      section.append(row);
    }
    page.append(section);
  }
  return page;
}

function setDefaultRate(rate) {
  state.rate = rate;
  save();
  shareShowSettings();
  if (state.current && state.showSettings[state.current.feed]?.rate === undefined) {
    $('#rate').value = state.rate;
    applyRate(state.rate);
  }
}

// Android reads skip and rewind lengths in its playback service, which runs without the web layer.
function shareSettings() {
  if (native) android('settings', state.settings).catch(() => {});
}

function changeSetting(name, value) {
  state.settings = { ...state.settings, [name]: value };
  save();
  shareSettings();
  paintSkips();
}

function paintSkips() {
  const { skipBack, skipForward } = state.settings;
  for (const [id, seconds, label] of [['#rewind', skipBack, 'Back '], ['#forward', skipForward, 'Forward ']]) {
    const control = $(id);
    control.setAttribute('aria-label', label + seconds + ' seconds');
    control.title = label + seconds + ' seconds';
    control.querySelector('small').textContent = seconds;
  }
}

function secondsLabel(value) {
  return value === 0 ? 'Off' : value < 60 || value % 60 ? value + ' s' : value / 60 + ' min';
}

function settingsPage() {
  const page = el('div', 'settings');
  const section = title => {
    const group = el('section', 'settings-group');
    group.append(el('h2', '', title));
    page.append(group);
    return group;
  };
  const row = (group, label, control, hint) => {
    const line = el('div', 'settings-row');
    const text = el('div', 'settings-text');
    const name = el(control.tagName === 'SELECT' ? 'label' : 'span', '', label);
    control.id ||= 'setting-' + label.toLowerCase().replace(/[^a-z]+/g, '-');
    if (control.tagName === 'SELECT') name.htmlFor = control.id;
    else control.setAttribute('aria-label', label);
    text.append(name);
    if (hint) text.append(el('small', '', hint));
    line.append(text, control);
    group.append(line);
  };
  const select = (options, current, change) => {
    const control = el('select');
    for (const [value, text] of options) {
      const option = el('option', '', text);
      option.value = String(value);
      control.append(option);
    }
    control.value = String(current);
    control.addEventListener('change', () => change(control.value));
    return control;
  };
  const choice = name => select(settingChoices[name].map(value => [value, secondsLabel(value)]), state.settings[name],
    value => changeSetting(name, Number(value)));

  const playback = section('Playback');
  const rates = [...$('#rate').options].map(option => [option.value, option.textContent]);
  row(playback, 'Default speed', select(rates, state.rate, value => setDefaultRate(Number(value))),
    'Podcasts with their own speed keep it. Set one on the podcast page.');
  row(playback, 'Skip back', choice('skipBack'));
  row(playback, 'Skip forward', choice('skipForward'));
  if (native) {
    row(playback, 'Rewind when headphones disconnect', choice('disconnectRewind'),
      'When Bluetooth or wired audio drops and playback pauses.');
    row(playback, 'Rewind after a call', choice('callRewind'), 'Phone and internet calls.');
    const alerts = section('Notifications');
    row(alerts, 'New episode alerts', notificationButton(), 'Checks every few hours. Turn alerts on for each podcast on its page.');
  }
  const syncing = section('Sync');
  const { message } = sync.status();
  syncing.append(el('p', 'meta', message || (sync.data.signedIn
    ? 'Signed in. Follows, the queue, and listening progress sync with your other devices.'
    : 'Sign in to sync follows, the queue, and listening progress between devices.')));
  const actions = el('div', 'library-actions');
  if (sync.data.signedIn) actions.append(button('Sync now', () => sync.run(), 'primary'));
  actions.append(button(sync.data.signedIn ? 'Manage sync' : 'Sign in', openSync));
  syncing.append(actions);
  return page;
}

function shareFollows() {
  if (!native) return;
  const items = state.follows.filter(({ url }) => state.showSettings[url]?.notify).map(({ url, title }) => ({ url, title }));
  const signature = JSON.stringify(items);
  if (signature === followSignature) return;
  followSignature = signature;
  android('follows', { items }).catch(() => { followSignature = undefined; });
}

function changeShowSetting(feed, name, value) {
  const settings = { ...state.showSettings[feed] };
  if (value === undefined) delete settings[name];
  else settings[name] = value;
  if (Object.keys(settings).length) state.showSettings[feed] = settings;
  else delete state.showSettings[feed];
  save();
  shareShowSettings();
}

async function applyRate(rate) {
  try {
    if (native && activeKey) await android('rate', { rate });
    else if (audio) audio.playbackRate = rate;
  } catch (error) { notice(error.message); }
}

// Only podcasts with alerts switched on are checked for new episodes.
async function setShowAlerts(feed, on) {
  changeShowSetting(feed, 'notify', on || undefined);
  shareFollows();
  if (!on || notifications) return notice(on ? 'You will be told about new episodes of this podcast.' : 'Alerts off for this podcast.');
  try {
    notifications = await android('notifications', { enabled: true });
    notice(notifications ? 'You will be told about new episodes of this podcast. Checks run every few hours.'
      : 'Allow notifications for OnionPod in Android settings to get alerts.');
  } catch (error) { notice(error.message); }
}

function showPlayback(feed) {
  const panel = el('div', 'show-playback');
  const choose = (label, options, current, change) => {
    const wrapper = el('label', '', label);
    const select = el('select');
    for (const [value, text] of options) {
      const option = el('option', '', text);
      option.value = value;
      select.append(option);
    }
    select.value = current;
    select.addEventListener('change', () => change(select.value));
    wrapper.append(select);
    panel.append(wrapper);
  };
  const rates = [...$('#rate').options].map(option => [option.value, option.textContent]);
  choose('Speed for this podcast', [['', 'Default'], ...rates], String(state.showSettings[feed]?.rate ?? ''), value => {
    changeShowSetting(feed, 'rate', value ? Number(value) : undefined);
    if (state.current?.feed === feed) { $('#rate').value = rateFor(feed); applyRate(rateFor(feed)); }
  });
  choose('Skip intro', [['0', 'Off'], ['15', '15 s'], ['30', '30 s'], ['45', '45 s'], ['60', '1 min'],
    ['90', '1.5 min'], ['120', '2 min'], ['180', '3 min']], String(introFor(feed)),
  value => changeShowSetting(feed, 'intro', Number(value) || undefined));
  return panel;
}

// Shows the chosen sleep timer and, while it counts down, the minutes left.
function paintSleep(seconds) {
  const select = $('#sleep');
  select.closest('.sleep').toggleAttribute('data-on', seconds !== 0);
  if (document.activeElement === select) return;
  let running = select.querySelector('[data-running]');
  if (seconds > 0) {
    if (!running) {
      running = el('option');
      running.dataset.running = '';
      running.value = 'running';
      running.hidden = true;
      select.append(running);
    }
    running.textContent = Math.ceil(seconds / 60) + 'm';
    select.value = 'running';
  } else {
    running?.remove();
    select.value = String(seconds);
  }
}

function webSleepRemaining() {
  if (sleepAtEnd) return -1;
  return sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 1000)) : 0;
}

function checkWebSleep() {
  if (sleepAt && Date.now() >= sleepAt) {
    sleepAt = 0;
    audio.pause();
  }
  paintSleep(webSleepRemaining());
}

async function setSleep(minutes) {
  try {
    if (native) {
      sleepRequest++;
      await android('sleep', { minutes });
    } else {
      sleepAtEnd = minutes < 0;
      sleepAt = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
    }
    $('#sleep').blur();
    paintSleep(minutes < 0 ? -1 : minutes * 60);
  } catch (error) { notice(error.message); }
}

function notificationButton() {
  const control = button('', async () => {
    control.disabled = true;
    try {
      const wanted = !notifications;
      notifications = await android('notifications', { enabled: wanted });
      notice(notifications ? 'You will be told about new episodes. Checks run every few hours.'
        : wanted ? 'Allow notifications for OnionPod in Android settings to turn this on.' : 'Notifications turned off.');
    } catch (error) { notice(error.message); }
    control.disabled = false;
    paint();
  });
  const paint = () => {
    control.textContent = notifications ? 'On' : 'Off';
    control.setAttribute('aria-pressed', String(notifications));
  };
  paint();
  return control;
}

function findResumeEpisode(key) {
  return state.episodeDetails[key] ?? (state.current?.key === key ? resumeEpisode(state.current) : null);
}

function recoverResumeEpisode(key) {
  if ((resumeLookups.get(key) ?? 0) > Date.now()) return;
  resumeLookups.set(key, Date.now() + 60_000);
  const url = episodeFeed(key);
  requestSource(url).then(data => {
    const show = parseFeed(data.body, data.url, url);
    const episode = resumeEpisode(show.episodes.find(item => item.key === key));
    if (!episode) return;
    state.episodeDetails[key] = episode;
    save();
    paintContinueListening();
  }).catch(() => { /* Keep any available local resume option. */ });
}

const continueLimit = 6;

function paintContinueListening() {
  const panel = $('#continue-listening');
  if (!panel) return;
  const candidates = recentProgress(state.progress, sync.data.progressAt, state.current?.key, state.nativeProgressAt,
    sync.data.dismissedAt);
  if (navigator.onLine) {
    for (const candidate of candidates.slice(0, continueLimit)) {
      if (!findResumeEpisode(candidate.key)) recoverResumeEpisode(candidate.key);
    }
  }
  const items = [];
  for (const candidate of candidates) {
    const episode = findResumeEpisode(candidate.key);
    if (!episode) continue;
    items.push({ episode, position: candidate.position });
    if (items.length >= continueLimit) break;
  }
  panel.hidden = !items.length;
  if (!items.length) {
    delete panel.dataset.episodes;
    return;
  }
  const signature = items.map(item => item.episode.key).join('\n');
  if (panel.dataset.episodes !== signature) {
    panel.dataset.episodes = signature;
    const heading = el('div', 'section-head');
    heading.append(el('h2', '', 'Continue Listening'));
    const list = el('div', 'grid');
    const existing = new Map([...panel.querySelectorAll('article')].map(card => [card.dataset.key, card]));
    for (const { episode } of items) {
      if (existing.has(episode.key)) {
        list.append(existing.get(episode.key));
        continue;
      }
      const wrapper = el('article', 'podcast-card');
      wrapper.dataset.key = episode.key;
      const card = button('', () => openFeed(episode.feed, { title: episode.show, artwork: episode.artwork }), 'card');
      card.append(artwork(episode, 'cover', true), el('strong', '', episode.title), el('small', '', episode.show));
      const actions = el('div', 'card-actions');
      const meta = el('small', 'continue-meta');
      meta.dataset.episode = episode.key;
      const play = button('Resume', () => start(episode), 'primary continue-action');
      play.dataset.episode = episode.key;
      play.setAttribute('aria-label', 'Resume ' + episode.title);
      actions.append(meta, play);
      const remove = button('', () => removeFromContinue(episode.key), 'continue-remove');
      remove.append(icon('close'));
      remove.dataset.episode = episode.key;
      remove.title = 'Remove from Continue Listening';
      remove.setAttribute('aria-label', 'Remove ' + episode.title + ' from Continue Listening');
      wrapper.append(card, actions, remove);
      list.append(wrapper);
    }
    panel.replaceChildren(heading, list);
  }
  const positions = new Map(items.map(item => [item.episode.key, item.position]));
  for (const meta of panel.querySelectorAll('.continue-meta')) {
    meta.textContent = time(positions.get(meta.dataset.episode) ?? 0);
  }
  for (const play of panel.querySelectorAll('.continue-action')) {
    const pause = activeKey === play.dataset.episode && playing;
    play.textContent = pause ? 'Pause' : 'Resume';
  }
  paintContinueRemove();
}

// The playing episode would reappear at its next checkpoint, so it cannot be removed.
function paintContinueRemove() {
  for (const remove of document.querySelectorAll('#continue-listening .continue-remove')) {
    remove.hidden = playing && remove.dataset.episode === activeKey;
  }
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// The card lifts, spins away, and leaves a small burst of green sparks.
async function dissolve(card) {
  const box = card.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  for (let index = 0; index < 18; index++) {
    const spark = el('span', 'spark');
    spark.style.left = x + 'px';
    spark.style.top = y + 'px';
    document.body.append(spark);
    const angle = index / 18 * Math.PI * 2;
    const reach = Math.min(box.width, 280) * (0.45 + Math.random() * 0.35);
    spark.animate([
      { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(angle) * reach}px), calc(-50% + ${Math.sin(angle) * reach}px)) scale(0)`, opacity: 0 }
    ], { duration: 520 + Math.random() * 200, delay: 140, easing: 'cubic-bezier(.15,.7,.3,1)', fill: 'both' })
      .finished.finally(() => spark.remove());
  }
  await card.animate([
    { transform: 'none', opacity: 1, filter: 'blur(0)' },
    { transform: 'scale(1.07) rotate(-2deg)', opacity: 1, filter: 'blur(0)', offset: 0.3 },
    { transform: 'translateY(24px) scale(.2) rotate(14deg)', opacity: 0, filter: 'blur(7px)' }
  ], { duration: 460, easing: 'cubic-bezier(.45,0,.75,.4)', fill: 'forwards' }).finished;
}

// Remaining cards glide from their old places into the gap.
function glide(before, selector = '#continue-listening article') {
  for (const card of document.querySelectorAll(selector)) {
    const old = before.get(card);
    if (!old) continue;
    const now = card.getBoundingClientRect();
    if (old.left === now.left && old.top === now.top) continue;
    card.animate([{ transform: `translate(${old.left - now.left}px, ${old.top - now.top}px)` }, { transform: 'none' }],
      { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
}

const inboxRows = () => [...document.querySelectorAll('.episode[data-inbox]')];

async function dismissFromInbox(key) {
  const row = inboxRows().find(item => item.dataset.inbox === key);
  if (!row || row.dataset.leaving !== undefined) return;
  row.dataset.leaving = '';
  if (!reducedMotion.matches) await dissolve(row).catch(() => {});
  const rows = inboxRows();
  const index = rows.findIndex(item => item.dataset.inbox === key);
  const places = new Map(rows.map(item => [item.dataset.inbox, item.getBoundingClientRect()]));
  removeInboxEpisodes([key]);
  if (state.page !== 'inbox') return;
  const remaining = inboxRows();
  if (!reducedMotion.matches) {
    glide(new Map(remaining.map(item => [item, places.get(item.dataset.inbox)])), '.episode[data-inbox]');
  }
  const controls = document.querySelectorAll('.inbox-dismiss');
  (controls[Math.min(Math.max(index, 0), controls.length - 1)] ?? $('[data-page=inbox]')).focus();
}

async function clearInbox(control) {
  const keys = visibleInbox().map(episode => episode.key);
  control.disabled = true;
  if (!reducedMotion.matches) {
    // Rows on screen leave one after another; the rest go with them.
    const onScreen = inboxRows().filter(row => {
      const box = row.getBoundingClientRect();
      return box.top < innerHeight && box.bottom > 0;
    }).slice(0, 8);
    await Promise.all(onScreen.map((row, index) => new Promise(done => setTimeout(done, index * 90))
      .then(() => dissolve(row)).catch(() => {})));
  }
  removeInboxEpisodes(keys);
  $('[data-page=inbox]').focus();
  notice('Inbox cleared.');
}

// The first press arms the button, so one stray tap cannot empty the inbox.
// Whether podcasts without new episode alerts also add their new episodes to the inbox.
function inboxSourceButton() {
  const control = button(state.inboxAll ? 'Podcasts without alerts: On' : 'Podcasts without alerts: Off', () => {
    state.inboxAll = !state.inboxAll;
    save();
    render();
    $('#inbox-source').focus();
  });
  control.id = 'inbox-source';
  control.setAttribute('aria-pressed', String(state.inboxAll));
  control.title = state.inboxAll ? 'New episodes from every followed podcast arrive here.'
    : 'Only podcasts with new episode alerts on add their new episodes here.';
  return control;
}

function clearInboxButton() {
  let timer;
  const control = button('Delete all', () => {
    if (control.dataset.armed === undefined) {
      control.dataset.armed = '';
      control.textContent = 'Tap again to delete all';
      timer = setTimeout(() => {
        delete control.dataset.armed;
        control.textContent = 'Delete all';
      }, 4000);
      return;
    }
    clearTimeout(timer);
    clearInbox(control);
  });
  return control;
}

async function removeFromContinue(key) {
  const card = [...document.querySelectorAll('#continue-listening article')].find(item => item.dataset.key === key);
  if (!card || card.dataset.leaving !== undefined) return;
  card.dataset.leaving = '';
  if (!reducedMotion.matches) await dissolve(card).catch(() => {});
  const before = new Map([...document.querySelectorAll('#continue-listening article')]
    .filter(item => item !== card).map(item => [item, item.getBoundingClientRect()]));
  const controls = () => [...document.querySelectorAll('#continue-listening .continue-remove')];
  const index = controls().findIndex(control => control.dataset.episode === key);
  sync.record('dismiss', key, true, true);
  save();
  paintContinueListening();
  if (!reducedMotion.matches) glide(before);
  const remaining = controls();
  (remaining[Math.min(index, remaining.length - 1)] ?? $('[data-page=discover]')).focus();
  notice('Removed from Continue Listening.');
}

function releaseInfo(timing) {
  if (!timing) return null;
  const line = el('p', 'show-release');
  if (timing.kind === 'scheduled') {
    const date = new Date(timing.at);
    const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' });
    const when = el('time', '', format.format(date));
    when.dateTime = date.toISOString();
    line.append(el('strong', '', 'Upcoming'), ' · ', when);
    if (timing.title) line.append(el('small', '', timing.title));
  } else {
    let cadence = timing.cadence === 'daily' ? 'daily' : 'on weekdays';
    if (timing.weekday !== undefined) {
      const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][timing.weekday];
      cadence = timing.cadence === 'weekly' ? 'on ' + day + 's' : 'every other ' + day;
    }
    line.append('Usually releases ' + cadence + ' · ', el('small', '', 'Estimate'));
  }
  return line;
}

// Playback stores position zero when an episode reaches its end.
function isListened(key) {
  return state.progress[key] === 0 && !(playing && activeKey === key);
}

// Positions replaced by marking, so an immediate undo can put them back.
const positionBeforeMark = new Map();

function setListened(episode, listened) {
  const { key } = episode;
  const previous = positionBeforeMark.get(key);
  // A tiny position means "not listened": sync has no way to delete a position.
  const value = listened ? 0 : previous || 0.001;
  if (listened) positionBeforeMark.set(key, state.progress[key]);
  state.progress[key] = value;
  const details = resumeEpisode(episode);
  if (details) state.episodeDetails[key] = details;
  sync.record('progress', key, value, true, details);
  // Without an earlier position, unmarking must not add it to Continue Listening.
  if (!listened && !previous) sync.record('dismiss', key, true, true);
  if (state.current?.key === key) {
    observedPositions.set(key, position);
    if (!activeKey) position = value;
  }
  if (listened) removeInboxEpisodes([key]);
  save();
  render();
  player();
}

function insertList(target, episodes, context) {
  if (!episodes.length) {
    target.append(el('p', 'empty', {
      feed: 'No playable HTTPS audio episodes were found in this feed.',
      inbox: state.follows.length ? 'You’re caught up. New releases from the shows you follow will appear here.' : 'Follow a podcast to get its new episodes here.',
      favorites: 'Tap the heart on an episode to save it here.',
      queue: 'Your queue is empty. Add an episode to line up what plays next.',
      downloads: 'Your downloads will appear here.'
    }[context]));
    return;
  }
  const list = el('div', 'episodes');
  const favoriteKeys = new Set(state.favorites.map(episode => episode.key));
  for (const [index, episode] of episodes.entries()) {
    const row = el('article', 'episode');
    if (state.current?.key === episode.key) row.dataset.active = '';
    const listened = isListened(episode.key);
    if (listened) row.dataset.listened = '';
    const info = el('div', 'episode-info');
    const copy = el('div', 'episode-copy');
    if (context !== 'feed') info.append(artwork(episode, 'mini-cover', true));
    const date = new Date(episode.date);
    const progress = state.progress[episode.key] >= 1 ? state.progress[episode.key] : 0;
    const meta = [context !== 'feed' ? episode.show : '', !Number.isNaN(date.valueOf()) ? date.toLocaleDateString() : '',
      durationLabel(episode.duration), progress ? 'Resume at ' + time(progress) : ''];
    if (context === 'downloads') meta.push({ pending: 'Downloading', ready: 'Available offline', failed: 'Download failed' }[episode.downloadState] ?? 'Checking download');
    const details = el('small', '', meta.filter(Boolean).join(' · '));
    if (listened) details.prepend(el('span', 'listened-mark', '✓ Listened'), ' · ');
    copy.append(el('strong', '', episode.title), details);
    info.append(copy);
    const actions = el('div', 'actions');
    const isPlaying = playing && activeKey === episode.key;
    const play = episodeButton(isPlaying ? 'pause' : 'play', isPlaying ? 'Pause' : 'Play', episode, () => start(episode));
    episodePlayButtons.set(episode.key, { control: play, title: episode.title });
    if (isPlaying) playingCard = episodePlayButtons.get(episode.key);
    play.classList.add('episode-play');
    actions.append(play);

    const favorite = episodeButton('heart', 'Favorite', episode, () => {
      const selected = favorite.getAttribute('aria-pressed') === 'true';
      if (selected) {
        state.favorites = state.favorites.filter(item => item.key !== episode.key);
      } else {
        const { key, id, feed, audio, title, show, artwork, date, duration } = episode;
        state.favorites = [{ key, id, feed, audio, title, show, artwork, date, duration }, ...state.favorites];
      }
      save();
      if (context === 'favorites' && selected) {
        render();
        const hearts = document.querySelectorAll('.episode-favorite');
        (hearts[Math.min(index, hearts.length - 1)] ?? $('#app-back')).focus();
      } else paintFavorite(favorite, !selected);
    });
    favorite.classList.add('episode-favorite');
    paintFavorite(favorite, favoriteKeys.has(episode.key));
    actions.append(favorite);

    const mark = episodeButton('listened', listened ? 'Mark as not listened' : 'Mark as listened', episode, () => {
      setListened(episode, !listened);
      const marks = [...document.querySelectorAll('.episode-mark')];
      (marks.find(control => control.dataset.episode === episode.key)
        ?? marks[Math.min(index, marks.length - 1)] ?? $('#listened-filter'))?.focus();
    });
    mark.classList.add('episode-mark');
    mark.dataset.episode = episode.key;
    mark.setAttribute('aria-pressed', String(listened));
    // Playback would overwrite the mark at its next checkpoint.
    mark.disabled = playing && activeKey === episode.key;
    actions.append(mark);

    if (context === 'queue') {
      const up = episodeButton('up', 'Move up', episode, () => editQueue('move-up', episode, index));
      up.disabled = index === 0;
      actions.append(up, episodeButton('close', 'Remove from queue', episode, () => editQueue('remove', episode)));
    } else if (context !== 'downloads') {
      const queued = state.queue.some(item => item.key === episode.key);
      const add = episodeButton(queued ? 'queued' : 'queue-add', queued ? 'Already queued' : 'Add to queue', episode,
        () => editQueue('add', episode));
      add.disabled = queued;
      actions.append(add);
    }
    if (context === 'inbox') {
      row.dataset.inbox = episode.key;
      const dismiss = episodeButton('close', 'Dismiss', episode, () => dismissFromInbox(episode.key));
      dismiss.classList.add('inbox-dismiss');
      actions.append(dismiss);
    }
    if (native && context !== 'inbox') {
      const downloaded = state.downloads.find(item => item.key === episode.key);
      if (context === 'downloads') {
        if (episode.downloadState === 'failed') actions.append(episodeButton('retry', 'Retry download', episode, () => download(episode)));
        actions.append(episodeButton('close', 'Remove download of', episode, () => removeDownload(episode)));
      } else {
        const downloadButton = episodeButton(downloaded ? 'check' : 'downloads', downloaded ? 'Open Downloads for' : 'Download', episode,
          () => downloaded ? navigate({ page: 'downloads' }) : download(episode));
        actions.append(downloadButton);
      }
    }
    row.append(info, actions);
    const notes = context === 'feed' ? state.show.notesFor(episode.key) : '';
    if (notes) {
      const details = el('div', 'episode-notes', notes);
      details.id = 'episode-notes-' + index;
      details.hidden = !state.openEpisodeNotes.has(episode.key);
      const disclosure = episodeButton('notes', 'Show notes for', episode, () => {
        details.hidden = !details.hidden;
        disclosure.setAttribute('aria-expanded', String(!details.hidden));
        if (details.hidden) state.openEpisodeNotes.delete(episode.key);
        else state.openEpisodeNotes.add(episode.key);
      });
      disclosure.setAttribute('aria-expanded', String(!details.hidden));
      disclosure.setAttribute('aria-controls', details.id);
      actions.append(disclosure);
      row.append(details);
    }
    list.append(row);
  }
  target.append(list);
}

function episodeBrowser(show, header) {
  const panel = el('div');
  const tools = el('div', 'episode-tools');
  const search = el('input');
  search.type = 'search';
  search.maxLength = 100;
  search.placeholder = 'Search episodes';
  search.setAttribute('aria-label', 'Search episodes');
  search.value = state.episodeQuery;
  const order = button(state.oldestFirst ? 'Oldest first' : 'Newest first', () => {
    state.oldestFirst = !state.oldestFirst;
    order.textContent = state.oldestFirst ? 'Oldest first' : 'Newest first';
    state.episodeLimit = 50;
    save();
    paint();
  });
  order.title = 'Change the episode order';
  tools.append(search, order);
  const list = el('div');
  const paint = () => {
    const matches = filterEpisodes(show.episodes, state.episodeQuery, state.oldestFirst,
      episode => show.notesFor(episode.key));
    const episodes = state.hideListened ? matches.filter(episode => !isListened(episode.key)) : matches;
    list.replaceChildren();
    if (!episodes.length && matches.length) list.append(el('p', 'empty', 'You have listened to every episode here.'));
    else if (!episodes.length && state.episodeQuery) list.append(el('p', 'empty', 'No episodes match your search.'));
    else insertList(list, episodes.slice(0, state.episodeLimit), 'feed');
    if (episodes.length > state.episodeLimit) {
      const more = button('Show more episodes', () => { state.episodeLimit += 50; paint(); });
      more.classList.add('more');
      list.append(more);
    }
  };
  let typing;
  search.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => {
      state.episodeQuery = search.value.trim();
      state.episodeLimit = 50;
      paint();
    }, 200);
  });
  paint();
  panel.append(tools, header, list);
  return panel;
}

function render() {
  const page = state.page;
  $('#app-back').hidden = !history.state?.onionPod?.depth || page === 'show' || page === 'category';
  const parent = page === 'show' ? state.returnPage : page;
  const activeTab = parent === 'category' ? 'categories' : parent === 'favorites' ? 'library' : parent;
  for (const tab of document.querySelectorAll('[data-page]')) {
    const selected = tab.dataset.page === activeTab;
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  $('#queue-count').textContent = state.queue.length || '';
  paintInboxCount();
  $('#section-label').textContent = tabs[page];
  const content = $('#content');
  episodePlayButtons.clear();
  playingCard = undefined;
  for (const panel of content.querySelectorAll('[data-artwork-feed]')) coverObserver.unobserve(panel);
  content.replaceChildren();
  if (page === 'discover') {
    const hero = el('section', 'hero');
    const form = el('form', 'search');
    const input = el('input');
    input.type = 'search'; input.required = true; input.maxLength = 120;
    input.placeholder = 'Search for a podcast'; input.value = state.query;
    input.setAttribute('aria-label', 'Search for a podcast');
    form.append(input, el('button', 'primary', 'Search'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      const query = input.value.trim();
      if (query) navigate({ page: 'discover', query });
    });
    hero.append(el('h1', '', 'Find your next listen.'), el('p', '', 'Search for a podcast or explore popular shows.'), form);
    content.append(hero);
    if (!state.query) {
      const resume = el('section', 'section');
      resume.id = 'continue-listening';
      content.append(resume);
      paintContinueListening();
      const suggested = el('section', 'section');
      suggested.id = 'suggested';
      suggested.hidden = true;
      content.append(suggested);
    }
    const section = el('section', 'section');
    const heading = el('div', 'section-head');
    heading.append(el('h2', '', state.results ? 'Search results' : 'Explore podcasts'));
    if (state.results) heading.append(button('Clear search', () => navigate({ page: 'discover' })));
    section.append(heading);
    if (state.loading || state.message) {
      section.append(el('p', 'empty', state.message || 'Searching…'));
      if (state.message) section.append(button('Try again', () => loadSearch(state.query, ++generation)));
    }
    else if (state.results && !state.results.length) section.append(el('p', 'empty', 'No podcasts matched your search.'));
    else if (state.results) section.append(grid(state.results));
    else {
      const source = el('small');
      source.id = 'explore-source';
      heading.append(source);
      const region = el('div');
      region.id = 'explore-list';
      section.append(region);
    }
    content.append(section);
    paintExplore();
    paintSuggestions();
    refreshSuggestions();
  } else if (page === 'categories') {
    const list = el('div', 'category-grid');
    for (const category of categories) {
      const card = button('', () => openCategory(category), 'category-card');
      const mark = el('span', 'category-mark', category.mark);
      mark.setAttribute('aria-hidden', 'true');
      card.append(mark, el('strong', '', category.title));
      list.append(card);
    }
    content.append(el('h1', '', 'Categories'), list);
  } else if (page === 'category') {
    const category = state.category;
    content.append(backButton(state.categoryBackLabel), el('h1', '', category.title));
    if (state.loading || state.message) {
      const status = el('p', 'empty', state.message || 'Loading podcasts…');
      status.setAttribute('role', 'status');
      content.append(status);
      if (state.message) content.append(button('Try again', () => loadCategory(category, ++generation)));
    } else {
      const heading = el('div', 'section-head');
      heading.append(el('h2', '', category.queries ? 'Popular podcasts' : 'Top podcasts'),
        el('small', '', category.queries ? 'Apple Podcasts · Topic' : 'Apple Podcasts · US'));
      const cached = chartCache.get(category.id);
      const shows = unfollowedShows(cached ? (cached.ids ? cached.shows : cached.shows.slice(0, cached.visible)) : [], state.follows, Infinity);
      const hasMore = cached ? (cached.ids ? cached.loaded < cached.ids.length : cached.visible < cached.shows.length) : false;
      content.append(heading, shows.length ? grid(shows) : el('p', 'empty', 'No public HTTPS feeds are available in this category right now.'));
      if (hasMore) {
        const more = button(loadingMoreCategory ? 'Loading more…' : 'Show more podcasts', () => loadMoreCategory(category));
        more.classList.add('more');
        more.disabled = loadingMoreCategory;
        content.append(more);
      }
    }
  } else if (page === 'show') {
    content.append(backButton(state.backLabel));
    if (!state.show) {
      content.append(el('p', 'empty', state.message || 'Loading episodes…'));
      return;
    }
    const show = state.show;
    const intro = el('section', 'show-header');
    const copy = el('div');
    const following = state.follows.some(item => item.url === show.url);
    copy.append(el('h1', '', show.title), el('p', 'meta', show.author || 'Podcast'));
    const timing = releaseInfo(show.releaseTiming);
    if (timing) copy.append(timing);
    const actions = el('div', 'show-actions');
    const follow = button('', () => {
      toggleFollow(show);
      render();
    }, 'outline episode-icon');
    paintFollowButton(follow, show.title, following);
    follow.setAttribute('aria-label', follow.title);
    actions.append(follow);
    if (native && following) {
      const alerts = button('', async () => {
        await setShowAlerts(show.url, !state.showSettings[show.url]?.notify);
        paintAlerts();
      }, 'outline episode-icon show-alerts');
      const paintAlerts = () => {
        const on = Boolean(state.showSettings[show.url]?.notify);
        alerts.replaceChildren(icon('bell'));
        alerts.title = on ? 'Turn off new episode alerts' : 'Turn on new episode alerts';
        alerts.setAttribute('aria-label', alerts.title);
        alerts.setAttribute('aria-pressed', String(on));
      };
      paintAlerts();
      actions.append(alerts);
    }
    copy.append(actions);
    intro.append(artwork(show), copy);
    content.append(intro);
    if (show.description) {
      const about = el('section', 'show-description');
      const heading = el('div', 'about-head');
      const text = el('p', '', show.description);
      text.id = 'about-text';
      const toggle = button('', () => {
        state.hideAbout = !state.hideAbout;
        save();
        paintAbout();
      }, 'outline episode-icon');
      toggle.setAttribute('aria-controls', text.id);
      const paintAbout = () => {
        const label = state.hideAbout ? 'Show description' : 'Hide description';
        text.hidden = state.hideAbout;
        toggle.replaceChildren(icon(state.hideAbout ? 'plus' : 'minus'));
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute('aria-expanded', String(!state.hideAbout));
      };
      paintAbout();
      heading.append(el('h2', '', 'About the podcast'), toggle);
      about.append(heading, text);
      content.append(about);
    }
    content.append(showPlayback(show.url));
    const heard = show.episodes.filter(episode => isListened(episode.key)).length;
    const header = el('div', 'section-head episodes-head');
    const count = heard ? show.episodes.length + ' · ' + heard + ' listened' : String(show.episodes.length);
    header.append(el('h2', '', 'Episodes'), el('small', '', count));
    const filter = button(state.hideListened ? 'Show listened' : 'Hide listened', () => {
      state.hideListened = !state.hideListened;
      save();
      render();
      $('#listened-filter').focus();
    });
    filter.id = 'listened-filter';
    header.append(filter);
    content.append(episodeBrowser(show, header));
  } else if (page === 'library') {
    const heading = el('div', 'library-heading');
    const actions = el('div', 'library-actions');
    actions.append(button('Favorites', () => navigate({ page: 'favorites' })));
    heading.append(el('h1', '', 'Your library'), actions);
    content.append(heading, state.follows.length ? grid(state.follows) : el('p', 'empty', 'Follow a podcast to find it here.'));
  } else if (page === 'settings') {
    content.append(el('h1', '', 'Settings'), settingsPage());
  } else if (page === 'bookmarks') {
    content.append(el('h1', '', 'Bookmarks'), bookmarksPage());
  } else {
    const title = el('h1', '', { favorites: 'Favorites', inbox: 'New Episodes', queue: 'Up next', downloads: 'Downloads' }[page]);
    const waiting = page === 'inbox' ? inboxNewestFirst(visibleInbox()) : [];
    if (page === 'inbox' && (native || waiting.length)) {
      const heading = el('div', 'library-heading');
      const actions = el('div', 'library-actions');
      if (native) actions.append(inboxSourceButton());
      if (waiting.length) actions.append(clearInboxButton());
      heading.append(title, actions);
      content.append(heading);
    } else content.append(title);
    if (page === 'favorites') insertList(content, state.favorites, 'favorites');
    else if (page === 'inbox') insertList(content, waiting, 'inbox');
    else insertList(content, page === 'queue' ? state.queue : state.downloads, page);
  }
  updateEpisodeBadges();
}

async function request(endpoint, url) {
  if (native) return android('fetch', { url });
  const response = await fetch(endpoint);
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) sync.session();
    throw new Error(data.error || 'The source is unavailable.');
  }
  return data;
}

function requestSource(url) {
  return request('/api/feed?url=' + encodeURIComponent(url), url);
}

function readExploreCache() {
  try {
    const cached = JSON.parse(localStorage.getItem(exploreKey));
    if (Array.isArray(cached?.shows) && cached.shows.length && Number.isFinite(cached.refreshedAt)) {
      return cached;
    }
  } catch { /* The built-in list is available on first launch and if storage fails. */ }
  return { shows: [], refreshedAt: 0 };
}

function paintExplore() {
  const region = $('#explore-list');
  if (!region || region.contains(document.activeElement)) return;
  for (const panel of region.querySelectorAll('[data-artwork-feed]')) coverObserver.unobserve(panel);
  const hasChart = explore.shows.length > 0;
  $('#explore-source').textContent = hasChart ? 'Popular in the U.S. · Apple Podcasts' : 'Featured picks';
  region.replaceChildren(grid(unfollowedShows(hasChart ? explore.shows : catalog, state.follows, 16)));
  updateEpisodeBadges();
}

async function lookupShows(ids) {
  if (!ids.length) return [];
  const query = new URLSearchParams({ id: ids.join(','), entity: 'podcast', country: 'US' });
  const details = await requestSource('https://itunes.apple.com/lookup?' + query);
  return rankedShows(ids, JSON.parse(details.body).results ?? []);
}

async function chartShows(categoryId) {
  const genre = categoryId ? '/genre=' + categoryId : '';
  const chart = await requestSource('https://itunes.apple.com/us/rss/toppodcasts/limit=25' + genre + '/json');
  return lookupShows(chartIds(JSON.parse(chart.body)));
}

async function chartCategoryPage(categoryId) {
  const chart = await requestSource('https://itunes.apple.com/us/rss/toppodcasts/limit=200/genre=' + categoryId + '/json');
  const ids = chartIds(JSON.parse(chart.body), 200);
  const batch = ids.slice(0, categoryPageSize);
  const shows = await lookupShows(batch);
  return { ids, shows, loaded: batch.length };
}

function readSuggestionCache() {
  try {
    const cached = JSON.parse(localStorage.getItem(suggestKey));
    if (Array.isArray(cached?.shows) && typeof cached.signature === 'string') return cached;
  } catch { /* Suggestions are fetched again when storage is unavailable. */ }
  return { signature: '', shows: [], refreshedAt: 0 };
}

function paintSuggestions() {
  const panel = $('#suggested');
  if (!panel || panel.contains(document.activeElement)) return;
  const shows = state.follows.length ? unfollowedShows(suggestions.shows, state.follows) : [];
  for (const cover of panel.querySelectorAll('[data-artwork-feed]')) coverObserver.unobserve(cover);
  panel.hidden = !shows.length && !(suggestJob && state.follows.length);
  if (panel.hidden) return panel.replaceChildren();
  const heading = el('div', 'section-head');
  heading.append(el('h2', '', 'Suggested for you'), el('small', '', 'Matched to what your shows talk about'));
  if (!shows.length) return panel.replaceChildren(heading, el('p', 'empty', 'Finding shows like yours…'));
  const shelf = grid(shows);
  shelf.classList.add('shelf');
  panel.replaceChildren(heading, shelf);
  updateEpisodeBadges();
}

// Runs a few requests at a time. Android keeps one of its two fetch threads free for the listener.
async function gather(items, task) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: native ? 1 : 3 }, async () => {
    while (next < items.length) {
      const index = next++;
      try { results[index] = await task(items[index]); } catch { /* Skip sources that fail. */ }
    }
  }));
  return results.filter(Boolean);
}

async function readProfile(show) {
  const data = await requestSource(show.url);
  const feed = parseFeed(data.body, data.url, show.url);
  return {
    show: {
      ...show, title: show.title || feed.title, author: show.author || feed.author,
      artwork: show.artwork || feed.artwork
    },
    terms: showTerms(feed),
    language: feed.language
  };
}

// The followed shows listened to most recently describe current taste best.
function profileFollows() {
  const listened = new Map();
  for (const [key, at] of Object.entries(sync.data.progressAt)) {
    const feed = episodeFeed(key);
    if (feed && at > (listened.get(feed) ?? 0)) listened.set(feed, at);
  }
  return [...state.follows].reverse().sort((a, b) => (listened.get(b.url) ?? 0) - (listened.get(a.url) ?? 0)).slice(0, 10);
}

async function findSimilarShows() {
  const follows = await gather(profileFollows(), readProfile);
  if (!follows.length) throw new Error('The followed feeds could not be read.');
  const lists = await gather(searchKeywords(follows.map(follow => follow.terms)), term => searchDirectory(term, 20));
  const found = new Map();
  for (const list of lists) {
    for (const [rank, show] of unfollowedShows(list, state.follows, 20).entries()) {
      const entry = found.get(show.url) ?? { show, score: 0 };
      entry.score += 1 + (20 - rank) / 40;
      found.set(show.url, entry);
    }
  }
  const shortlist = [...found.values()].sort((a, b) => b.score - a.score).slice(0, 36).map(entry => entry.show);
  const candidates = await gather(shortlist, readProfile);
  return rankSimilar(follows, candidates).map(({ show, because }) => {
    const { url, title, author, artwork, category, categoryId } = show;
    return { url, title, author, artwork, category, categoryId, reason: 'Like ' + because };
  });
}

async function refreshSuggestions() {
  const signature = state.follows.map(show => show.url).sort().join('\n');
  const { relayRequiresLogin } = sync.status();
  if (!signature || state.page !== 'discover' || state.query || document.hidden || !navigator.onLine ||
      suggestJob || Date.now() < suggestRetryAfter ||
      (signature === suggestions.signature && Date.now() - suggestions.refreshedAt < suggestMaxAge) ||
      (!native && relayRequiresLogin !== false && !sync.data.signedIn)) return;
  suggestJob = true;
  paintSuggestions();
  try {
    suggestions = { shows: await findSimilarShows(), signature, refreshedAt: Date.now() };
    try { localStorage.setItem(suggestKey, JSON.stringify(suggestions)); } catch { /* Kept in memory. */ }
  } catch (error) {
    suggestRetryAfter = Date.now() + 5 * 60_000;
  } finally {
    suggestJob = false;
    paintSuggestions();
  }
}

async function refreshExplore() {
  const { relayRequiresLogin } = sync.status();
  if (state.page !== 'discover' || state.query || document.hidden || !navigator.onLine || exploreJob ||
      Date.now() - explore.refreshedAt < exploreMaxAge || Date.now() < exploreRetryAfter ||
      (!native && relayRequiresLogin !== false && !sync.data.signedIn)) return;
  exploreJob = true;
  try {
    const shows = await chartShows();
    if (!shows.length) throw new Error('The chart did not include public feeds.');
    explore = { shows, refreshedAt: Date.now() };
    try { localStorage.setItem(exploreKey, JSON.stringify(explore)); } catch { /* Fresh results remain available in memory. */ }
    paintExplore();
  } catch (error) {
    exploreRetryAfter = error.status === 401 ? 0 : Date.now() + 60_000;
  } finally {
    exploreJob = false;
  }
}

function observeFollowedEpisodes(url, episodes, opened = false) {
  const previous = state.episodeActivity[url];
  const { activity, added } = episodeInboxUpdate(previous, episodes, opened);
  state.episodeActivity[url] = activity;
  const discoveredAt = Date.now();
  // Episodes stay known either way, so switching alerts on later does not flood the inbox.
  if (!inboxFeed(url)) return activity !== previous;
  for (const episode of added) {
    if (state.progress[episode.key] > 0 || (playing && activeKey === episode.key)) continue;
    if (state.inbox.some(item => item.key === episode.key)) continue;
    state.inbox.push({ ...episode, discoveredAt });
    sync.shareInbox({ ...episode, discoveredAt });
  }
  return activity !== previous;
}

function removeInboxEpisodes(keys) {
  const remaining = state.inbox.filter(episode => !keys.includes(episode.key));
  if (remaining.length === state.inbox.length) return;
  for (const episode of state.inbox) {
    if (keys.includes(episode.key)) sync.record('inbox', episode.key, null, true);
  }
  state.inbox = remaining;
  save();
  if (state.page === 'inbox') render();
}

async function refreshInboxPlayback() {
  if (!native || !state.inbox.length) return;
  try {
    const played = await android('played-episodes', { keys: state.inbox.map(episode => episode.key) });
    removeInboxEpisodes(played);
  } catch { /* The next playback check can retry. */ }
}

function markShowOpened(show) {
  feedCheckAfter.set(show.url, Date.now() + feedCheckInterval);
  return observeFollowedEpisodes(show.url, show.episodes, true);
}

// Episodes saved before lengths were read, or received through sync, pick theirs up from the feed.
function fillDurations(episodes) {
  const durations = new Map(episodes.filter(episode => episode.duration).map(episode => [episode.key, episode.duration]));
  let changed = false;
  for (const episode of [...state.inbox, ...state.favorites, ...(state.current ? [state.current] : [])]) {
    if (episode.duration || !durations.has(episode.key)) continue;
    episode.duration = durations.get(episode.key);
    changed = true;
  }
  return changed;
}

async function refreshFollowedFeeds() {
  if (checkingFollows || document.hidden || !navigator.onLine) return;
  const due = state.follows.filter(show => (feedCheckAfter.get(show.url) ?? 0) <= Date.now());
  if (!due.length) return;
  checkingFollows = true;
  let inboxChanged = false;
  async function refresh() {
    while (due.length && !document.hidden) {
      const follow = due.shift();
      const { url } = follow;
      if (!state.follows.includes(follow) || feedCheckAfter.get(url) > Date.now()) continue;
      const previous = state.episodeActivity[url];
      feedCheckAfter.set(url, Date.now() + feedCheckInterval);
      try {
        const data = await requestSource(url);
        if (!state.follows.includes(follow) || state.episodeActivity[url] !== previous) continue;
        const length = state.inbox.length;
        const episodes = readFeedEpisodes(data.body, data.url, url);
        if (fillDurations(episodes)) {
          inboxChanged = true;
          save();
          player();
        }
        if (observeFollowedEpisodes(url, episodes)) {
          inboxChanged ||= state.inbox.length !== length;
          save();
          updateEpisodeBadges();
        }
      } catch { /* Keep the last count if the feed cannot be checked. */ }
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(3, due.length) }, refresh)); }
  finally {
    checkingFollows = false;
    if (state.page === 'inbox' && inboxChanged) {
      render();
      refreshInboxPlayback();
    }
    refreshFollowedFeeds();
  }
}

async function searchDirectory(query, limit = 18) {
  const params = new URLSearchParams({ term: query, media: 'podcast', limit: String(limit) });
  const endpoint = '/api/search?q=' + encodeURIComponent(query) + (limit !== 18 ? '&limit=' + limit : '');
  const { body } = await request(endpoint, 'https://itunes.apple.com/search?' + params);
  return directoryShows(JSON.parse(body).results ?? []);
}

async function topicShows(queries) {
  const lists = await Promise.all(queries.map(query => searchDirectory(query, 100)));
  return { shows: mergeShows(lists, 200), visible: categoryPageSize };
}

async function loadCategory(category, version) {
  state.category = category;
  state.message = '';
  loadingMoreCategory = false;
  state.loading = !chartCache.has(category.id);
  render();
  if (!state.loading) return;
  try {
    chartCache.set(category.id, category.queries ? await topicShows(category.queries) : await chartCategoryPage(category.id));
  } catch {
    if (version === generation) state.message = 'This category could not load. Try again in a moment.';
  } finally {
    if (version === generation) { state.loading = false; render(); }
  }
}

async function loadMoreCategory(category) {
  const cached = chartCache.get(category.id);
  if (!cached || loadingMoreCategory) return;
  if (!cached.ids) {
    cached.visible = Math.min(cached.shows.length, cached.visible + categoryPageSize);
    render();
    return;
  }
  if (cached.loaded >= cached.ids.length) return;
  const version = generation;
  loadingMoreCategory = true;
  render();
  try {
    const batch = cached.ids.slice(cached.loaded, cached.loaded + categoryPageSize);
    const next = await lookupShows(batch);
    const seen = new Set(cached.shows.map(show => show.url));
    for (const show of next) {
      if (!seen.has(show.url)) { seen.add(show.url); cached.shows.push(show); }
    }
    cached.loaded += batch.length;
  } catch {
    if (version === generation) notice('Could not load more podcasts. Try again in a moment.');
  } finally {
    loadingMoreCategory = false;
    if (version === generation && state.page === 'category' && state.category?.id === category.id) render();
  }
}

async function loadSearch(query, version) {
  state.query = query;
  state.loading = !searchCache.has(query);
  state.results = searchCache.get(query) ?? [];
  render();
  if (!state.loading) return;
  try {
    const shows = await searchDirectory(query);
    if (version !== generation) return;
    state.results = shows;
    searchCache.set(query, state.results);
  } catch (error) {
    if (version === generation) state.message = 'Search could not load. ' + error.message;
  } finally {
    if (version === generation) { state.loading = false; render(); }
  }
}

function openFeed(value, hint = {}) {
  const url = httpsUrl(value);
  if (!url) { notice('Enter a valid HTTPS feed URL.'); return; }
  const from = state.page === 'show' ? state.returnPage : state.page;
  const back = state.page === 'show' ? 'previous podcast'
    : state.page === 'category' ? state.category.title : tabs[from].toLowerCase();
  navigate({ page: 'show', url, hint, from, backLabel: 'Back to ' + back });
}

async function loadFeed(url, hint, version) {
  state.show = null;
  state.episodeLimit = 50;
  state.episodeQuery = '';
  state.openEpisodeNotes.clear();
  render();
  try {
    const data = await requestSource(url);
    const show = parseFeed(data.body, data.url, url);
    if (show.artwork) coverUrls.set(url, show.artwork);
    if (version === generation) {
      state.show = { ...hint, ...show, artwork: show.artwork || hint.artwork, author: show.author || hint.author };
      if (state.follows.some(item => item.url === url) && markShowOpened(show)) save();
    }
  } catch (error) {
    if (version === generation) state.message = 'Could not open this feed. ' + error.message;
  } finally { if (version === generation) render(); }
}

async function download(episode) {
  try {
    const downloadState = await android('download', episode);
    state.downloads = [...state.downloads.filter(item => item.key !== episode.key), { ...episode, downloadState }];
    save(); render();
    notice(downloadState === 'ready' ? 'Episode is available offline.' : 'Download started.');
  } catch (error) { notice(error.message); }
}
async function removeDownload(episode) {
  try {
    await android('remove', episode);
    state.downloads = state.downloads.filter(item => item.key !== episode.key);
    save(); render();
  } catch (error) { notice(error.message); }
}

function checkpoint(force = false) {
  if (!state.current || activeKey !== state.current.key || (!force && Date.now() - lastCheckpoint < 3500)) return;
  const key = state.current.key;
  const observed = observedPositions.get(key);
  if (observed !== undefined && Math.abs(observed - position) < (force ? 0.1 : 0.75)) return;
  observedPositions.set(key, position);
  if (native && !playing && (sync.data.progressAt[key] ?? 0) > (state.nativeProgressAt[key] ?? 0)) return;
  const wasListened = state.progress[key] === 0;
  const value = savedPosition(position, duration);
  state.progress[key] = value;
  const episode = resumeEpisode(state.current);
  if (episode) state.episodeDetails[key] = episode;
  if (!native) sync.record('progress', key, value, force, episode);
  lastCheckpoint = Date.now();
  save();
  paintContinueListening();
  if (wasListened !== (value === 0) && ['show', 'favorites', 'queue', 'downloads'].includes(state.page)) render();
}

function player() {
  const current = state.current;
  $('#now-title').textContent = current?.title ?? 'Nothing playing';
  $('#now-show').textContent = current?.show ?? 'Choose an episode to start';
  const cover = $('#now-cover');
  if (cover.dataset.key !== current?.key && current) {
    coverObserver.unobserve(cover);
    const next = artwork(current, 'mini-cover', true); next.id = 'now-cover'; next.dataset.key = current.key; cover.replaceWith(next);
  }
  $('#toggle').replaceChildren(icon(playing ? 'pause' : 'play'));
  $('#toggle').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('#toggle').disabled = !current;
  $('#rewind').disabled = $('#forward').disabled = $('#seek').disabled = !duration;
  $('#bookmark').disabled = !current || !duration;
  // A restored episode has no loaded audio yet, so its last known length stands in until it plays.
  if (duration && current && current.duration !== Math.round(duration)) current.duration = Math.round(duration);
  const length = duration || current?.duration || 0;
  $('#elapsed').textContent = time(position);
  $('#duration').textContent = time(length);
  $('#seek').max = Math.floor(length) || 0;
  if (!$('#seek').matches(':active')) $('#seek').value = Math.floor(position);
  paintRange($('#seek'));
  $('#seek').setAttribute('aria-valuetext', time(position));
  const episodeCard = playing ? episodePlayButtons.get(activeKey) : undefined;
  if (episodeCard !== playingCard) {
    if (playingCard) paintEpisodeButton(playingCard.control, 'play', 'Play', playingCard.title);
    if (episodeCard) paintEpisodeButton(episodeCard.control, 'pause', 'Pause', episodeCard.title);
    playingCard = episodeCard;
  }
  if (document.activeElement !== $('#rate')) $('#rate').value = rateFor(current?.feed);
  for (const mark of document.querySelectorAll('.episode-mark')) {
    mark.disabled = playing && mark.dataset.episode === activeKey;
  }
  for (const quickResume of document.querySelectorAll('#continue-listening .continue-action')) {
    quickResume.textContent = playing && quickResume.dataset.episode === activeKey ? 'Pause' : 'Resume';
  }
  paintContinueRemove();
}

async function start(episode, fromQueue = false, startAt) {
  if (busy) return false;
  busy = true;
  try {
    if (!fromQueue && episode.key === activeKey) {
      const resume = state.progress[episode.key];
      const syncResume = !playing && resume > 0 && Math.abs(resume - position) > 1 ? resume : undefined;
      if (native) await android('toggle', { resume: syncResume, resumeAt: sync.data.progressAt[episode.key] });
      else if (audio.paused) {
        if (syncResume !== undefined) {
          observedPositions.set(episode.key, syncResume);
          audio.currentTime = syncResume;
        }
        await audio.play();
      }
      else audio.pause();
    } else {
      checkpoint(true);
      if (native) {
        await initializeNativeQueue();
        applyNativeQueue(await android('load', {
          ...episodeWithResume(episode), rate: rateFor(episode.feed), ...(startAt === undefined ? {} : { startAt })
        }));
        state.current = episode;
        activeKey = episode.key;
      } else {
        state.current = episode;
        activeKey = episode.key;
        audio.src = episode.audio;
        audio.playbackRate = rateFor(episode.feed);
        let resume = startAt ?? state.progress[episode.key] ?? 0;
        // Starting from the beginning skips the intro chosen for this podcast.
        if (resume < 1 && startAt === undefined) resume = Math.max(resume, introFor(episode.feed));
        observedPositions.set(episode.key, resume);
        if (resume > 0) audio.currentTime = resume;
        if ('mediaSession' in navigator && 'MediaMetadata' in window) {
          const cover = episode.artwork || coverUrls.get(episode.feed);
          navigator.mediaSession.metadata = new MediaMetadata({
            title: episode.title, artist: episode.show, artwork: httpsUrl(cover) ? [{ src: cover }] : []
          });
        }
      }
      endedKey = '';
      duration = 0;
      position = startAt ?? state.progress[episode.key] ?? 0;
      if (startAt !== undefined) state.progress[episode.key] = Math.max(1, startAt);
      $('#rate').value = rateFor(episode.feed);
      save(); render(); player();
      if (audio) await audio.play();
      if (!native && !fromQueue && state.queue.some(item => item.key === episode.key)) {
        state.queue = state.queue.filter(item => item.key !== episode.key);
        save(); render();
      }
    }
    return true;
  } catch (error) {
    notice('Playback could not start. ' + error.message);
    return false;
  } finally { busy = false; }
}

async function advance() {
  const current = state.current;
  if (!current || endedKey === current.key || busy) return;
  endedKey = current.key;
  position = 0; playing = false; checkpoint(true); player();
  if (sleepAtEnd) {
    sleepAtEnd = false;
    paintSleep(0);
    return;
  }
  const next = state.queue[0];
  if (next && await start(next, true)) {
    state.queue = state.queue.filter(item => item.key !== next.key);
    save(); render();
  }
}

async function seek(value) {
  if (!activeKey || !duration) return;
  const target = Math.max(0, Math.min(duration, value));
  try {
    if (native) await android('seek', { position: target });
    else audio.currentTime = target;
    position = target;
    checkpoint(true); player();
    if (native) sync.schedule(500);
  } catch (error) { notice(error.message); }
}

if (audio) {
  for (const event of ['timeupdate', 'durationchange', 'play', 'pause', 'seeked']) {
    audio.addEventListener(event, () => {
      position = audio.currentTime;
      duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      playing = !audio.paused && !audio.ended;
      if (playing) endedKey = '';
      if (!audio.ended && audio.readyState > 0) checkpoint(event === 'pause' || event === 'seeked');
      player();
    });
  }
  audio.addEventListener('ended', advance);
  audio.addEventListener('playing', () => removeInboxEpisodes([activeKey]));
  audio.addEventListener('error', () => notice('This episode could not be played. Check your connection and try another episode.'));
  if ('mediaSession' in navigator) {
    for (const [action, callback] of Object.entries({
      play: () => { if (state.current && audio.paused) start(state.current); }, pause: () => audio.pause(),
      seekbackward: () => seek(position - state.settings.skipBack),
      seekforward: () => seek(position + state.settings.skipForward),
      seekto: details => seek(details.seekTime)
    })) {
      try { navigator.mediaSession.setActionHandler(action, callback); } catch { /* Browser support varies. */ }
    }
  }
} else {
  let polling = false;
  setInterval(async () => {
    if (polling || busy) return;
    polling = true;
    try {
      const request = sleepRequest;
      const status = await android('status', { queueRevision: nativeQueueRevision, previousKey: state.current?.key });
      if (busy) return;
      if (request === sleepRequest) paintSleep(status.sleep ?? 0);
      const queueChanged = applyNativeQueue(status.queue);
      const switched = status.episode && status.key !== state.current?.key;
      if (switched) {
        if (state.current && status.previousPosition !== undefined) {
          state.progress[state.current.key] = status.previousPosition;
        }
        state.current = status.episode;
        activeKey = status.key;
        save();
      }
      if (status.key && status.key === state.current?.key) {
        const wasPlaying = playing;
        activeKey = status.key;
        position = status.ended ? 0 : status.position; duration = status.duration; playing = status.playing;
        if (status.at > (state.nativeProgressAt[status.key] ?? 0)) state.nativeProgressAt[status.key] = status.at;
        if (status.error && status.error !== state.playbackError) notice(status.error);
        state.playbackError = status.error;
        checkpoint(status.ended);
        if (status.started) removeInboxEpisodes([status.key]);
        if (wasPlaying && !playing) sync.schedule(500);
        player();
      }
      if (queueChanged || switched) render();
    } catch { /* Controller may still be connecting. */ }
    finally { polling = false; }
  }, 750);
  let checkingDownloads = false;
  setInterval(async () => {
    if (checkingDownloads) return;
    checkingDownloads = true;
    let changed = false;
    for (const item of state.downloads.filter(entry => entry.downloadState === 'pending' || !entry.checked)) {
      try {
        const status = await android('offline', item);
        item.checked = true;
        if (status !== item.downloadState) { item.downloadState = status; changed = true; }
      } catch { /* Retry on the next pass. */ }
    }
    if (changed) { save(); if (state.page === 'downloads') render(); }
    checkingDownloads = false;
  }, 2500);
  for (const item of state.downloads) item.checked = false;
}

for (const tab of document.querySelectorAll('[data-page]')) {
  tab.addEventListener('click', () => navigate({ page: tab.dataset.page }));
}
$('#app-back').onclick = goBack;
function openSync() { paintSync(); $('#sync-dialog').showModal(); sync.session(); }
$('#open-sync').onclick = openSync;
$('#open-settings').onclick = () => navigate({ page: 'settings' });
$('#close-sync').onclick = () => { $('#sync-dialog').close(); if (state.page === 'settings') render(); };
$('#sync-form').onsubmit = async event => {
  event.preventDefault();
  const input = $('#sync-password');
  const submit = $('#sign-in');
  submit.disabled = true;
  try {
    await sync.login(input.value);
    input.value = '';
  } catch (error) { $('#sync-status').textContent = error.message; }
  finally { submit.disabled = false; }
};
$('#sync-now').onclick = () => sync.run();
$('#sign-out').onclick = async () => {
  $('#sign-out').disabled = true;
  try { await sync.logout(); }
  catch (error) { $('#sync-status').textContent = error.message; }
  finally { $('#sign-out').disabled = false; }
};
$('#add-feed').onclick = () => $('#feed-dialog').showModal();
$('#cancel-feed').onclick = () => $('#feed-dialog').close();
$('#feed-form').onsubmit = event => {
  event.preventDefault();
  const input = $('#feed-url');
  if (!httpsUrl(input.value)) { notice('Enter a valid HTTPS feed URL.'); return; }
  $('#feed-dialog').close(); openFeed(input.value); input.value = '';
};
$('#bookmark').onclick = bookmarkCurrent;
$('#toggle').onclick = () => { if (state.current) start(state.current); };
$('#rewind').onclick = () => seek(position - state.settings.skipBack);
$('#forward').onclick = () => seek(position + state.settings.skipForward);
paintSkips();
$('#seek').onchange = event => seek(Number(event.target.value));
$('#seek').oninput = event => paintRange(event.target);
function applyVolume(persist = false) {
  const level = Math.max(0, Math.min(1, Math.round(state.volume * 100) / 100));
  state.volume = level;
  const silent = state.muted || level === 0;
  if (audio) {
    audio.volume = level;
    audio.muted = state.muted;
  }
  const slider = $('#volume');
  const muteButton = $('#mute');
  if (slider) {
    slider.value = String(silent ? 0 : level);
    paintRange(slider);
    slider.setAttribute('aria-valuetext', silent ? 'Muted' : Math.round(level * 100) + '%');
  }
  if (muteButton) {
    muteButton.replaceChildren(icon(silent ? 'muted' : level < 0.5 ? 'volume-low' : 'volume'));
    muteButton.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
    muteButton.setAttribute('aria-pressed', String(silent));
    muteButton.title = silent ? 'Unmute' : 'Mute';
  }
  if (persist) save();
}
if (!native) {
  applyVolume();
  $('#volume').addEventListener('input', event => {
    const next = Number(event.target.value);
    state.volume = next;
    state.muted = next === 0;
    applyVolume(true);
  });
  $('#mute').addEventListener('click', () => {
    if (state.muted || state.volume === 0) {
      state.muted = false;
      if (state.volume === 0) state.volume = 0.5;
    } else {
      state.muted = true;
    }
    applyVolume(true);
  });
  $('#volume-control').addEventListener('wheel', event => {
    if (!event.deltaY) return;
    event.preventDefault();
    const step = event.deltaY < 0 ? 0.05 : -0.05;
    const base = state.muted ? 0 : state.volume;
    const next = Math.max(0, Math.min(1, Math.round((base + step) * 100) / 100));
    state.volume = next;
    state.muted = next === 0;
    applyVolume(true);
  }, { passive: false });
}
$('#rate').value = rateFor(state.current?.feed);
// The player's speed belongs to the podcast that is loaded.
$('#rate').onchange = event => {
  const rate = Number(event.target.value);
  if (state.current?.feed) changeShowSetting(state.current.feed, 'rate', rate);
  else { state.rate = rate; save(); shareShowSettings(); }
  applyRate(rate);
};
$('#sleep').onchange = event => setSleep(Number(event.target.value));
if (!native) setInterval(checkWebSleep, 1000);
window.addEventListener('pagehide', () => {
  if (playing) checkpoint(true);
});
// Android: tapping the mini player opens it full screen. It is a history entry, so Back closes it.
const playerPanel = $('.player');
const nowPanel = $('.now');
function setPlayerExpanded(expanded) {
  playerPanel.classList.toggle('expanded', expanded);
  $('#player-close').hidden = !expanded;
  nowPanel.setAttribute('aria-label', expanded ? 'Go to podcast' : 'Open player');
  $('main').inert = $('.sidebar').inert = expanded;
}
function openPlayer() {
  if (!state.current || playerPanel.classList.contains('expanded')) return;
  history.pushState({ ...history.state, player: true }, '');
  setPlayerExpanded(true);
  $('#player-close').focus();
}
// Close the player first so Back from the podcast returns to the page, not the player.
function openCurrentPodcast() {
  const { key, feed = episodeFeed(key), show, artwork } = state.current;
  window.addEventListener('popstate', () => openFeed(feed, { title: show, artwork }), { once: true });
  history.back();
}
function tapNow(onArtwork) {
  if (!playerPanel.classList.contains('expanded')) openPlayer();
  else if (onArtwork) openCurrentPodcast();
}
if (native) {
  nowPanel.setAttribute('role', 'button');
  nowPanel.setAttribute('aria-label', 'Open player');
  nowPanel.tabIndex = 0;
  nowPanel.addEventListener('click', event => tapNow(Boolean(event.target.closest('.mini-cover'))));
  nowPanel.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); tapNow(true); }
  });
  $('#player-close').addEventListener('click', () => history.back());
}
window.addEventListener('popstate', event => {
  const wasExpanded = playerPanel.classList.contains('expanded');
  setPlayerExpanded(Boolean(event.state?.player));
  // Opening or closing the player leaves the page underneath as it was.
  if (wasExpanded || event.state?.player) return;
  showRoute(event.state?.onionPod ?? initialRoute);
});
if (!history.state?.onionPod) history.replaceState({ onionPod: initialRoute }, '');
else if (history.state.player) history.replaceState({ onionPod: history.state.onionPod }, '');
showRoute(history.state.onionPod);
player();
if (native) {
  initializeNativeQueue().catch(() => {});
  shareShowSettings();
  shareSettings();
  shareFollows();
  android('notifications').then(enabled => {
    notifications = enabled;
    if (state.page === 'settings') render();
  }).catch(() => {});
}
refreshFollowedFeeds();
setInterval(refreshFollowedFeeds, feedCheckInterval);
setInterval(refreshExplore, exploreMaxAge);
document.addEventListener('visibilitychange', refreshFollowedFeeds);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.page === 'inbox') refreshInboxPlayback();
});
window.addEventListener('online', refreshFollowedFeeds);
sync.session();
setInterval(() => sync.schedule(), 15_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && playing) checkpoint(true);
  else if (!document.hidden) sync.schedule();
});
window.addEventListener('online', () => sync.session());
document.addEventListener('visibilitychange', refreshExplore);
window.addEventListener('online', refreshExplore);
