const STORAGE_KEY = 'system_status_hub_services_v1';
const ACTIVITY_KEY = 'system_status_hub_activity_v1';
const THEME_KEY = 'system_status_hub_theme';

const REFRESH_SECONDS = 30;
const SLOW_LATENCY_MS = 1500;
const HISTORY_DAYS = 30;
const MAX_PINGS = 20;
const MAX_ACTIVITY = 40;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

let services = [];
let activityFeed = [];
let currentFilter = 'all';
let currentView = 'grid';
let searchQuery = '';
let autoRefreshEnabled = true;
let countdown = REFRESH_SECONDS;
let timerHandle = null;
let activeDrawerId = null;
let pingAllRunning = false;
let pingAllPromise = null;
let inFlight = new Set(); // ids of services currently being checked
let drawerCloseTimer = null;
let storageUnavailableToasted = false;

// Emergency defaults used only when services.json cannot be loaded
// (for example when index.html is opened via file:// or the JSON is invalid).
const FALLBACK_SERVICES = [
  {
    id: 'svc-local-1',
    name: 'Example Website (Fallback)',
    type: 'web',
    url: 'https://example.com/',
    expectedStatus: 200,
    interval: 30,
    timeout: 5000,
    tags: ['fallback', 'web'],
    notes: 'Built-in fallback entry shown when services.json cannot be loaded. Edit services.json and reload to use your own services.',
    paused: false,
    slowThreshold: SLOW_LATENCY_MS
  },
  {
    id: 'svc-local-2',
    name: 'Background Worker (Fallback)',
    type: 'worker',
    url: 'https://worker.example.com/health',
    expectedStatus: 200,
    interval: 60,
    timeout: 8000,
    tags: ['fallback', 'worker'],
    notes: 'Built-in fallback entry shown when services.json cannot be loaded. Edit services.json and reload to use your own services.',
    paused: false,
    slowThreshold: SLOW_LATENCY_MS
  }
];

function clampNumber(value, min, max, def) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.round(n), min), max);
}

function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function generateId() {
  return `svc-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function normalizeTags(raw) {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set();
  const tags = [];
  values.forEach((value) => {
    const tag = String(value == null ? '' : value).trim().replace(/^#+/, '').slice(0, 24);
    if (!tag) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tags.push(tag);
  });
  return tags.slice(0, 8);
}

function normalizeService(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name == null ? '' : raw.name).trim().slice(0, 80);
  let url = '';
  try {
    const u = new URL(String(raw.url == null ? '' : raw.url).trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    url = u.href.slice(0, 2048);
  } catch {
    return null;
  }
  if (!name || !url) return null;
  return {
    id: isValidId(raw.id) ? raw.id : generateId(),
    name,
    type: typeof raw.type === 'string' && ID_RE.test(raw.type) ? raw.type : 'web',
    url,
    expectedStatus: clampNumber(raw.expectedStatus, 100, 599, 200),
    interval: clampNumber(raw.interval, 10, 3600, 30),
    timeout: clampNumber(raw.timeout, 500, 30000, 5000),
    slowThreshold: clampNumber(raw.slowThreshold, 100, 30000, SLOW_LATENCY_MS),
    tags: normalizeTags(raw.tags),
    notes: typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 500) : '',
    paused: Boolean(raw.paused)
  };
}

function normalizeServiceList(raw) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.services) ? raw.services : []);
  const usedIds = new Set();
  const result = [];
  list.forEach((item) => {
    const norm = normalizeService(item);
    if (!norm) return;
    let guard = 0;
    while (usedIds.has(norm.id) && guard < 1000) {
      norm.id = generateId();
      guard += 1;
    }
    usedIds.add(norm.id);
    result.push(norm);
  });
  return result;
}

// Illustrative 30-day baseline: the static app has no server-side history,
// so each new service starts with plausible past days. Live checks then
// update today's bar, the ping log, the SVG chart and the uptime average.
function generateHistory(baseStatus, avgLatency) {
  const bars = [];
  const now = new Date();
  for (let i = HISTORY_DAYS - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    let status = 'operational';
    let uptime = 100;
    const r = Math.random();

    if (baseStatus === 'paused' && i === 0) {
      status = 'paused';
    } else if (r < 0.015) {
      status = 'down';
      uptime = +(70 + Math.random() * 12).toFixed(2);
    } else if (r < 0.06) {
      status = 'degraded';
      uptime = +(95 + Math.random() * 4).toFixed(2);
    }
    bars.push({ date: dateStr, uptime, status, latency: Math.max(18, Math.round(avgLatency + (Math.random() - 0.5) * 80)) });
  }
  return bars;
}

function generatePings(avgLatency, status) {
  const pings = [];
  const now = Date.now();
  for (let i = 19; i >= 0; i--) {
    const t = new Date(now - i * 30000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    let lat = Math.max(15, Math.round(avgLatency + (Math.random() - 0.5) * (avgLatency * 0.45)));
    let code = 200;
    let msg = 'OK';
    if (status === 'down' && i < 2) { lat = 0; code = 502; msg = 'Bad Gateway'; }
    else if (status === 'degraded' && i < 4) { lat = Math.round(avgLatency * 1.4); code = 200; msg = 'High Latency'; }
    pings.push({ time: t, latency: lat, code, msg });
  }
  return pings;
}

function createFreshService(norm) {
  const latency = norm.paused ? 0 : 50 + Math.floor(Math.random() * 101);
  const history = generateHistory(norm.paused ? 'paused' : 'operational', norm.paused ? 120 : latency);
  return {
    ...norm,
    status: norm.paused ? 'paused' : 'operational',
    statusCode: norm.paused ? 0 : norm.expectedStatus,
    latency,
    failureType: null,
    message: norm.paused ? 'Paused for maintenance' : 'Pending first check',
    lastChecked: new Date().toISOString(),
    uptime: +uptimeMean(history).toFixed(2),
    history,
    pings: generatePings(norm.paused ? 120 : latency, 'operational')
  };
}

function restoreHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = ['operational', 'degraded', 'down', 'paused'];
  return raw
    .filter(b => b && typeof b === 'object' && valid.includes(b.status))
    .slice(-HISTORY_DAYS)
    .map(b => ({
      date: String(b.date == null ? '' : b.date).slice(0, 20),
      uptime: Math.min(100, Math.max(0, Number(b.uptime) || 0)),
      status: b.status,
      latency: Math.max(0, Math.round(Number(b.latency) || 0))
    }));
}

function restorePings(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = ['operational', 'degraded', 'down', 'timeout', 'paused'];
  return raw
    .filter(p => p && typeof p === 'object')
    .slice(-MAX_PINGS)
    .map(p => ({
      time: String(p.time == null ? '' : p.time).replace(/['"\\<>]/g, '').slice(0, 40),
      latency: Math.max(0, Math.round(Number(p.latency) || 0)),
      code: clampNumber(p.code, 0, 599, 0),
      msg: String(p.msg == null ? '' : p.msg).slice(0, 200),
      status: valid.includes(p.status) ? p.status : 'operational',
      failureType: typeof p.failureType === 'string' ? p.failureType.slice(0, 40) : null
    }));
}

// Restores a service saved in localStorage, keeping its last known status,
// 30-day history and ping log so reloads do not wipe accumulated data.
function restoreStoredService(raw) {
  const norm = normalizeService(raw);
  if (!norm) return null;
  const valid = ['operational', 'degraded', 'down', 'timeout', 'paused'];
  const status = valid.includes(raw.status) ? raw.status : (norm.paused ? 'paused' : 'operational');
  const paused = status === 'paused';
  const latency = paused ? 0 : Math.max(0, Math.round(Number(raw.latency) || 0));
  let history = restoreHistory(raw.history);
  if (!history.length) {
    history = generateHistory(paused ? 'paused' : status === 'degraded' ? 'degraded' : 'operational', Math.max(60, latency || 120));
  }
  let pings = restorePings(raw.pings);
  if (!pings.length) pings = generatePings(Math.max(60, latency || 120), 'operational');
  return {
    ...norm,
    paused,
    status,
    statusCode: paused ? 0 : clampNumber(raw.statusCode, 0, 599, norm.expectedStatus),
    latency,
    failureType: typeof raw.failureType === 'string' ? raw.failureType.slice(0, 40) : null,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 240) : (paused ? 'Paused for maintenance' : ''),
    lastChecked: typeof raw.lastChecked === 'string' ? raw.lastChecked : new Date().toISOString(),
    uptime: +uptimeMean(history).toFixed(2),
    history,
    pings
  };
}

function statusMeta(status) {
  switch (status) {
    case 'operational':
      return { label: 'Operational', dot: 'bg-emerald-500', pulse: true, text: 'text-emerald-600 dark:text-emerald-400', badge: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20' };
    case 'degraded':
      return { label: 'Degraded', dot: 'bg-amber-500', pulse: true, text: 'text-amber-600 dark:text-amber-400', badge: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' };
    case 'down':
      return { label: 'Down', dot: 'bg-rose-500', pulse: true, text: 'text-rose-600 dark:text-rose-400', badge: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' };
    case 'timeout':
      return { label: 'Timeout', dot: 'bg-orange-500', pulse: true, text: 'text-orange-600 dark:text-orange-400', badge: 'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20' };
    default:
      return { label: 'Paused', dot: 'bg-zinc-400', pulse: false, text: 'text-slate-500 dark:text-zinc-400', badge: 'bg-slate-500/10 text-slate-600 dark:text-zinc-400 border-slate-500/20' };
  }
}

function uptimeMean(history) {
  if (!history || !history.length) return 100;
  return history.reduce((sum, b) => sum + Number(b.uptime || 0), 0) / history.length;
}

function ensureTodayBar(s) {
  if (!Array.isArray(s.history)) s.history = [];
  const label = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  let bar = s.history.length ? s.history[s.history.length - 1] : null;
  if (!bar || bar.date !== label) {
    bar = { date: label, uptime: 100, status: 'operational', latency: Math.max(18, Number(s.latency) || 100) };
    s.history.push(bar);
  }
  if (s.history.length > HISTORY_DAYS) s.history = s.history.slice(-HISTORY_DAYS);
  return bar;
}

function updateHistoryBar(s, result) {
  const today = ensureTodayBar(s);
  const barStatus = s.status === 'paused' ? 'paused' : (s.status === 'down' || s.status === 'timeout') ? 'down' : s.status;
  today.status = barStatus;
  if (result && result.latency > 0) today.latency = result.latency;
  if (barStatus === 'operational') today.uptime = 100;
  else if (barStatus === 'degraded') today.uptime = +(96 + Math.random() * 3).toFixed(2);
  else if (barStatus === 'down') today.uptime = +(60 + Math.random() * 15).toFixed(2);
  else today.uptime = 100;
}

function applyCheckResult(s, result) {
  // Ignore stale results: the service may have been paused, deleted or reset
  // while its request was in flight.
  if (!result || s.paused || !services.includes(s)) return;
  const prevStatus = s.status;
  s.status = result.status;
  s.statusCode = result.statusCode;
  s.latency = result.latency;
  s.failureType = result.failureType;
  s.message = result.message;
  s.lastChecked = new Date().toISOString();

  s.pings = s.pings || [];
  s.pings.push({
    time: nowStr(),
    latency: result.latency,
    code: result.statusCode,
    msg: result.message,
    status: result.status,
    failureType: result.failureType
  });
  if (s.pings.length > MAX_PINGS) s.pings.shift();

  updateHistoryBar(s, result);
  s.uptime = +(uptimeMean(s.history).toFixed(2));

  if (prevStatus !== result.status && prevStatus !== 'paused') {
    const meta = statusMeta(result.status);
    logActivity(result.status, `${s.name}: ${meta.label}`, `HTTP ${result.statusCode || '—'} · ${result.latency}ms · ${result.message}`);
  }
}

async function checkService(s) {
  if (s.paused || inFlight.has(s.id)) return false;
  inFlight.add(s.id);
  const controller = new AbortController();
  const start = performance.now();
  let timer = setTimeout(() => controller.abort(), s.timeout);
  let result = null;

  try {
    const response = await fetch(s.url, {
      method: 'GET', mode: 'cors', cache: 'no-store', redirect: 'follow', credentials: 'omit', signal: controller.signal
    });
    clearTimeout(timer);
    const latency = Math.max(1, Math.round(performance.now() - start));
    const status = response.status;
    const statusText = (response.statusText || '').trim();
    const expected = s.expectedStatus;

    if (status === expected) {
      if (latency > s.slowThreshold) {
        result = { status: 'degraded', failureType: 'slow', statusCode: status, latency, message: `Slow response (${latency}ms)` };
      } else {
        result = { status: 'operational', failureType: null, statusCode: status, latency, message: 'OK' };
      }
    } else if (status >= 500) {
      result = { status: 'down', failureType: 'server-error', statusCode: status, latency, message: `HTTP ${status} ${statusText}`.trim() };
    } else if (status >= 400) {
      result = { status: 'degraded', failureType: 'client-error', statusCode: status, latency, message: `HTTP ${status} ${statusText}`.trim() };
    } else {
      result = { status: 'degraded', failureType: 'unexpected-status', statusCode: status, latency, message: `Unexpected HTTP ${status} (expected ${expected})` };
    }
  } catch (err) {
    clearTimeout(timer);
    const elapsed = Math.round(performance.now() - start);
    const aborted = err.name === 'AbortError' || controller.signal.aborted;
    if (aborted) {
      result = { status: 'timeout', failureType: 'timeout', statusCode: 0, latency: Math.max(0, elapsed), message: `Timeout after ${s.timeout}ms` };
    } else {
      try {
        timer = setTimeout(() => controller.abort(), s.timeout);
        await fetch(s.url, { method: 'GET', mode: 'no-cors', cache: 'no-store', redirect: 'follow', credentials: 'omit', signal: controller.signal });
        clearTimeout(timer);
        result = { status: 'degraded', failureType: 'cors', statusCode: 0, latency: Math.max(1, Math.round(performance.now() - start)), message: 'Reachable, but status unreadable (CORS blocked)' };
      } catch (err2) {
        clearTimeout(timer);
        const aborted2 = err2.name === 'AbortError' || controller.signal.aborted;
        if (aborted2) {
          result = { status: 'timeout', failureType: 'timeout', statusCode: 0, latency: Math.max(0, Math.round(performance.now() - start)), message: `Timeout after ${s.timeout}ms` };
        } else {
          result = { status: 'down', failureType: 'network', statusCode: 0, latency: 0, message: 'Network error or request blocked (DNS, offline, or CORS/CORP policy)' };
        }
      }
    }
  } finally {
    clearTimeout(timer);
    inFlight.delete(s.id);
  }

  applyCheckResult(s, result);
  return true;
}

function refreshAfterCheck(id) {
  const s = services.find(x => x.id === id);
  if (!s) return;
  saveData();
  renderAll();
  if (activeDrawerId === id) populateDrawer(id);
}

function pingAllServices(silent = false) {
  if (pingAllRunning) return pingAllPromise;
  const active = services.filter(s => !s.paused);
  if (!active.length) {
    if (!silent) showToast('No active services to ping', 'info');
    return Promise.resolve();
  }

  pingAllRunning = true;
  const setIconSpin = (spinning) => {
    const icon = document.getElementById('pingAllIcon');
    if (icon) icon.classList.toggle('animate-spin', spinning);
  };
  const btn = document.getElementById('pingAllBtn');
  setIconSpin(true);
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  countdown = REFRESH_SECONDS;
  updateAutoRefreshUI();

  pingAllPromise = (async () => {
    try {
      await Promise.allSettled(active.map(s => checkService(s)));
    } finally {
      pingAllRunning = false;
      pingAllPromise = null;
      saveData();
      renderAll();
      if (activeDrawerId) populateDrawer(activeDrawerId);
      setIconSpin(false);
      if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
    }
    if (!silent) {
      logActivity('info', 'Manual Ping All completed', `Checked ${active.length} active endpoints.`);
      showToast('Pinged all active services', 'success');
    }
  })();

  return pingAllPromise;
}

async function pingSingleService(id) {
  const s = services.find(x => x.id === id);
  if (!s) return;
  if (s.paused) { showToast('Service is paused. Resume to ping.', 'info'); return; }
  const started = await checkService(s);
  if (!services.includes(s)) return;
  if (!started) { showToast(`${s.name} is already being checked`, 'info'); return; }
  refreshAfterCheck(id);
  logActivity('info', `Pinged ${s.name}`, `HTTP ${s.statusCode || '—'} · ${s.latency}ms · ${s.message}`);
  const meta = statusMeta(s.status);
  const type = s.status === 'operational' ? 'success' : s.status === 'degraded' ? 'info' : 'error';
  showToast(`${s.name}: ${meta.label}${s.latency ? ` (${s.latency}ms)` : ''}`, type);
}

function togglePauseService(id) {
  const s = services.find(x => x.id === id);
  if (!s) return;
  const resuming = s.paused;

  if (resuming) {
    s.paused = false;
    s.status = 'operational';
    s.statusCode = s.expectedStatus;
    s.latency = 0;
    s.failureType = null;
    s.message = 'Resumed — awaiting health check';
    updateHistoryBar(s, { status: 'operational', latency: 0 });
    s.uptime = +(uptimeMean(s.history).toFixed(2));
    logActivity('operational', `Resumed ${s.name}`, 'Status check active.');
    showToast(`Resumed ${s.name}`, 'success');
  } else {
    s.paused = true;
    s.status = 'paused';
    s.statusCode = 0;
    s.latency = 0;
    s.failureType = null;
    s.message = 'Paused for maintenance';
    updateHistoryBar(s, { status: 'paused', latency: 0 });
    s.uptime = +(uptimeMean(s.history).toFixed(2));
    logActivity('paused', `Paused ${s.name}`, 'Placed in maintenance mode.');
    showToast(`Paused ${s.name}`, 'info');
  }

  saveData();
  renderAll();
  if (activeDrawerId === id) populateDrawer(id);

  if (resuming) {
    // Kick off a live check and refresh the UI once its result lands. If a
    // check from before the pause is still winding down, retry shortly after.
    checkService(s)
      .then((ran) => {
        if (ran) { refreshAfterCheck(id); return; }
        setTimeout(() => { checkService(s).then(() => refreshAfterCheck(id)); }, 700);
      })
      .catch(() => {});
  }
}

function deleteService(id) {
  const s = services.find(x => x.id === id);
  if (!s) return;
  services = services.filter(x => x.id !== id);
  if (activeDrawerId === id) closeDetailDrawer();
  logActivity('info', `Removed ${s.name}`, `URL: ${s.url}`);
  saveData();
  renderAll();
  showToast(`Deleted ${s.name}`, 'info');
}

function clearActivityFeed() {
  activityFeed = [];
  saveData();
  renderActivityFeed();
  showToast('Activity feed cleared', 'info');
}

async function resetToDefaults() {
  if (!confirm('Reset all stored services and activity to services.json defaults? This cannot be undone.')) return;

  // Let any sweep that is already running finish against the old list first.
  if (pingAllPromise) {
    try { await pingAllPromise; } catch {}
  }

  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(ACTIVITY_KEY);
  } catch {}

  if (activeDrawerId) closeDetailDrawer();
  currentFilter = 'all';
  searchQuery = '';
  const searchEl = document.getElementById('searchInput');
  if (searchEl) searchEl.value = '';

  let loaded = null;
  try {
    const res = await fetch('./services.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const normalized = normalizeServiceList(data);
    if (normalized.length) loaded = normalized;
  } catch {
    loaded = null;
  }
  if (!loaded) {
    loaded = normalizeServiceList(FALLBACK_SERVICES);
    showToast('Could not load services.json — using built-in defaults. Serve over HTTP (see README).', 'error');
  }

  services = loaded.map(createFreshService);
  activityFeed = [];
  saveData();
  renderAll();
  logActivity('info', 'Reset to services.json defaults', `Reloaded ${services.length} services from default configuration.`);
  showToast('Reset to services.json defaults', 'info');
  await pingAllServices(true);
}

function nowStr() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// Returns the stored services (restored with their runtime state) or null when
// nothing valid is stored. An empty array is a valid state: the user deleted
// every service and that choice must survive a reload.
function loadStoredServices() {
  let stored = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (stored === null) return null;
  try {
    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed)) return null;
    const usedIds = new Set();
    const restored = [];
    parsed.forEach((item) => {
      const svc = restoreStoredService(item);
      if (!svc) return;
      while (usedIds.has(svc.id)) svc.id = generateId();
      usedIds.add(svc.id);
      restored.push(svc);
    });
    return restored;
  } catch {
    return null;
  }
}

function restoreActivity(raw) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item) => item && typeof item === 'object' && typeof item.title === 'string' && item.title.trim())
    .slice(0, MAX_ACTIVITY)
    .map((item) => ({
      id: (typeof item.id === 'string' || typeof item.id === 'number') ? item.id : Date.now() + Math.random(),
      type: typeof item.type === 'string' ? item.type.slice(0, 20) : 'info',
      title: item.title.trim().slice(0, 160),
      detail: String(item.detail == null ? '' : item.detail).slice(0, 260),
      time: String(item.time == null ? '' : item.time).slice(0, 40)
    }));
}

async function init() {
  applyTheme();

  // 1. Services: localStorage first, then services.json, then built-in fallback.
  let loaded = loadStoredServices();
  const fromStorage = loaded !== null;
  let source = 'localStorage';

  if (!fromStorage) {
    try {
      const res = await fetch('./services.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const normalized = normalizeServiceList(data);
      if (!normalized.length) throw new Error('services.json contains no valid services');
      loaded = normalized;
      source = 'services.json';
    } catch (error) {
      loaded = normalizeServiceList(FALLBACK_SERVICES);
      source = 'built-in defaults';
      console.warn('[System Status Hub] services.json could not be loaded:', error);
      showToast('Could not load services.json — using built-in defaults. Serve over HTTP (see README).', 'error');
    }
  }

  services = fromStorage ? loaded : loaded.map(createFreshService);

  // 2. Activity feed: restore stored entries (including an intentionally
  //    cleared, empty feed); seed one honest entry only on first run.
  let storedAct = null;
  try {
    storedAct = localStorage.getItem(ACTIVITY_KEY);
  } catch {
    storedAct = null;
  }
  let restoredActivity = null;
  if (storedAct !== null) {
    try {
      restoredActivity = restoreActivity(JSON.parse(storedAct));
    } catch {
      restoredActivity = null;
    }
  }
  activityFeed = restoredActivity !== null
    ? restoredActivity
    : [{
        id: Date.now(),
        type: 'info',
        title: 'Monitoring started',
        detail: `Loaded ${services.length} service${services.length === 1 ? '' : 's'} from ${source}.`,
        time: nowStr()
      }];

  attachChartHover();
  saveData();
  renderAll();
  startAutoRefresh();

  // 3. First live sweep right after the first render (silent: transitions are
  //    logged, no toast or summary entry).
  await pingAllServices(true);
}

function saveData() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(services));
    localStorage.setItem(ACTIVITY_KEY, JSON.stringify(activityFeed.slice(0, MAX_ACTIVITY)));
  } catch {
    if (!storageUnavailableToasted) {
      storageUnavailableToasted = true;
      showToast('localStorage unavailable — running in memory only', 'warning');
    }
  }
}

function logActivity(type, title, detail) {
  activityFeed.unshift({
    id: Date.now() + Math.random(),
    type,
    title,
    detail,
    time: nowStr()
  });
  if (activityFeed.length > MAX_ACTIVITY) activityFeed.length = MAX_ACTIVITY;
  saveData();
  renderActivityFeed();
}

function applyTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light') document.documentElement.classList.remove('dark');
    else document.documentElement.classList.add('dark');
  } catch {}
}

function toggleTheme() {
  const isDark = document.documentElement.classList.toggle('dark');
  try { localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light'); } catch {}
  refreshIcons();
}

function startAutoRefresh() {
  if (timerHandle) clearInterval(timerHandle);
  timerHandle = setInterval(() => {
    if (!autoRefreshEnabled) return;
    if (pingAllRunning) return;
    countdown--;
    if (countdown <= 0) {
      countdown = REFRESH_SECONDS;
      pingAllServices(true);
    }
    updateAutoRefreshUI();
  }, 1000);
  updateAutoRefreshUI();
}

function toggleAutoRefresh() {
  autoRefreshEnabled = !autoRefreshEnabled;
  updateAutoRefreshUI();
  showToast(autoRefreshEnabled ? 'Auto-refresh resumed (30s)' : 'Auto-refresh paused', 'info');
}

function updateAutoRefreshUI() {
  const dot = document.getElementById('autoRefreshDot');
  const label = document.getElementById('autoRefreshLabel');
  const btn = document.getElementById('autoRefreshBtn');
  if (dot && label) {
    if (autoRefreshEnabled) {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-500 animate-pulse';
      label.textContent = `${Math.max(0, countdown)}s`;
    } else {
      dot.className = 'w-2 h-2 rounded-full bg-zinc-400';
      label.textContent = 'Paused';
    }
  }
  if (btn) {
    btn.setAttribute(
      'aria-label',
      autoRefreshEnabled
        ? `Auto-refresh enabled, next sweep in ${Math.max(0, countdown)} seconds. Activate to pause.`
        : 'Auto-refresh paused. Activate to resume.'
    );
  }
}

function renderAll() {
  renderHeaderStatus();
  renderKPIs();
  renderControlsUI();
  renderServices();
  renderActivityFeed();
  refreshIcons();
}

function renderHeaderStatus() {
  const active = services.filter(s => !s.paused);
  const downCount = active.filter(s => s.status === 'down' || s.status === 'timeout').length;
  const degradedCount = active.filter(s => s.status === 'degraded').length;
  const badge = document.getElementById('overallStatusBadge');
  if (!badge) return;

  if (downCount > 0) {
    badge.className = 'inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-medium border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400';
    badge.innerHTML = `<span class="relative flex h-2 w-2"><span class="animate-status-pulse absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-75"></span><span class="relative inline-flex rounded-full h-2 w-2 bg-rose-500"></span></span>Major Outage (${downCount} Down)`;
  } else if (degradedCount > 0) {
    badge.className = 'inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-medium border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400';
    badge.innerHTML = `<span class="relative flex h-2 w-2"><span class="animate-status-pulse absolute inline-flex h-full w-full rounded-full bg-amber-500 opacity-75"></span><span class="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span></span>Partial Degraded Performance`;
  } else {
    badge.className = 'inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-medium border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400';
    badge.innerHTML = `<span class="relative flex h-2 w-2"><span class="animate-status-pulse absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75"></span><span class="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span></span>All Systems Operational`;
  }
}

function renderKPIs() {
  const total = services.length;
  const webCount = services.filter(s => s.type === 'web').length;
  const workerCount = services.filter(s => s.type === 'worker').length;
  const operational = services.filter(s => s.status === 'operational').length;
  const down = services.filter(s => s.status === 'down').length;
  const degraded = services.filter(s => s.status === 'degraded').length;
  const timeoutCount = services.filter(s => s.status === 'timeout').length;

  const activeWithLatency = services.filter(s => !s.paused && (s.status === 'operational' || s.status === 'degraded') && s.latency > 0);
  const avgLatency = activeWithLatency.length
    ? Math.round(activeWithLatency.reduce((sum, s) => sum + s.latency, 0) / activeWithLatency.length)
    : 0;

  const avgUptime = total
    ? (services.reduce((sum, s) => sum + (s.uptime || 0), 0) / total).toFixed(2)
    : '100.00';

  const elTotal = document.getElementById('kpiTotal');
  const elBreakdown = document.getElementById('kpiBreakdown');
  const elOperational = document.getElementById('kpiOperational');
  const elIssues = document.getElementById('kpiIssues');
  const elIssuesSub = document.getElementById('kpiIssuesSub');
  const elLatency = document.getElementById('kpiLatency');
  const elUptime = document.getElementById('kpiUptime');

  if (elTotal) elTotal.textContent = total;
  if (elBreakdown) elBreakdown.textContent = `${webCount} web · ${workerCount} worker`;
  if (elOperational) elOperational.textContent = operational;

  const issuesCount = down + timeoutCount + degraded;
  if (elIssues) {
    elIssues.textContent = issuesCount;
    const issueColor = (down + timeoutCount) > 0
      ? 'text-rose-500'
      : degraded > 0
        ? 'text-amber-500'
        : 'text-slate-900 dark:text-zinc-100';
    elIssues.className = `font-mono font-semibold tabular-nums text-xs ${issueColor}`;
  }
  if (elIssuesSub) elIssuesSub.textContent = `${down} down · ${timeoutCount} timeout · ${degraded} degraded`;
  if (elLatency) elLatency.innerHTML = `${avgLatency}<span class="text-[10px] font-normal text-slate-400 dark:text-zinc-500 ml-0.5">ms</span>`;
  if (elUptime) elUptime.innerHTML = `${avgUptime}<span class="text-[10px] font-normal text-slate-400 dark:text-zinc-500 ml-0.5">%</span>`;

  // Keep full breakdown text in chip tooltips and aria-labels.
  const setChipMeta = (id, text) => {
    const chip = document.getElementById(id);
    if (!chip) return;
    chip.title = text;
    chip.setAttribute('aria-label', text);
  };
  setChipMeta('kpiTotalChip', `Total Services: ${total} (${webCount} web · ${workerCount} worker)`);
  setChipMeta('kpiOperationalChip', `Operational: ${operational} of ${total} — healthy & responding`);
  setChipMeta('kpiIssuesChip', `Degraded / Down: ${issuesCount} — ${down} down · ${timeoutCount} timeout · ${degraded} degraded`);
  setChipMeta('kpiLatencyChip', `Avg Latency: ${avgLatency}ms — active endpoints`);
  setChipMeta('kpiUptimeChip', `30d Uptime: ${avgUptime}% — rolling 30-day average`);
}

function renderControlsUI() {
  document.querySelectorAll('.filter-tab').forEach(btn => {
    const active = btn.dataset.filter === currentFilter;
    btn.className = active
      ? 'filter-tab px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-sm'
      : 'filter-tab px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200';
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  const gridBtn = document.getElementById('viewGridBtn');
  const tableBtn = document.getElementById('viewTableBtn');
  const activeViewClass = 'p-1.5 rounded-lg bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-sm transition-all';
  const idleViewClass = 'p-1.5 rounded-lg text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200 transition-all';
  if (gridBtn) {
    gridBtn.className = currentView === 'grid' ? activeViewClass : idleViewClass;
    gridBtn.setAttribute('aria-pressed', currentView === 'grid' ? 'true' : 'false');
  }
  if (tableBtn) {
    tableBtn.className = currentView === 'table' ? activeViewClass : idleViewClass;
    tableBtn.setAttribute('aria-pressed', currentView === 'table' ? 'true' : 'false');
  }
}

function getFilteredServices() {
  return services.filter(s => {
    if (currentFilter === 'web' && s.type !== 'web') return false;
    if (currentFilter === 'worker' && s.type !== 'worker') return false;
    if (currentFilter === 'issues' && s.status !== 'degraded' && s.status !== 'down' && s.status !== 'timeout') return false;
    if (currentFilter === 'paused' && s.status !== 'paused') return false;

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      const inName = s.name.toLowerCase().includes(q);
      const inUrl = s.url.toLowerCase().includes(q);
      const inTags = (s.tags || []).some(t => t.toLowerCase().includes(q));
      return inName || inUrl || inTags;
    }
    return true;
  });
}

function humanizeType(type) {
  const map = { web: 'Web', worker: 'Worker' };
  if (map[type]) return map[type];
  if (typeof type === 'string' && type.trim()) {
    return type
      .split(/[_-]+/)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
      .join(' ');
  }
  return 'Other';
}

function typeBadgeClass(type) {
  if (type === 'web') return 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20';
  if (type === 'worker') return 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20';
  return 'bg-zinc-500/10 text-zinc-500 dark:text-zinc-400 border-zinc-500/20';
}

// Groups filtered services only when the All tab is active. Web and Worker
// groups come first, then any additional live types sorted alphabetically.
// Item order within each group is preserved. Other tabs stay flat.
function groupFilteredServices(list) {
  if (currentFilter !== 'all') return null;
  const groups = new Map();
  list.forEach((s) => {
    const key = typeof s.type === 'string' && s.type ? s.type : 'web';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  });
  const ordered = [];
  for (const key of ['web', 'worker']) {
    if (groups.has(key)) {
      ordered.push({ key, items: groups.get(key) });
      groups.delete(key);
    }
  }
  [...groups.keys()].sort().forEach((key) => ordered.push({ key, items: groups.get(key) }));
  return ordered;
}

function renderUptimeBars(history) {
  return `
    <div class="flex items-end gap-[2px] h-3.5 w-full mt-2.5">
      ${(history || []).map(bar => {
        const color = bar.status === 'operational'
          ? 'bg-emerald-500 hover:bg-emerald-400'
          : bar.status === 'degraded'
            ? 'bg-amber-500 hover:bg-amber-400'
            : bar.status === 'down'
              ? 'bg-rose-500 hover:bg-rose-400'
              : 'bg-zinc-400/60 dark:bg-zinc-600 hover:bg-zinc-400';
        return `
          <div class="bar-wrap relative flex-1 h-full flex items-end cursor-pointer">
            <div class="w-full rounded-[2px] transition-all ${color}" style="height: ${bar.status === 'down' ? '55%' : bar.status === 'degraded' ? '78%' : '100%'}"></div>
            <div class="bar-tooltip pointer-events-none opacity-0 transition-all duration-150 absolute bottom-full left-1/2 -translate-x-1/2 z-20 px-2 py-1 rounded-md bg-zinc-900 dark:bg-zinc-800 text-zinc-100 text-[10px] font-mono whitespace-nowrap shadow-lg border border-zinc-700">
              <div class="font-semibold">${escapeHtml(bar.date)}</div>
              <div>${Number(bar.uptime || 0).toFixed(2)}% · ${escapeHtml(bar.status)}</div>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderServices() {
  const container = document.getElementById('servicesContainer');
  if (!container) return;
  const list = getFilteredServices();

  if (!list.length) {
    container.innerHTML = `
      <div class="rounded-2xl border border-dashed border-slate-300 dark:border-zinc-800 py-14 text-center">
        <i data-lucide="search-x" class="w-8 h-8 mx-auto text-slate-400 dark:text-zinc-600 mb-3"></i>
        <p class="text-sm font-medium text-slate-600 dark:text-zinc-400">No services match your current filter.</p>
        <button onclick="resetFilters()" class="mt-3 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors">Reset Filters</button>
      </div>
    `;
    return;
  }

  const groups = groupFilteredServices(list);
  const renderGroup = (group) => {
    const live = group.items.filter((s) => !s.paused && s.status !== 'paused');
    const down = live.filter((s) => s.status === 'down' || s.status === 'timeout').length;
    const degraded = live.filter((s) => s.status === 'degraded').length;
    const operational = live.filter((s) => s.status === 'operational').length;
    const paused = group.items.length - live.length;
    const countText = group.items.length === 1 ? '1 service' : `${group.items.length} services`;
    const summary = [
      operational && `${operational} operational`,
      degraded && `${degraded} degraded`,
      down && `${down} down`,
      paused && `${paused} paused`
    ].filter(Boolean).join(' · ') || '—';
    const timed = live.filter((s) => s.latency > 0);
    const avgLatency = timed.length ? Math.round(timed.reduce((sum, s) => sum + s.latency, 0) / timed.length) : null;
    const latencyText = avgLatency == null ? '—' : `${avgLatency}ms`;

    const accentClass = group.key === 'web'
      ? 'ss-group--web'
      : group.key === 'worker'
        ? 'ss-group--worker'
        : 'ss-group--custom';

    return `
      <section class="ss-group-section">
        <div class="ss-group-wrapper ${accentClass} px-4 py-3">
          <div class="ss-group-header flex flex-wrap items-baseline gap-3 gap-y-0.5 min-w-0 mb-2">
            <h3 class="ss-group-title text-[0.9375rem] font-semibold tracking-[-0.015em] leading-snug text-[#0f172a] dark:text-[#fafafa]">${escapeHtml(humanizeType(group.key))}</h3>
            <p class="ss-group-summary min-w-0 text-[0.6875rem] font-medium text-[#475569] dark:text-[#d4d4d8] tabular-nums whitespace-normal sm:whitespace-nowrap">${escapeHtml(countText)} · ${escapeHtml(summary)} · avg ${escapeHtml(latencyText)}</p>
          </div>
          ${currentView === 'grid'
            ? `<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">${group.items.map(renderServiceCard).join('')}</div>`
            : renderServicesTable(group.items)}
        </div>
      </section>
    `;
  };

  const body = groups
    ? `<div class="ss-group-stack">${groups.map(renderGroup).join('')}</div>`
    : currentView === 'grid'
      ? `<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">${list.map(renderServiceCard).join('')}</div>`
      : renderServicesTable(list);

  container.innerHTML = body;
}

function renderServiceCard(s) {
  const meta = statusMeta(s.status);
  const typeBadge = typeBadgeClass(s.type);
  const latencyText = s.status === 'paused' ? '—' : (s.status === 'down' || s.status === 'timeout') ? 'ERR' : `${s.latency}ms`;
  const latencyColor = s.status === 'paused' ? '' : (s.status === 'down' || s.status === 'timeout') ? 'text-rose-500' : s.latency > 500 ? 'text-amber-500' : 'text-slate-700 dark:text-zinc-200';
  const httpValue = s.status === 'paused' ? 'PAUSED' : (s.statusCode ? s.statusCode : '—');
  const httpTitle = (!s.statusCode && s.status !== 'paused') ? ` title="${escapeHtml(s.message || '')}"` : '';
  const httpColor = (s.statusCode >= 400 || ((s.status === 'down' || s.status === 'timeout') && !s.statusCode)) ? 'text-rose-500' : '';

  return `
    <article onclick="openDetailDrawer('${s.id}')" class="group relative rounded-xl border border-slate-200 dark:border-zinc-800/80 bg-white dark:bg-[#111114] p-3.5 hover:border-slate-300 dark:hover:border-zinc-700 transition-all cursor-pointer shadow-sm flex flex-col ss-service-card">
      <!-- Header row -->
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="relative flex h-2.5 w-2.5 shrink-0">
            ${meta.pulse ? `<span class="animate-status-pulse absolute inline-flex h-full w-full rounded-full ${meta.dot} opacity-75"></span>` : ''}
            <span class="relative inline-flex rounded-full h-2.5 w-2.5 ${meta.dot}"></span>
          </span>
          <h3 class="font-semibold text-sm truncate group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">${escapeHtml(s.name)}</h3>
        </div>
        <span class="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider border ${typeBadge} shrink-0">${s.type}</span>
      </div>

      <!-- URL row -->
      <div class="flex items-center gap-1.5 mt-1.5 text-xs font-mono text-slate-500 dark:text-zinc-400 min-w-0">
        <span class="truncate">${escapeHtml(s.url)}</span>
        <button onclick="event.stopPropagation(); copyServiceUrl('${s.id}')" title="Copy URL" aria-label="Copy URL for ${escapeHtml(s.name)}" class="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-emerald-500 shrink-0 transition-colors">
          <i data-lucide="copy" class="w-3 h-3"></i>
        </button>
        <a onclick="event.stopPropagation()" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer" title="Open URL" aria-label="Open URL for ${escapeHtml(s.name)} in a new tab" class="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-emerald-500 shrink-0 transition-colors">
          <i data-lucide="external-link" class="w-3 h-3"></i>
        </a>
      </div>

      <!-- Metrics row -->
      <div class="grid grid-cols-3 gap-2 mt-2.5 pt-2 border-t border-slate-100 dark:border-zinc-800/70">
        <div>
          <div class="text-[10px] uppercase tracking-wider text-slate-400 dark:text-zinc-500">Latency</div>
          <div class="text-xs font-mono font-semibold mt-0.5 ${latencyColor}">${latencyText}</div>
        </div>
        <div>
          <div class="text-[10px] uppercase tracking-wider text-slate-400 dark:text-zinc-500">Uptime</div>
          <div class="text-xs font-mono font-semibold mt-0.5 text-emerald-600 dark:text-emerald-400">${Number(s.uptime || 0).toFixed(2)}%</div>
        </div>
        <div>
          <div class="text-[10px] uppercase tracking-wider text-slate-400 dark:text-zinc-500">HTTP</div>
          <div class="text-xs font-mono font-semibold mt-0.5 ${httpColor}"${httpTitle}>${httpValue}</div>
        </div>
      </div>

      <!-- 30-bar mini uptime timeline -->
      ${renderUptimeBars(s.history)}
      <div class="flex items-center justify-between text-[10px] text-slate-400 dark:text-zinc-500 mt-0.5 font-mono">
        <span>30d ago</span>
        <span>Today</span>
      </div>

      <!-- Quick Actions Footer -->
      <div class="flex items-center justify-between gap-2 mt-2.5 pt-2 border-t border-slate-100 dark:border-zinc-800/70">
        <div class="flex flex-wrap gap-1 min-w-0">
          ${(s.tags || []).slice(0, 2).map(tag => `<span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800/80 text-[10px] font-mono text-slate-500 dark:text-zinc-400">#${escapeHtml(tag)}</span>`).join('')}
        </div>
        <div class="flex items-center gap-1 shrink-0" onclick="event.stopPropagation()">
          <button onclick="pingSingleService('${s.id}')" title="Ping Now" aria-label="Ping ${escapeHtml(s.name)} now" class="p-1.5 rounded-lg text-slate-400 hover:bg-emerald-500/10 hover:text-emerald-500 transition-colors">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
          </button>
          <button onclick="togglePauseService('${s.id}')" title="${s.status === 'paused' ? 'Resume Monitoring' : 'Pause / Maintenance'}" aria-label="${s.status === 'paused' ? `Resume monitoring for ${escapeHtml(s.name)}` : `Pause monitoring for ${escapeHtml(s.name)}`}" class="p-1.5 rounded-lg text-slate-400 hover:bg-amber-500/10 hover:text-amber-500 transition-colors">
            <i data-lucide="${s.status === 'paused' ? 'play' : 'pause'}" class="w-3.5 h-3.5"></i>
          </button>
          <button onclick="openServiceModal('${s.id}')" title="Edit Service" aria-label="Edit ${escapeHtml(s.name)}" class="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-slate-700 dark:hover:text-zinc-200 transition-colors">
            <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
          </button>
          <button onclick="deleteService('${s.id}')" title="Delete Service" aria-label="Delete ${escapeHtml(s.name)}" class="p-1.5 rounded-lg text-slate-400 hover:bg-rose-500/10 hover:text-rose-500 transition-colors">
            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          </button>
        </div>
      </div>
    </article>
  `;
}

function renderServicesTable(list) {
  return `
    <div class="rounded-xl border border-slate-200 dark:border-zinc-800/80 bg-white dark:bg-[#111114] overflow-hidden shadow-sm ss-group-table">
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 dark:bg-zinc-900/80 text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
            <tr>
              <th class="px-4 py-3 font-medium">Service</th>
              <th class="px-4 py-3 font-medium">Type</th>
              <th class="px-4 py-3 font-medium">Status</th>
              <th class="px-4 py-3 font-medium">HTTP</th>
              <th class="px-4 py-3 font-medium">Latency</th>
              <th class="px-4 py-3 font-medium">30d Uptime</th>
              <th class="px-4 py-3 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-zinc-800/60">
            ${list.map(s => {
              const meta = statusMeta(s.status);
              const typeBadge = typeBadgeClass(s.type);
              const httpValue = s.status === 'paused' ? 'PAUSED' : (s.statusCode ? s.statusCode : '—');
              const httpTitle = (!s.statusCode && s.status !== 'paused') ? ` title="${escapeHtml(s.message || '')}"` : '';
              const httpClass = (s.statusCode >= 400 || ((s.status === 'down' || s.status === 'timeout') && !s.statusCode)) ? ' text-rose-500' : '';
              const latText = s.status === 'paused' ? '—' : (s.status === 'down' || s.status === 'timeout') ? 'ERR' : `${s.latency}ms`;
              const latClass = (s.status === 'down' || s.status === 'timeout') ? 'text-rose-500' : s.latency > 500 ? 'text-amber-500' : '';
              return `
                <tr onclick="openDetailDrawer('${s.id}')" class="hover:bg-slate-50 dark:hover:bg-zinc-900/50 cursor-pointer transition-colors">
                  <td class="px-4 py-3">
                    <div class="font-semibold text-slate-900 dark:text-zinc-100">${escapeHtml(s.name)}</div>
                    <div class="font-mono text-[11px] text-slate-500 dark:text-zinc-400 truncate max-w-xs">${escapeHtml(s.url)}</div>
                  </td>
                  <td class="px-4 py-3">
                    <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${typeBadge}">${s.type}</span>
                  </td>
                  <td class="px-4 py-3">
                    <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${meta.badge}">
                      <span class="w-1.5 h-1.5 rounded-full ${meta.dot}"></span>${meta.label}
                    </span>
                  </td>
                  <td class="px-4 py-3 font-mono${httpClass}"${httpTitle}>${httpValue}</td>
                  <td class="px-4 py-3 font-mono ${latClass}">${latText}</td>
                  <td class="px-4 py-3 font-mono text-emerald-600 dark:text-emerald-400">${Number(s.uptime || 0).toFixed(2)}%</td>
                  <td class="px-4 py-3 text-right" onclick="event.stopPropagation()">
                    <div class="inline-flex items-center gap-1">
                      <button onclick="copyServiceUrl('${s.id}')" title="Copy URL" aria-label="Copy URL for ${escapeHtml(s.name)}" class="p-1.5 rounded hover:bg-slate-200/70 dark:hover:bg-zinc-800 text-slate-400 hover:text-emerald-500"><i data-lucide="copy" class="w-3.5 h-3.5"></i></button>
                      <button onclick="pingSingleService('${s.id}')" title="Ping" aria-label="Ping ${escapeHtml(s.name)} now" class="p-1.5 rounded hover:bg-emerald-500/10 text-slate-400 hover:text-emerald-500"><i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i></button>
                      <button onclick="togglePauseService('${s.id}')" title="${s.status === 'paused' ? 'Resume' : 'Pause'}" aria-label="${s.status === 'paused' ? `Resume monitoring for ${escapeHtml(s.name)}` : `Pause monitoring for ${escapeHtml(s.name)}`}" class="p-1.5 rounded hover:bg-amber-500/10 text-slate-400 hover:text-amber-500"><i data-lucide="${s.status === 'paused' ? 'play' : 'pause'}" class="w-3.5 h-3.5"></i></button>
                      <button onclick="openServiceModal('${s.id}')" title="Edit" aria-label="Edit ${escapeHtml(s.name)}" class="p-1.5 rounded hover:bg-slate-200/70 dark:hover:bg-zinc-800 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
                      <button onclick="deleteService('${s.id}')" title="Delete" aria-label="Delete ${escapeHtml(s.name)}" class="p-1.5 rounded hover:bg-rose-500/10 text-slate-400 hover:text-rose-500"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
                    </div>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderActivityFeed() {
  const el = document.getElementById('activityFeed');
  if (!activityFeed.length) {
    el.innerHTML = `<div class="px-5 py-8 text-center text-xs text-slate-400 dark:text-zinc-500">No recent activity yet.</div>`;
    return;
  }
  el.innerHTML = activityFeed.map(item => {
    const dotColor = item.type === 'down' ? 'bg-rose-500'
      : item.type === 'degraded' ? 'bg-amber-500'
      : item.type === 'paused' ? 'bg-zinc-400'
      : item.type === 'info' ? 'bg-sky-500'
      : item.type === 'timeout' ? 'bg-orange-500'
      : 'bg-emerald-500';
    return `
      <div class="px-5 py-3 flex items-start justify-between gap-4 hover:bg-slate-50/80 dark:hover:bg-zinc-900/40 transition-colors">
        <div class="flex items-start gap-3 min-w-0">
          <span class="w-2 h-2 rounded-full ${dotColor} mt-1.5 shrink-0"></span>
          <div class="min-w-0">
            <div class="text-xs font-medium text-slate-800 dark:text-zinc-200 truncate">${escapeHtml(item.title)}</div>
            <div class="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">${escapeHtml(item.detail || '')}</div>
          </div>
        </div>
        <span class="text-[11px] font-mono text-slate-400 dark:text-zinc-500 shrink-0">${escapeHtml(item.time)}</span>
      </div>
    `;
  }).join('');
}

function setFilter(f) {
  if (!['all', 'web', 'worker', 'issues', 'paused'].includes(f)) return;
  currentFilter = f;
  renderControlsUI();
  renderServices();
  refreshIcons();
}

function setView(v) {
  currentView = v === 'table' ? 'table' : 'grid';
  renderControlsUI();
  renderServices();
  refreshIcons();
}

function handleSearch(val) {
  searchQuery = String(val == null ? '' : val);
  renderServices();
  refreshIcons();
}

function resetFilters() {
  currentFilter = 'all';
  searchQuery = '';
  const el = document.getElementById('searchInput');
  if (el) el.value = '';
  renderControlsUI();
  renderServices();
  refreshIcons();
}

function openDetailDrawer(id) {
  if (!services.some(x => x.id === id)) return;
  if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
  activeDrawerId = id;
  populateDrawer(id);
  const drawer = document.getElementById('detailDrawer');
  const backdrop = document.getElementById('detailBackdrop');
  const panel = document.getElementById('detailDrawerPanel');
  if (!drawer || !backdrop || !panel) return;
  drawer.classList.remove('hidden');
  requestAnimationFrame(() => {
    backdrop.classList.remove('opacity-0');
    panel.classList.remove('translate-x-full');
  });
  refreshIcons();
}

function closeDetailDrawer() {
  activeDrawerId = null;
  const drawer = document.getElementById('detailDrawer');
  const backdrop = document.getElementById('detailBackdrop');
  const panel = document.getElementById('detailDrawerPanel');
  if (!drawer || !backdrop || !panel) return;
  backdrop.classList.add('opacity-0');
  panel.classList.add('translate-x-full');
  if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
  drawerCloseTimer = setTimeout(() => {
    drawer.classList.add('hidden');
    drawerCloseTimer = null;
  }, 250);
}

function populateDrawer(id) {
  const s = services.find(x => x.id === id);
  if (!s) return;
  const meta = statusMeta(s.status);

  const elType = document.getElementById('drawerTypeBadge');
  const elStatus = document.getElementById('drawerStatusBadge');
  if (elType) { elType.className = `px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${typeBadgeClass(s.type)}`; elType.textContent = s.type; }
  if (elStatus) { elStatus.className = `inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${meta.badge}`; elStatus.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${meta.dot}"></span>${meta.label}`; }

  const elTitle = document.getElementById('drawerTitle');
  const elUrl = document.getElementById('drawerUrl');
  const elExternal = document.getElementById('drawerExternalLink');
  const elCopy = document.getElementById('drawerCopyBtn');
  if (elTitle) elTitle.textContent = s.name;
  if (elUrl) elUrl.textContent = s.url;
  if (elExternal) elExternal.href = s.url;
  if (elCopy) elCopy.onclick = () => copyUrl(s.url);

  const elPing = document.getElementById('drawerPingBtn');
  const elPause = document.getElementById('drawerPauseBtn');
  const elEdit = document.getElementById('drawerEditBtn');
  const elDel = document.getElementById('drawerDeleteBtn');
  const isPaused = s.status === 'paused';
  if (elPing) {
    elPing.disabled = isPaused;
    elPing.title = isPaused ? 'Resume monitoring to ping this service' : 'Ping this service now';
    elPing.setAttribute('aria-label', `Ping ${s.name} now`);
    elPing.onclick = () => pingSingleService(s.id);
  }
  if (elPause) {
    elPause.innerHTML = `<i data-lucide="${isPaused ? 'play' : 'pause'}" class="w-3.5 h-3.5"></i> ${isPaused ? 'Resume' : 'Pause'}`;
    elPause.setAttribute('aria-label', isPaused ? `Resume monitoring for ${s.name}` : `Pause monitoring for ${s.name}`);
    elPause.onclick = () => togglePauseService(s.id);
  }
  if (elEdit) {
    elEdit.setAttribute('aria-label', `Edit ${s.name}`);
    elEdit.onclick = () => openServiceModal(s.id);
  }
  if (elDel) {
    elDel.setAttribute('aria-label', `Delete ${s.name}`);
    elDel.onclick = () => deleteService(s.id);
  }

  const elExpected = document.getElementById('drawerExpectedStatus');
  const elInterval = document.getElementById('drawerInterval');
  const elTimeout = document.getElementById('drawerTimeout');
  const elUptime = document.getElementById('drawerUptime');
  if (elExpected) elExpected.textContent = s.expectedStatus || 200;
  if (elInterval) elInterval.textContent = `${s.interval || 30}s`;
  if (elTimeout) elTimeout.textContent = `${s.timeout || 5000}ms`;
  if (elUptime) elUptime.textContent = `${Number(s.uptime || 0).toFixed(2)}%`;

  const elTags = document.getElementById('drawerTags');
  const elNotes = document.getElementById('drawerNotes');
  if (elTags) elTags.innerHTML = (s.tags || []).map(t => `<span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-[11px] font-mono text-slate-600 dark:text-zinc-300">#${escapeHtml(t)}</span>`).join('');
  if (elNotes) elNotes.textContent = s.notes || 'No notes provided for this service.';

  renderSvgChart(s.pings || []);

  const logsBody = document.getElementById('drawerLogsBody');
  if (logsBody) {
    const recent = [...(s.pings || [])].reverse().slice(0, 10);
    if (!recent.length) {
      logsBody.innerHTML = `<tr><td colspan="4" class="px-3 py-6 text-center text-slate-400 dark:text-zinc-500 font-sans">No health checks recorded yet.</td></tr>`;
    } else {
      logsBody.innerHTML = recent.map(p => {
        const latency = Math.max(0, Number(p.latency) || 0);
        const code = Math.max(0, Number(p.code) || 0);
        const codeText = code > 0 ? String(code) : (p.failureType === 'timeout' ? 'TIMEOUT' : p.failureType === 'cors' ? 'CORS' : 'ERR');
        const codeColor = code > 0
          ? (p.status === 'operational' ? 'text-emerald-500' : p.status === 'degraded' ? 'text-amber-500' : 'text-rose-500')
          : (p.status === 'timeout' ? 'text-orange-500' : p.status === 'degraded' ? 'text-amber-500' : 'text-rose-500');
        return `
          <tr>
            <td class="px-3 py-2 text-slate-500 dark:text-zinc-400">${escapeHtml(p.time)}</td>
            <td class="px-3 py-2 ${codeColor} font-semibold">${escapeHtml(codeText)}</td>
            <td class="px-3 py-2">${latency === 0 ? '—' : `${latency}ms`}</td>
            <td class="px-3 py-2 text-slate-600 dark:text-zinc-300 font-sans">${escapeHtml(p.msg)}</td>
          </tr>
        `;
      }).join('');
    }
  }

  refreshIcons();
}

function chartPointTip(p) {
  const latency = Math.max(0, Number(p.latency) || 0);
  const code = Math.max(0, Number(p.code) || 0);
  const statusText = code > 0
    ? `HTTP ${code}`
    : (p.failureType === 'timeout' ? 'Timeout' : p.failureType === 'cors' ? 'CORS blocked' : (p.status || 'error'));
  return `${p.time || ''} · ${latency}ms (${statusText})`;
}

function attachChartHover() {
  const container = document.getElementById('svgChartContainer');
  if (!container) return;
  const setInfo = (text) => {
    const info = document.getElementById('chartHoverInfo');
    if (info) info.textContent = text;
  };
  container.addEventListener('mouseover', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (target) setInfo(target.getAttribute('data-tip') || 'Hover chart points');
  });
  container.addEventListener('mouseout', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (target) setInfo('Hover chart points');
  });
}

function renderSvgChart(pings) {
  const container = document.getElementById('svgChartContainer');
  const hoverInfo = document.getElementById('chartHoverInfo');
  if (!container) return;
  if (!Array.isArray(pings) || !pings.length) {
    container.innerHTML = `<div class="h-full flex items-center justify-center text-xs text-slate-400">No ping data</div>`;
    if (hoverInfo) hoverInfo.textContent = 'Hover chart points';
    return;
  }

  const w = 500;
  const h = 150;
  const padX = 12;
  const padY = 16;
  const latencies = pings.map(p => Math.max(0, Number(p.latency) || 0));
  const maxLat = Math.max(200, ...latencies);

  const pts = pings.map((p, i) => {
    const latency = latencies[i];
    const x = padX + (i / Math.max(1, pings.length - 1)) * (w - padX * 2);
    const y = h - padY - ((latency / maxLat) * (h - padY * 2));
    return { x, y, p, latency };
  });

  const linePath = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${h - padY} L ${pts[0].x.toFixed(1)} ${h - padY} Z`;

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="w-full h-full overflow-visible" role="img" aria-label="Response time for the last ${pings.length} health checks">
      <defs>
        <linearGradient id="latGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10b981" stop-opacity="0.32" />
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.0" />
        </linearGradient>
      </defs>
      <!-- Baseline grid lines -->
      <line x1="${padX}" y1="${padY}" x2="${w - padX}" y2="${padY}" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="3 3" />
      <line x1="${padX}" y1="${h / 2}" x2="${w - padX}" y2="${h / 2}" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="3 3" />
      <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="currentColor" stroke-opacity="0.12" />
      <path d="${areaPath}" fill="url(#latGrad)" />
      <path d="${linePath}" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      ${pts.map(pt => `
        <circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="4"
          class="fill-emerald-500 stroke-white dark:stroke-zinc-900 cursor-pointer transition-transform hover:scale-150"
          stroke-width="2"
          data-tip="${escapeHtml(chartPointTip(pt.p))}" />
      `).join('')}
    </svg>
  `;
  if (hoverInfo) hoverInfo.textContent = 'Hover chart points';
}

function openServiceModal(editId = null) {
  const modal = document.getElementById('serviceModal');
  const form = document.getElementById('serviceForm');
  form.reset();

  // Add-service keeps the built-in Web/Worker options only; remove any
  // temporary custom category option left over from a previous edit.
  const formType = document.getElementById('formType');
  formType.querySelectorAll('option[data-custom-type]').forEach((o) => o.remove());

  if (editId) {
    const s = services.find(x => x.id === editId);
    if (!s) return;
    document.getElementById('modalTitle').textContent = 'Edit Service';
    document.getElementById('formServiceId').value = s.id;
    document.getElementById('formName').value = s.name;
    if (Array.from(formType.options).every((o) => o.value !== s.type)) {
      const opt = document.createElement('option');
      opt.value = s.type;
      opt.textContent = humanizeType(s.type);
      opt.dataset.customType = 'true';
      formType.add(opt);
    }
    formType.value = s.type;
    document.getElementById('formUrl').value = s.url;
    document.getElementById('formExpectedStatus').value = s.expectedStatus || 200;
    document.getElementById('formInterval').value = s.interval || 30;
    document.getElementById('formTimeout').value = s.timeout || 5000;
    document.getElementById('formTags').value = (s.tags || []).join(', ');
    document.getElementById('formNotes').value = s.notes || '';
  } else {
    document.getElementById('modalTitle').textContent = 'Add New Service';
    document.getElementById('formServiceId').value = '';
    document.getElementById('formExpectedStatus').value = 200;
    document.getElementById('formInterval').value = 30;
    document.getElementById('formTimeout').value = 5000;
  }

  modal.classList.remove('hidden');
  modal.classList.add('flex');
  const nameInput = document.getElementById('formName');
  if (nameInput) nameInput.focus();
  refreshIcons();
}

function closeServiceModal() {
  const modal = document.getElementById('serviceModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

async function saveService(e) {
  e.preventDefault();
  const id = document.getElementById('formServiceId').value;
  const name = document.getElementById('formName').value.trim().slice(0, 80);
  const type = document.getElementById('formType').value || 'web';
  const rawUrl = document.getElementById('formUrl').value.trim();
  const expectedStatus = clampNumber(document.getElementById('formExpectedStatus').value, 100, 599, 200);
  const interval = clampNumber(document.getElementById('formInterval').value, 10, 3600, 30);
  const timeout = clampNumber(document.getElementById('formTimeout').value, 500, 30000, 5000);
  const tags = normalizeTags(document.getElementById('formTags').value);
  const notes = document.getElementById('formNotes').value.trim().slice(0, 500);

  let url = '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') url = u.href.slice(0, 2048);
  } catch {
    url = '';
  }
  if (!name || !url) {
    showToast('Invalid name or URL. Use an http:// or https:// endpoint.', 'error');
    return;
  }

  let target = null;
  if (id) {
    target = services.find(x => x.id === id) || null;
    if (!target) {
      showToast('Service not found — it may have been deleted.', 'error');
      closeServiceModal();
      return;
    }
    target.name = name;
    target.type = type;
    target.url = url;
    target.expectedStatus = expectedStatus;
    target.interval = interval;
    target.timeout = timeout;
    target.tags = tags;
    target.notes = notes;
    logActivity('info', `Updated ${name}`, `Endpoint: ${url}`);
    showToast(`Updated ${name}`, 'success');
  } else {
    const latency = 50 + Math.floor(Math.random() * 101);
    const history = generateHistory('operational', latency);
    target = {
      id: generateId(),
      name,
      type,
      url,
      expectedStatus,
      interval,
      timeout,
      slowThreshold: SLOW_LATENCY_MS,
      tags,
      notes,
      paused: false,
      status: 'operational',
      statusCode: expectedStatus,
      latency,
      failureType: null,
      message: 'Pending first check',
      lastChecked: new Date().toISOString(),
      uptime: +uptimeMean(history).toFixed(2),
      history,
      pings: generatePings(latency, 'operational')
    };
    services.unshift(target);
    logActivity('operational', `Added ${name}`, `New ${type.toUpperCase()} monitor started.`);
    showToast(`Added ${name}`, 'success');
  }

  saveData();
  closeServiceModal();
  renderAll();

  // Run a live check right away (paused services stay untouched) and refresh
  // once the result arrives.
  if (!target.paused) {
    const checked = await checkService(target);
    if (checked) refreshAfterCheck(target.id);
  }
  if (activeDrawerId === target.id) populateDrawer(target.id);
}

function copyServiceUrl(id) {
  const s = services.find(x => x.id === id);
  if (s) copyUrl(s.url);
}

async function copyUrl(url) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(url);
      showToast('URL copied to clipboard', 'success');
      return;
    }
  } catch {
    /* Clipboard API unavailable or denied — fall back to execCommand below. */
  }

  const ta = document.createElement('textarea');
  ta.value = url;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  try {
    ta.select();
    const ok = document.execCommand('copy');
    showToast(ok ? 'URL copied to clipboard' : 'Failed to copy URL', ok ? 'success' : 'error');
  } catch {
    showToast('Failed to copy URL', 'error');
  } finally {
    ta.remove();
  }
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const colors = type === 'success'
    ? 'border-emerald-500/30 bg-zinc-900 text-emerald-400'
    : type === 'error'
      ? 'border-rose-500/30 bg-zinc-900 text-rose-400'
      : type === 'warning'
        ? 'border-amber-500/30 bg-zinc-900 text-amber-400'
        : 'border-zinc-700 bg-zinc-900 text-zinc-100';
  const icon = type === 'success' ? 'check-circle-2' : type === 'error' ? 'alert-circle' : type === 'warning' ? 'alert-triangle' : 'info';

  while (container.children.length >= 5) container.firstElementChild.remove();

  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.className = `pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border ${colors} shadow-xl text-xs font-medium transition-all duration-200 translate-y-2 opacity-0`;
  el.innerHTML = `<i data-lucide="${icon}" class="w-4 h-4 shrink-0"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(el);
  refreshIcons();

  requestAnimationFrame(() => {
    el.classList.remove('translate-y-2', 'opacity-0');
  });

  setTimeout(() => {
    el.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    try {
      window.lucide.createIcons();
    } catch {
      return;
    }
    // Lucide copies data-lucide onto the generated <svg>; strip it so later
    // calls do not rebuild existing icons and detach live element references
    // (for example the spinning Ping All icon).
    document.querySelectorAll('svg[data-lucide]').forEach(svg => svg.removeAttribute('data-lucide'));
  }
}

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const modal = document.getElementById('serviceModal');
  const drawer = document.getElementById('detailDrawer');
  if (modal && !modal.classList.contains('hidden')) { closeServiceModal(); return; }
  if (drawer && !drawer.classList.contains('hidden')) closeDetailDrawer();
});

window.addEventListener('DOMContentLoaded', init);
