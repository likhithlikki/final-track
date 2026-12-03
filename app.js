import { FIREBASE_CONFIG, BACKEND_URL, SCHEMA } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getFirestore, collection, doc, query, where, orderBy, limit, onSnapshot, getDocs, getDoc, updateDoc, setDoc, deleteField, deleteDoc, Timestamp, runTransaction, writeBatch, startAfter } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

const $ = s => document.querySelector(s);
const K = { sel: 'at_sel', auto: 'at_auto', seen: 'at_notif_seen', theme: 'at_theme' };
const COLORS = ['#3b6df0', '#1fa98f', '#f0a020', '#e5484d', '#8e5bf0', '#8a94a6'];
const CATS = ['All', 'Birthdays', 'Holidays', 'Festivals', 'Meetings', 'Reminders', 'Other'];

/* ---------- state ---------- */
let fbApp = null, auth = null, db = null, user = null;
let signInRequestInFlight = false; // Prevent overlapping Google popup requests.
let registeredOwner = false, maxSharedUsers = 5;
let devices = {};            // deviceId -> device document (live)
let sel = 'all';             // 'all' or a deviceId
let store = {};              // deviceId -> { usage, screen, hourly, samples, rollup, hourlyDays }
let data = { appUsage: [], screen: [], device: [], calendar: [], summary: [], hourly: [] };
let cal = null, days = 7, tab = 'overview', charts = [], customStart = '', customEnd = '';
let ownerSettings = {}, settingsReady = false, scriptTimeZone = 'UTC', ownerTimeZone = '', settingsRules = [];
let exportSerial = 0, exportTables = new Map(), nGroupByApp = false, nPinWatch = true;
let calCat = 'All', calQ = '', calLimit = 150;
let notes = null, notesAt = 0, nMode = 'day', nDate = '', nApp = '', nConversation = '', nSort = 'time_desc', nQ = '', nLimit = 200;
let devRange = '24h', devBucket = 'auto';
let atRes = 'hour', atRange = '24h', atApp = '';
let ctl = '';                 // device the Remote tab controls
let activityRange = 'week', lastShareLink = '';
let liveNotes = {}, liveStatuses = {}, unsubs = [], deviceUnsubs = {}, auditUnsub = null;
// Temporary photo relay state. No thumbnails or full images are persisted in browser storage.
let photosAuthorized = false, photosPendingOpen = false, photosDeviceId = '', photoItems = new Map(), photoBatchUnsubs = [];
let photoDocPaths = new Set(), photoBatchRefs = [], photoFullUnsub = null, photoFullPath = '', photoCursor = null, photoBusy = false;

/* ---------- unified feature error handling ---------- */
const AT_DIAGNOSTICS_KEY = 'at_error_diagnostics_v1';
const atListenerWrappers = new WeakMap();
const atErrorDedupe = new Map();
function errorDescription(error) {
  const top = error || new Error('Unknown failure');
  let root = top, depth = 0;
  while (root && root.cause && depth++ < 5) root = root.cause;
  return {
    name: String(top.name || 'Error'), code: String(top.code || ''),
    message: String(top.message || top || 'Unknown failure'),
    cause: String((root && root.message) || top.message || top || 'Unknown failure'),
    stack: String(top.stack || '').slice(0, 6000)
  };
}
function readDiagnostics() {
  try { const rows = JSON.parse(localStorage.getItem(AT_DIAGNOSTICS_KEY) || '[]'); return Array.isArray(rows) ? rows : []; }
  catch (error) { console.warn('[ActivityTracker] readDiagnostics failed; local diagnostics may be unavailable:', error && error.message || error); return []; }
}
function reportFailure(feature, error, options = {}) {
  const detail = errorDescription(error);
  const record = {
    id: 'WEB-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 0xFFFFFF).toString(36),
    layer: 'website', feature: String(feature || 'unknown'), at: new Date().toISOString(),
    error: detail.name, code: detail.code, message: detail.message.slice(0, 700),
    cause: detail.cause.slice(0, 700), stack: detail.stack
  };
  try {
    const rows = readDiagnostics(); rows.unshift(record);
    localStorage.setItem(AT_DIAGNOSTICS_KEY, JSON.stringify(rows.slice(0, 40)));
  } catch (storageError) { console.warn('[ActivityTracker] Could not persist diagnostics:', storageError); }
  window.__ACTIVITY_TRACKER_LAST_FAILURE__ = record;
  console.error('[ActivityTracker failure]', record, error);
  const signature = record.feature + '|' + record.error + '|' + record.message;
  const last = atErrorDedupe.get(signature) || 0;
  if (options.notify !== false && Date.now() - last > 30000) {
    atErrorDedupe.set(signature, Date.now());
    try { toast(`${record.feature} failed: ${record.message}${record.cause !== record.message ? ' — cause: ' + record.cause : ''}`, 'error'); }
    catch (toastError) { console.warn('[ActivityTracker] Could not display failure toast:', toastError); }
  }
  return { ok: false, error: record };
}
function atCaptureListener(target, type, listener, capture) {
  let targetMap = atListenerWrappers.get(target);
  if (!targetMap) { targetMap = new Map(); atListenerWrappers.set(target, targetMap); }
  const key = String(type) + '|' + String(!!capture);
  let listenerMap = targetMap.get(key);
  if (!listenerMap) { listenerMap = new WeakMap(); targetMap.set(key, listenerMap); }
  let wrapped = listenerMap.get(listener);
  if (!wrapped) {
    const feature = `event:${type}:${target.id ? '#' + target.id : target.getAttribute?.('aria-label') || target.nodeName || (target === window ? 'window' : 'document')}`;
    wrapped = function (event) {
      const control = event && (event.currentTarget && 'disabled' in event.currentTarget ? event.currentTarget : event.target?.closest?.('button'));
      const wasDisabled = control && 'disabled' in control ? control.disabled : null;
      const restoreAfterFailure = () => { if (control && wasDisabled !== null) control.disabled = wasDisabled; };
      try {
        const result = typeof listener === 'function' ? listener.call(this, event) : listener.handleEvent.call(listener, event);
        if (result && typeof result.then === 'function') return result.catch(error => { reportFailure(feature, error); restoreAfterFailure(); return undefined; });
        return result;
      } catch (error) { reportFailure(feature, error); restoreAfterFailure(); return undefined; }
    };
    listenerMap.set(listener, wrapped);
  }
  return wrapped;
}
// Guard app-owned DOM events. Keep native listener identity/removal semantics intact.
(function installEventGuards() {
  const proto = EventTarget.prototype;
  const nativeAdd = proto.addEventListener, nativeRemove = proto.removeEventListener;
  proto.addEventListener = function (type, listener, options) {
    const appTarget = this === window || this === document || (typeof Element !== 'undefined' && this instanceof Element);
    if (!appTarget || !listener) return nativeAdd.call(this, type, listener, options);
    const capture = typeof options === 'boolean' ? options : !!(options && options.capture);
    return nativeAdd.call(this, type, atCaptureListener(this, type, listener, capture), options);
  };
  proto.removeEventListener = function (type, listener, options) {
    const appTarget = this === window || this === document || (typeof Element !== 'undefined' && this instanceof Element);
    if (!appTarget || !listener) return nativeRemove.call(this, type, listener, options);
    const capture = typeof options === 'boolean' ? options : !!(options && options.capture);
    const targetMap = atListenerWrappers.get(this);
    const listenerMap = targetMap && targetMap.get(String(type) + '|' + String(!!capture));
    return nativeRemove.call(this, type, listenerMap && listenerMap.get(listener) || listener, options);
  };
  window.onerror = (message, source, line, column, error) => {
    reportFailure('window.onerror', error || new Error(`${message} at ${source || 'unknown'}:${line || 0}:${column || 0}`));
    return true;
  };
  window.onunhandledrejection = event => {
    reportFailure('unhandled promise rejection', event.reason || new Error('Promise rejected without a reason'));
    event.preventDefault();
  };
})();
// Guard DOM0 onclick assignments as well as addEventListener handlers. This keeps promise rejections
// attached to a named element action and restores the original enabled state after a failed click.
(function installDom0Guards() {
  const properties = ['onclick', 'onchange', 'oninput', 'onsubmit', 'onload', 'onerror'];
  const prototypes = [typeof HTMLElement !== 'undefined' ? HTMLElement.prototype : null,
    typeof HTMLImageElement !== 'undefined' ? HTMLImageElement.prototype : null];
  const installed = new Set();
  properties.forEach(property => prototypes.forEach(startProto => {
    let proto = startProto, owner = null, descriptor = null;
    while (proto && !descriptor) {
      const current = Object.getOwnPropertyDescriptor(proto, property);
      if (current && current.get && current.set) { owner = proto; descriptor = current; break; }
      proto = Object.getPrototypeOf(proto);
    }
    if (!owner || !descriptor || !descriptor.configurable || installed.has(owner.constructor.name + ':' + property)) return;
    installed.add(owner.constructor.name + ':' + property);
    Object.defineProperty(owner, property, {
      configurable: descriptor.configurable, enumerable: descriptor.enumerable, get: descriptor.get,
      set(listener) {
        if (typeof listener !== 'function') return descriptor.set.call(this, listener);
        const element = this;
        const feature = `${property.slice(2)}:${element.id ? '#' + element.id : element.getAttribute?.('aria-label') || element.tagName || element.constructor?.name || 'element'}`;
        const wrapped = function (event) {
          const control = 'disabled' in element ? element : event?.target?.closest?.('button');
          const wasDisabled = control && 'disabled' in control ? control.disabled : null;
          const restoreAfterFailure = () => { if (control && wasDisabled !== null) control.disabled = wasDisabled; };
          try {
            const result = listener.call(this, event);
            if (result && typeof result.then === 'function') return result.catch(error => { reportFailure(feature, error); restoreAfterFailure(); return undefined; });
            return result;
          } catch (error) { reportFailure(feature, error); restoreAfterFailure(); return undefined; }
        };
        return descriptor.set.call(this, wrapped);
      }
    });
  }));
  if (!installed.size) console.warn('[ActivityTracker] DOM0 event guards unavailable; addEventListener guards remain active.');
})();
function onSnapshotGuarded(reference, next, errorCallback, featureLabel) {
  const feature = featureLabel || `Firestore onSnapshot:${reference?.path || 'unknown-reference'}`;
  try {
    return onSnapshot(reference, snapshot => {
      try {
        const result = next(snapshot);
        if (result && typeof result.then === 'function') result.catch(error => reportFailure(feature, error));
      } catch (error) { reportFailure(feature, error); }
    }, error => {
      reportFailure(feature, error, { notify: typeof errorCallback !== 'function' });
      if (typeof errorCallback === 'function') {
        try { errorCallback(error); } catch (callbackError) { reportFailure(feature + ':errorCallback', callbackError); }
      }
    });
  } catch (error) { reportFailure(feature + ':register', error); throw error; }
}

function diagnosticsPanelHtml() {
  const rows = readDiagnostics();
  const latest = rows.slice(0, 5).map(r => `<li><strong>${esc(r.feature)}</strong> · ${esc(r.message)}<small>${esc(r.at)}${r.cause && r.cause !== r.message ? ' · cause: ' + esc(r.cause) : ''}</small></li>`).join('');
  return panel(`<div class="settings-section"><h3>Function diagnostics</h3><p class="hint">Failures are captured with the feature, exception, root cause and stack trace. Export this log when reporting a bug.</p><p>${rows.length ? rows.length + ' recent browser failure(s) stored on this device.' : 'No browser failures have been recorded.'}</p><ul class="diagnostic-list">${latest || '<li>No errors recorded.</li>'}</ul><div class="actions"><button id="diag-export">Export diagnostics</button><button id="diag-clear">Clear diagnostics</button></div></div>`);
}
function bindDiagnosticsPanel() {
  const exportButton = $('#diag-export'), clearButton = $('#diag-clear');
  if (exportButton) exportButton.onclick = () => {
    const blob = new Blob([JSON.stringify(readDiagnostics(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = 'activity-tracker-diagnostics.json'; a.click(); URL.revokeObjectURL(url);
  };
  if (clearButton) clearButton.onclick = () => { try { localStorage.removeItem(AT_DIAGNOSTICS_KEY); } catch (e) { reportFailure('clear diagnostics', e); } settingsView(); };
}

/* ---------- helpers ---------- */
const z2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${z2(d.getMonth() + 1)}-${z2(d.getDate())}`;
const today = () => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ownerTimeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = type => parts.find(p => p.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
};
const cutoff = () => customStart || shiftDay(today(), -(days - 1));
const rangeEnd = () => customEnd || today();
const inRange = r => String(r.date || '') >= cutoff() && String(r.date || '') <= rangeEnd();
const n = v => Number(v) || 0;
const sum = (a, f) => a.reduce((t, r) => t + f(r), 0);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMin = m => { m = Math.round(m); return m >= 60 ? `${Math.floor(m / 60)}h ${z2(m % 60)}m` : `${m}m`; };
const fmtSec = s => fmtMin(s / 60);
const gb = mb => (n(mb) / 1024).toFixed(1) + ' GB';
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
const ts = r => n(r.timestamp);
const stamp = t => { const d = new Date(Number(t)); return `${z2(d.getMonth() + 1)}-${z2(d.getDate())} ${z2(d.getHours())}:${z2(d.getMinutes())}`; };
const clock = (t, secs) => { const d = new Date(Number(t)); return `${z2(d.getHours())}:${z2(d.getMinutes())}${secs ? ':' + z2(d.getSeconds()) : ''}`; };
const msg = t => { $('#msg').textContent = t || ''; };
function toast(text, type = 'info') { const region = $('#toast-region'); if (!region || !text) return; const el = document.createElement('div'); el.className = 'toast ' + type; el.setAttribute('role', type === 'error' ? 'alert' : 'status'); el.textContent = String(text); region.appendChild(el); setTimeout(() => el.remove(), 3200); }
function cellText(value) { const node = document.createElement('div'); node.innerHTML = String(value ?? ''); return node.textContent.trim().replace(/\s+/g, ' '); }
function registerExport(name, headers, rows) { const id = 'csv-' + (++exportSerial); exportTables.set(id, { name, headers: headers.map(cellText), rows: rows.map(r => r.map(cellText)) }); return id; }
function exportCsv(id) { const x = exportTables.get(id); if (!x) return; const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"'; const csv = [x.headers, ...x.rows].map(r => r.map(q).join(',')).join('\r\n'); const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = x.name; a.click(); URL.revokeObjectURL(url); toast('CSV exported.', 'success'); }
/** Calls the free Apps Script server (push, pairing, alerts). It verifies your Google sign-in token on every call. */
async function api(action, payload = {}) {
  if (!user || !auth) throw new Error('Sign in with your Google account to continue.');
  if (String(BACKEND_URL).startsWith('PASTE')) throw new Error('Set BACKEND_URL in website/config.js (see SETUP.md).');
  const send = async forceRefresh => {
    const token = await user.getIdToken(!!forceRefresh);
    const r = await fetch(BACKEND_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ ...payload, action, idToken: token }) });
    const j = await r.json();
    return { r, j };
  };
  let result = await send(false);
  // A stale Firebase session is refreshed and retried once. If it still fails, hide all data and return to login.
  if (!result.j.ok && result.j.error === 'unauthorized') result = await send(true);
  if (!result.j.ok) {
    const serverFailure = result.j.failure || null;
    const error = result.j.error || 'request failed';
    if (error === 'unauthorized') {
      stopAll(); showLogin('Your Google sign-in session expired. Sign in again to continue.');
      try { await signOut(auth); } catch (error) { reportFailure('signOut', error, { notify: false }); }
      throw new Error('Sign-in required.');
    }
    if (error === 'not_allowlisted') {
      stopAll(); showLogin('This Google account is not in the owner allowlist configured in Apps Script.');
      throw new Error('Google account is not authorized for this dashboard.');
    }
    const detail = serverFailure ? `${serverFailure.function || action}: ${serverFailure.message || error}${serverFailure.cause && serverFailure.cause !== serverFailure.message ? ' (cause: ' + serverFailure.cause + ')' : ''}${serverFailure.traceId ? ' [trace ' + serverFailure.traceId + ']' : ''}` : error;
    const failure = new Error(detail); failure.code = serverFailure && serverFailure.code; failure.serverFailure = serverFailure;
    throw failure;
  }
  return result.j;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store_ = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch (e) { reportFailure('localStorage.get', e, { notify: false }); return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { reportFailure('localStorage.set', e, { notify: false }); } }
};
const ago = t => { if (!t) return 'never'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
const devName = id => (devices[id] && devices[id].name) || 'Phone';
const multi = () => Object.keys(devices).length > 1;
const scope = () => (sel === 'all' ? Object.keys(devices) : (devices[sel] ? [sel] : []));
const primary = () => (sel !== 'all' && devices[sel] ? sel : Object.keys(devices)[0]);
const isFrozen = d => !!d && d.state === 'frozen' && (!d.frozenUntil || d.frozenUntil > Date.now());
function devStatus(d) {
  if (isFrozen(d)) return { k: 'frozen', t: d.frozenUntil ? 'Frozen until ' + new Date(d.frozenUntil).toLocaleString() : 'Frozen until resumed in the app' };
  const age = Date.now() - (d.lastSeen || 0);
  if (!d.lastSeen) return { k: 'off', t: 'No data yet' };
  if (age < 150000) return { k: 'live', t: 'Live' };
  if (age < 25 * 60000) return { k: 'on', t: 'Online · ' + ago(d.lastSeen) };
  return { k: 'off', t: 'Offline · last seen ' + ago(d.lastSeen) };
}
function powerModeLabel(value) { return value === 'ultra' ? 'Ultra Saver' : value === 'saver' ? 'Battery Saver' : 'Normal'; }
function renderStatusStrip() {
  const el = $('#status-strip'); if (!el) return;
  const id = primary(), d = id ? devices[id] : null;
  const power = $('#power-mode'), powerMeta = $('#power-mode-meta');
  if (!d) {
    el.className = 'status-strip'; el.innerHTML = '<span class="status-dot"></span><span>No phone selected</span>';
    if (power) { power.value = 'normal'; power.disabled = true; }
    if (powerMeta) powerMeta.textContent = '';
    return;
  }
  const pm = powerModeData(d), pmValue = POWER_MODES.includes(pm.mode) ? pm.mode : 'normal';
  if (power) { power.disabled = false; power.value = pmValue; }
  const powerBy = String(pm.by || '').startsWith('phone:') ? 'this phone' : String(pm.by || '').replace(/^web:/, '') || 'the dashboard';
  if (powerMeta) {
    const rev = Number(pm.rev) || 0;
    const delivery = d.powerModeDelivery && Number(d.powerModeDelivery.rev) === rev ? Number(d.powerModeDelivery.at) || 0 : 0;
    const applied = d.powerModeApplied && Number(d.powerModeApplied.rev) === rev ? Number(d.powerModeApplied.at) || 0 : 0;
    const dashboardChange = String(pm.by || '').startsWith('web:');
    const when = value => value ? new Date(value).toLocaleTimeString() : 'pending';
    const deliveredText = delivery ? when(delivery) : dashboardChange ? 'pending' : 'not needed (phone change)';
    const appliedText = applied ? when(applied) : dashboardChange ? 'pending' : when(Number(pm.at) || 0);
    powerMeta.innerHTML = `Power mode: ${esc(powerModeLabel(pmValue))} · rev ${rev} · Saved ${esc(when(Number(pm.at) || 0))} · FCM accepted ${esc(deliveredText)} · Applied ${esc(appliedText)} · by ${esc(powerBy)}`;
  }
  const last = d.last || {}, st = devStatus(d), ageMin = d.lastSeen ? (Date.now() - d.lastSeen) / 60000 : Infinity;
  const threshold = Math.max(1, Number((d.alerts || {}).offlineMin) || 120);
  const cls = ageMin > threshold * 3 ? 'stalled' : ageMin > threshold ? 'late' : (st.k === 'live' ? 'live' : '');
  const network = String(last.network || 'network unknown').toUpperCase();
  const networkLabel = network === 'MOBILE' ? 'mobile data' : network === 'WIFI' ? 'Wi-Fi' : network === 'NONE' ? 'no network' : network.toLowerCase();
  const state = isFrozen(d) ? 'Idle · frozen' : st.k === 'live' ? 'Live' : st.k === 'on' ? 'Idle' : 'Offline';
  el.className = 'status-strip ' + cls;
  el.innerHTML = '<span class="status-dot"></span><span><b>' + esc(d.name || 'Phone') + '</b> · Last seen ' + esc(ago(d.lastSeen)) + ' · battery ' + esc(last.batteryPct === undefined ? '—' : n(last.batteryPct) + '%') + ' · ' + esc(networkLabel) + ' · ' + esc(state) + (ageMin > threshold ? ' · silent beyond alert threshold' : '') + '</span>';
}
function trendText(current, previous) {
  if (!(previous > 0)) return '<span class="trend neutral">No yesterday baseline</span>';
  const pct = (current - previous) / previous * 100;
  const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '—';
  return `<span class="trend neutral">${arrow} ${Math.abs(pct).toFixed(0)}% vs yesterday</span>`;
}

const card = (l, v, s = '') => `<div class="card"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
const panel = h => `<div class="panel">${h}</div>`;
const box = (id, title) => panel(`<h3>${title}</h3><div class="chartbox"><canvas id="${id}"></canvas></div>`);
const table = (head, rows, filename = 'activity-export.csv') => rows.length
  ? (() => { const id = registerExport(filename, head, rows); return `<div class="table-tools"><button data-export-table="${id}">Export CSV</button></div><div class="tw"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`; })()
  : '<p class="empty">No data is available for this selection yet.</p>';
const empty = t => panel(`<p class="empty">${t}</p>`);
const sel_ = (id, opts, cur, disabled = false) => `<select id="${id}"${disabled ? ' disabled aria-disabled="true"' : ''}>` + opts.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`).join('') + '</select>';

function chart(id, type, labels, datasets, options = {}) {
  const el = $('#' + id);
  if (!el || !window.Chart) return;
  charts.push(new Chart(el, { type, data: { labels, datasets }, options: { responsive: true, maintainAspectRatio: false, ...options } }));
}
function setView(html) { charts.forEach(c => c.destroy()); charts = []; $('#view').innerHTML = html; }

/* rows of the device (battery) samples for one phone, oldest first */
const devRows = id => data.device.filter(r => r.deviceId === (id || primary())).sort((a, b) => ts(a) - ts(b));
const latestDevice = () => { const id = primary(); const d = devices[id]; const rows = devRows(id); const r = rows[rows.length - 1]; return r || (d && d.last ? { ...d.last, deviceId: id } : null); };
/* ---------- charge / discharge rate ---------- */
// Prefers the phone's live current (mA); falls back to the % trend over the current charging state.
function rateInfo() {
  const rows = devRows();
  if (!rows.length) return null;
  const last = rows[rows.length - 1], chg = n(last.charging) === 1, lvl = n(last.batteryPct);
  if (chg && lvl >= 100) return { label: 'Full', text: 'Fully charged' };
  const run = [];
  for (let i = rows.length - 1; i >= 0 && (n(rows[i].charging) === 1) === chg; i--) run.unshift(rows[i]);
  let pph = null;                                   // percent per hour
  const dh = (ts(run[run.length - 1]) - ts(run[0])) / 3.6e6;
  if (run.length > 1 && dh >= 0.05) pph = Math.abs(lvl - n(run[0].batteryPct)) / dh;
  const ma = n(last.currentMa);
  let label;
  if (ma > 0) label = chg ? (ma < 1000 ? 'Slow' : ma < 2500 ? 'Medium' : 'Fast') : (ma < 300 ? 'Slow' : ma < 800 ? 'Medium' : 'Fast');
  else if (pph !== null) label = chg ? (pph < 15 ? 'Slow' : pph < 40 ? 'Medium' : 'Fast') : (pph < 5 ? 'Slow' : pph < 12 ? 'Medium' : 'Fast');
  else return { label: '—', text: 'Collecting data…' };
  const hrs = pph > 0 ? (chg ? (100 - lvl) / pph : lvl / pph) : null;
  const eta = hrs === null ? '' : ` · ${chg ? 'full' : 'empty'} in ~${fmtMin(hrs * 60)}`;
  const detail = [ma > 0 ? ma + ' mA' : '', pph !== null ? pph.toFixed(1) + ' %/h' : ''].filter(Boolean).join(' · ');
  return { label: (chg ? 'Charging: ' : 'Discharging: ') + label, text: detail + eta };
}
const rateCard = () => { const ri = rateInfo(); return card('Power rate', ri ? ri.label : '—', ri ? ri.text : ''); };


/* ---------- views ---------- */
function appsView() {
  const rows = data.appUsage.filter(inRange);
  if (!rows.length) return setView(empty('No app usage yet. In the Android app, grant usage access and tap Sync now.'));
  const agg = {};
  rows.forEach(r => {
    const a = agg[r.package] ||= { name: r.appName || r.package, sec: 0, launches: 0 };
    a.sec += n(r.usageSec); a.launches += n(r.launches);
  });
  const list = Object.entries(agg).map(([p, a]) => ({ p, ...a })).sort((a, b) => b.sec - a.sec);
  const total = sum(list, a => a.sec), top = list.slice(0, 10), top5 = list.slice(0, 5);
  const dates = [...new Set(rows.map(r => r.date))].sort();
  const tot = dates.map(d => sum(rows.filter(r => r.date === d), r => n(r.usageSec)));
  const dayRows = dates.map((d, i) => {
    const delta = i ? tot[i] - tot[i - 1] : null;
    return [d, fmtSec(tot[i]), delta === null ? '—' : (delta >= 0 ? '+' : '−') + fmtSec(Math.abs(delta))];
  }).reverse();

  setView(
    '<div id="attl"></div>' + box('c1', 'Top apps (minutes)') +
    box('c2', 'Daily comparison, top 5 apps (minutes)') +
    panel('<h3>Daily totals</h3>' + table(['Date', 'Total usage', 'Change vs previous day'], dayRows)) +
    panel('<h3>All apps</h3>' + table(['App', 'Usage time', 'Launches', 'Share'],
      list.map(a => [esc(a.name), fmtSec(a.sec), a.launches, (a.sec / total * 100).toFixed(1) + '%']))));
  chart('c1', 'bar', top.map(a => a.name), [{ label: 'Minutes', data: top.map(a => Math.round(a.sec / 60)), backgroundColor: COLORS[0] }],
    { indexAxis: 'y', plugins: { legend: { display: false } } });
  chart('c2', 'bar', dates, top5.map((a, i) => ({
    label: a.name, backgroundColor: COLORS[i],
    data: dates.map(d => Math.round(sum(rows.filter(r => r.date === d && r.package === a.p), r => n(r.usageSec)) / 60))
  })), { scales: { x: { stacked: true }, y: { stacked: true } } });
  drawTimeline();
}

function screenView() {
  const rows = data.screen.filter(inRange).sort(byDate);
  if (!rows.length) return setView(empty('No screen data yet. In the Android app, grant usage access and tap Sync now.'));
  setView(
    box('c1', 'Screen time (minutes) and unlocks') +
    panel('<h3>Daily detail</h3>' + table(
      ['Date', 'Screen time', 'Unlocks', 'First activity', 'Last activity', 'Overnight inactive gap'],
      rows.slice().reverse().map(r => [r.date, fmtSec(n(r.screenSec)), n(r.unlocks), r.firstActivity || '—', r.lastActivity || '—',
        n(r.sleepGapMin) > 0 ? `${String(r.sleepGapStart).slice(11)} to ${String(r.sleepGapEnd).slice(11)} (${fmtMin(n(r.sleepGapMin))})` : '—']))) );
  chart('c1', 'bar', rows.map(r => r.date), [
    { label: 'Screen time (min)', data: rows.map(r => Math.round(n(r.screenSec) / 60)), backgroundColor: COLORS[0], yAxisID: 'y' },
    { type: 'line', label: 'Unlocks', data: rows.map(r => n(r.unlocks)), borderColor: COLORS[2], backgroundColor: COLORS[2], yAxisID: 'y1' }],
    { scales: { y: { beginAtZero: true }, y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false } } } });
}


/* ---------- calendar: tabs per category, search, month grouping ---------- */
async function loadCal() {
  try {
    const seen = new Set(); cal = [];
    for (const id of scope()) {
      const s = await getDocs(collection(db, 'devices', id, 'calendar'));
      s.forEach(d => { const e = d.data(), k = [e.title, e.date, e.startTime, e.endTime, e.calendar].join('|'); if (!seen.has(k)) { seen.add(k); cal.push({ ...e, deviceId: id }); } });
    }
  } catch (e) { reportFailure('loadCal', e, { notify: false }); msg('Could not load calendar: ' + e.message); cal = cal || []; }
}
function calView() {
  if (!cal) { setView('<div class="cards"><div class="skeleton"></div><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>')); loadCal().then(() => { if (tab === 'calendar') render(); }); return; }
  setView(panel('<div class="subtabs" id="ctabs"></div>' +
    `<input id="csearch" type="search" placeholder="Search title, place, calendar, notes" value="${esc(calQ)}">`) + '<div id="clist"></div>');
  drawCal();
  $('#csearch').addEventListener('input', e => { calQ = e.target.value; calLimit = 150; drawCal(); });
  $('#ctabs').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    calCat = b.dataset.c; calLimit = 150; drawCal();
  });
  $('#clist').addEventListener('click', e => { if (e.target.id === 'more') { calLimit += 150; drawCal(); } });
}
function drawCal() {
  const counts = {};
  cal.forEach(e => { counts[e.category] = (counts[e.category] || 0) + 1; });
  $('#ctabs').innerHTML = CATS.map(c =>
    `<button data-c="${c}" class="${c === calCat ? 'on' : ''}">${c}<span class="badge"> ${c === 'All' ? cal.length : (counts[c] || 0)}</span></button>`).join('');
  const q = calQ.trim().toLowerCase(), t0 = today();
  const key = e => e.date + (n(e.allDay) ? '00:00' : e.startTime);
  const list = cal.filter(e => (calCat === 'All' || e.category === calCat) &&
    (!q || (e.title + ' ' + e.location + ' ' + e.calendar + ' ' + e.description).toLowerCase().includes(q)));
  const up = list.filter(e => e.date >= t0).sort((a, b) => key(a).localeCompare(key(b)));
  const past = list.filter(e => e.date < t0).sort((a, b) => key(b).localeCompare(key(a)));
  const ordered = up.concat(past);
  if (!ordered.length) { $('#clist').innerHTML = empty('No events here. (Calendar access must be granted in the Android app.)'); return; }

  let html = '', lastMonth = '', lastGroup = '';
  ordered.slice(0, calLimit).forEach(e => {
    const grp = e.date >= t0 ? 'Upcoming' : 'Past', month = e.date.slice(0, 7);
    if (grp !== lastGroup) { html += `<div class="group">${grp}</div>`; lastGroup = grp; lastMonth = ''; }
    if (month !== lastMonth) {
      html += `<div class="month">${new Date(month + '-01T00:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</div>`;
      lastMonth = month;
    }
    const dt = new Date(e.date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const multi = e.endDate && e.endDate > e.date ? ' → ' + e.endDate.slice(5) : '';
    const meta = [n(e.allDay) ? 'All day' : `${e.startTime}–${e.endTime}`, e.location, e.calendar,
      n(e.attendees) > 1 ? n(e.attendees) + ' attendees' : '', e.recurring ? 'repeats' : ''].filter(Boolean).map(esc).join(' · ');
    const more = [e.description && 'Notes: ' + e.description, e.organizer && 'Organizer: ' + e.organizer,
      e.status && 'Status: ' + e.status, e.availability && 'Shown as: ' + e.availability, e.account && 'Account: ' + e.account]
      .filter(Boolean).map(esc).join('<br>');
    html += `<div class="ev"><div class="d">${esc(dt + multi)}</div><div><div class="t">${esc(e.title)}` +
      `<span class="chip c-${esc(e.category)}">${esc(e.category)}</span></div><div class="m">${meta}</div>` +
      (more ? `<details><summary>Details</summary>${more}</details>` : '') + `</div></div>`;
  });
  if (ordered.length > calLimit) html += `<button id="more" class="more">Show more (${ordered.length - calLimit} left)</button>`;
  $('#clist').innerHTML = panel(html);
}


/* ---------- notifications: by day or last 7 days, sort by time / date / app, filter by app ---------- */
async function loadNotes() {
  try {
    const out = [], from = Date.now() - 7 * 864e5;
    for (const id of scope()) {
      const s = await getDocs(query(collection(db, 'devices', id, 'notifications'), where('timestamp', '>=', from), orderBy('timestamp', 'desc'), limit(2000)));
      s.forEach(d => out.push({ ...d.data(), deviceId: id }));
    }
    notes = out; notesAt = Date.now();
  } catch (e) { reportFailure('loadNotes', e, { notify: false }); msg('Could not load notifications: ' + e.message); notes = notes || []; }
}
function shiftDay(s, k) { const [y, m, d] = String(s).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10); }
function notesView() {
  if (!nDate) nDate = today();
  if (!notes) { setView('<div class="cards"><div class="skeleton"></div><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>')); loadNotes().then(() => { if (tab === 'notifications') render(); }); return; }
  const sel = (id, opts, cur) => `<select id="${id}">` + opts.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('') + '</select>';
  setView(panel('<div class="nbar">' +
    sel('nmode', [['day', 'One day'], ['week', 'Last 7 days']], nMode) +
    '<button id="nprev" title="Previous day">‹</button>' +
    `<input type="date" id="ndate" value="${nDate}" max="${today()}">` +
    '<button id="nnext" title="Next day">›</button><button id="ntoday">Today</button>' +
    sel('nsort', [['time_desc', 'Sort: newest first'], ['time_asc', 'Sort: oldest first'], ['date', 'Sort: date, then time'],
      ['app', 'Sort: app name A–Z'], ['appcount', 'Sort: busiest app first']], nSort) +
    '<select id="napp" aria-label="Filter by app"></select>' +
    sel('nconversation', [['', 'All people / groups']], nConversation) + '</div>' +
    `<input id="nsearch" type="search" placeholder="Search app, title or text" value="${esc(nQ)}">` +
    `<label class="sw group-toggle"><input type="checkbox" id="ngroup" ${nGroupByApp ? 'checked' : ''}><span class="knob"></span><span>Group by app</span></label>` +
    '<p class="hint">Choose an app, then use the Person / group filter to show only notifications from one observed sender or conversation. Group by app changes visual grouping only.</p>' +
    `<label class="sw group-toggle"><input type="checkbox" id="npinwatch" ${nPinWatch ? 'checked' : ''}><span class="knob"></span><span>Pin watched matches at top</span></label>` +
    '<div class="subtabs" id="nchips"></div>') + '<div id="nlist"></div>');
  const redraw = () => { nLimit = 200; drawNotes(); };
  $('#nmode').onchange = e => { nMode = e.target.value; redraw(); };
  $('#ndate').onchange = e => { nDate = e.target.value || today(); nMode = 'day'; $('#nmode').value = 'day'; redraw(); };
  $('#nprev').onclick = () => { nDate = shiftDay(nDate, -1); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#nnext').onclick = () => { if (nDate < today()) nDate = shiftDay(nDate, 1); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#ntoday').onclick = () => { nDate = today(); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#nsort').onchange = e => { nSort = e.target.value; redraw(); };
  $('#napp').onchange = e => { nApp = e.target.value; nConversation = ''; redraw(); };
  $('#nconversation').onchange = e => { nConversation = e.target.value; redraw(); };
  $('#nsearch').oninput = e => { nQ = e.target.value; redraw(); };
  $('#ngroup').onchange = e => { nGroupByApp = e.target.checked; redraw(); };
  $('#npinwatch').onchange = e => { nPinWatch = e.target.checked; redraw(); };
  $('#nchips').onclick = e => { const b = e.target.closest('button'); if (b) { nApp = b.dataset.a; nConversation = ''; redraw(); } };
  $('#nlist').onclick = e => { if (e.target.id === 'nmore') { nLimit += 200; drawNotes(); } };
  drawNotes();
  if (Date.now() - notesAt > 30000) loadNotes().then(() => { if (tab === 'notifications' && $('#nlist')) drawNotes(); });
}
function drawNotes() {
  const t0 = today(), from = shiftDay(t0, -6);
  const inScope = notes.filter(r => nMode === 'day' ? r.date === nDate : (r.date >= from && r.date <= t0));
  const counts = {};
  inScope.forEach(r => { const k = r.appName || r.package; counts[k] = (counts[k] || 0) + 1; });
  if (nApp && !counts[nApp]) nApp = '';
  const apps = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  $('#napp').innerHTML = `<option value="">All apps (${inScope.length})</option>` +
    apps.slice().sort((a, b) => a.localeCompare(b)).map(a => `<option value="${esc(a)}"${a === nApp ? ' selected' : ''}>${esc(a)} (${counts[a]})</option>`).join('');
  $('#nchips').innerHTML = `<button data-a=""${nApp === '' ? ' class="on"' : ''}>All <span class="badge">${inScope.length}</span></button>` +
    apps.slice(0, 12).map(a => `<button data-a="${esc(a)}"${a === nApp ? ' class="on"' : ''}>${esc(a)} <span class="badge">${counts[a]}</span></button>`).join('');

  const appRows = inScope.filter(r => !nApp || (r.appName || r.package) === nApp);
  const personBuckets = new Map();
  appRows.forEach(r => {
    const key = String(r.conversationKey || '').trim();
    if (!key) return;
    const appName = r.appName || r.package || 'App';
    const prefix = String(r.package || '') + '|';
    const identity = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    const person = String(r.conversationTitle || '').trim() || identity || String(r.title || '').trim() || 'Conversation';
    const shown = nApp ? person : `${appName} · ${person}`;
    const current = personBuckets.get(key) || { label: shown, count: 0 };
    current.count++;
    personBuckets.set(key, current);
  });
  if (nConversation && !personBuckets.has(nConversation)) nConversation = '';
  const conversationSelect = $('#nconversation');
  if (conversationSelect) {
    conversationSelect.innerHTML = '<option value="">All people / groups (' + appRows.length + ')</option>' +
      [...personBuckets.entries()].sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label))
        .map(([key, row]) => `<option value="${esc(key)}"${key === nConversation ? ' selected' : ''}>${esc(row.label)} (${row.count})</option>`).join('');
  }
  const q = nQ.trim().toLowerCase();
  const list = appRows.filter(r => (!nConversation || String(r.conversationKey || '') === nConversation) &&
    (!q || (String(r.appName || r.package) + ' ' + String(r.conversationTitle || '') + ' ' + String(r.title) + ' ' + String(r.text)).toLowerCase().includes(q)));
  const tsv = r => n(r.timestamp), app = r => r.appName || r.package;
  list.sort((a, b) => (nPinWatch ? Number((b.watchMatchCount || (b.watchRuleIds || []).length) > 0) - Number((a.watchMatchCount || (a.watchRuleIds || []).length) > 0) : 0) || ({
    time_desc: (a, b) => tsv(b) - tsv(a),
    time_asc: (a, b) => tsv(a) - tsv(b),
    date: (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : tsv(a) - tsv(b)),
    app: (a, b) => app(a).localeCompare(app(b)) || tsv(b) - tsv(a),
    appcount: (a, b) => counts[app(b)] - counts[app(a)] || app(a).localeCompare(app(b)) || tsv(b) - tsv(a)
  }[nSort])(a, b));
  if (!list.length) { $('#nlist').innerHTML = empty(appRows.length || inScope.length ? 'No notifications match the selected app, person/group or search filter.' : 'No notifications captured yet — turn on notification capture and Notification access in the phone app’s Settings.'); return; }
  const mark = value => { const raw = String(value || ''); if (!q) return esc(raw); const safe = esc(raw), needle = esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return safe.replace(new RegExp('(' + needle + ')', 'ig'), '<mark>$1</mark>'); };
  const visibleList = list.slice(0, nLimit);
  const exportHeaders = [];
  if (nMode === 'week' || nGroupByApp) exportHeaders.push('Date');
  exportHeaders.push('Time', 'App', 'Category', 'Title', 'Text');
  if (multi()) exportHeaders.push('Phone');
  const exportRows = visibleList.map(r => {
    const row = [];
    if (nMode === 'week' || nGroupByApp) row.push(r.date);
    row.push(r.time, app(r), r.category || '', r.title || '', r.text || '');
    if (multi()) row.push(devName(r.deviceId));
    return row;
  });
  const exportId = registerExport('notifications.csv', exportHeaders, exportRows);
  let html = `<div class="table-tools"><button data-export-table="${exportId}">Export CSV</button></div>`, lastHead = '';
  let lastApp = '';
  visibleList.forEach(r => {
    let head = '';
    if (nGroupByApp) head = app(r);
    else if (nSort === 'app' || nSort === 'appcount') head = `${app(r)} (${counts[app(r)]})`;
    else if (nMode === 'week' || nSort === 'date') head = new Date(r.date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
    else head = String(r.time).slice(0, 2) + ':00';
    if (head !== lastHead) { html += `<div class="month">${esc(head)}</div>`; lastHead = head; }
    const when = String(r.time).slice(0, 5) + ((nMode === 'week' || nGroupByApp) ? ' · ' + String(r.date).slice(5) : '');
    const watched = Number(r.watchMatchCount || (r.watchRuleIds || []).length) > 0;
    html += `<div class="nrow${watched ? ' watched' : ''}"><div class="d">${esc(when)}</div><div><div class="a">${mark(app(r))}` +
      (watched ? '<span class="watch-match-badge">★ Watchlist match</span>' : '') +
      (r.category ? `<span class="chip">${esc(r.category)}</span>` : '') + (multi() ? `<span class="chip">${esc(devName(r.deviceId))}</span>` : '') + '</div>' +
      (r.title ? `<div>${mark(r.title)}</div>` : '') + (r.text ? `<div class="m x">${mark(r.text)}</div>` : '') + '</div></div>';
  });
  if (list.length > nLimit) html += `<button id="nmore" class="more">Show more (${list.length - nLimit} left)</button>`;
  $('#nlist').innerHTML = panel(html);
}


/* ---------- insights: battery thresholds, charge/discharge time, top apps over the selected range ---------- */
function insightsView() {
  const rows = devRows().filter(inRange);
  if (rows.length < 2) { setView(empty('Not enough battery history yet for this range. Try a longer range or wait for more syncs.')); return; }
  const thresholds = [10, 5, 1];
  const below = {}; thresholds.forEach(t => below[t] = { crossings: 0, ms: 0 });
  let above90 = 0, chargeSessions = 0, dischargeSessions = 0, chargeMs = 0, dischargeMs = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i], dt = ts(b) - ts(a);
    if (dt <= 0 || dt > 3_600_000) continue;                 // ignore gaps over an hour (phone was off/offline)
    const pa = n(a.batteryPct), pb = n(b.batteryPct);
    thresholds.forEach(t => { if (pa >= t && pb < t) below[t].crossings++; if (pb < t) below[t].ms += dt; });
    if (pa < 90 && pb >= 90) above90++;
    const ca = n(a.charging) === 1, cb = n(b.charging) === 1;
    if (cb) chargeMs += dt; else dischargeMs += dt;
    if (!ca && cb) chargeSessions++;
    if (ca && !cb) dischargeSessions++;
  }
  const apps1 = data.appUsage.filter(inRange);
  const byApp = {};
  apps1.forEach(r => { const k = r.appName || r.package; byApp[k] = (byApp[k] || 0) + n(r.usageSec); });
  const topApps = Object.entries(byApp).sort((a, b) => b[1] - a[1]).slice(0, 8);

  setView(
    `<div class="cards">${rateCard()}` +
    card('Charging time', fmtMin(chargeMs / 60000), `${chargeSessions} session${chargeSessions === 1 ? '' : 's'}`) +
    card('Discharging time', fmtMin(dischargeMs / 60000), `${dischargeSessions} session${dischargeSessions === 1 ? '' : 's'}`) +
    thresholds.map(t => card(`Below ${t}%`, below[t].crossings + ' time' + (below[t].crossings === 1 ? '' : 's'), fmtMin(below[t].ms / 60000) + ' total')).join('') +
    card('Reached 90%+', above90 + ' time' + (above90 === 1 ? '' : 's')) +
    `</div>` +
    box('c1', 'Battery % over time (crossings marked)') +
    panel('<h3>Most-used apps in this range</h3>' + (topApps.length
      ? topApps.map(([name, sec]) => `<div class="kv"><span>${esc(name)}</span><b>${fmtSec(sec)}</b></div>`).join('')
      : '<p class="empty">No app-usage data in this range.</p>')) +
    panel('<h3>About battery-per-app</h3><p class="hint">Android does not let regular apps read how many mAh each app actually drew — that number is only available to the system. ' +
      'This page instead shows how long each app was on screen (above) and your phone\'s overall charge/discharge pattern. If you want true per-app battery stats, some advanced users grant the ' +
      '<code>android.permission.BATTERY_STATS</code> permission once over USB with <code>adb shell pm grant com.example.activitytracker android.permission.BATTERY_STATS</code>, then read it from ' +
      '<code>dumpsys batterystats</code> on the phone — this is not wired into the app yet and behaves inconsistently across phone brands.</p>'));
  const labels = rows.map(r => stamp(ts(r)));
  chart('c1', 'line', labels, [{ label: 'Battery %', data: rows.map(r => n(r.batteryPct)), borderColor: COLORS[1], pointRadius: 2, tension: .2 }],
    { plugins: { legend: { display: false } }, scales: { y: { min: 0, max: 100 } } });
}


const noPhones = () => registeredOwner
  ? panel('<h3>No devices yet</h3><p class="hint">Registered owners automatically see every device. Open Activity Tracker on an Android phone once so it can register its device record.</p>')
  : panel('<h3>No shared phones yet</h3><p class="hint">Open the Android app, tap <b>Grant temporary access (QR / PIN)</b>, then scan its QR code above or choose <b>Pair with PIN</b>.</p>');

function renderBanner() {
  const el = $('#banner'); if (el) {
    const frozen = scope().map(id => devices[id]).filter(isFrozen);
    el.innerHTML = frozen.map(d => `<div class="note frozen">❄ <b>${esc(d.name)}</b> is frozen. ${esc(devStatus(d).t)}. Nothing new is collected and remote control is off until it is resumed in the phone app` +
      (d.frozenUntil ? ' (or the timer ends).' : '.') + ' When it resumes, usage from the frozen period is filled in automatically.</div>').join('');
  }
  const live = $('#live-status-banner'); if (!live) return;
  const id = primary(), row = id ? liveStatuses[id] : null;
  if (!row || !row.state) { live.hidden = true; live.textContent = ''; return; }
  const at = Number(row.updatedAt || row.since || 0), stale = !at || Date.now() - at > 10 * 60_000;
  const labels = { walking: 'Walking', running: 'Running', cycling: 'Cycling', in_vehicle: 'In vehicle', driving: 'In vehicle', still: 'Still', chatting: 'Chatting', sleeping: 'Sleeping', charging: 'Charging', idle: 'Still' };
  const state = labels[row.state] || String(row.state).replace(/_/g, ' ');
  const ev = row.lastEvent || {};
  const notification = row.lastNotification || {};
  const notificationAt = Number(notification.at || 0);
  const flash = notificationAt > 0 && Date.now() - notificationAt < 60_000;
  const events = Array.isArray(row.events) ? row.events.slice(-10).reverse() : [];
  const eventHtml = events.length ? `<details class="live-status-timeline"><summary>Recent timeline (${events.length})</summary><ol>${events.map(item => {
    const time = Number(item.at || 0), label = labels[item.state] || String(item.state || 'Activity').replace(/_/g, ' ');
    return `<li><time>${esc(time ? new Date(time).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '—')}</time><span>${esc(label)}</span>${item.app ? `<small>${esc(item.app)}</small>` : ''}</li>`;
  }).join('')}</ol></details>` : '';
  const collapsed = store_.get('live_status_collapsed') === '1';
  live.hidden = false;
  live.className = 'live-status-banner' + (stale ? ' stale' : '');
  live.innerHTML = `<div class="live-status-head"><div class="live-status-main"><span class="live-status-kicker">Right now · phone estimate</span><b>${esc(devName(id))}: ${esc(state)}</b><span>${stale ? 'Stale · offline or battery saver may have stopped the app · last updated ' + esc(ago(at)) : 'Updated ' + esc(ago(at))}</span></div><button id="live-status-toggle" type="button" aria-expanded="${!collapsed}">${collapsed ? 'Show details' : 'Hide details'}</button></div>` +
    (flash ? `<div class="live-status-notification${notification.watched ? ' watched' : ''}"><strong>${notification.watched ? '★ Watchlist match · ' : 'New notification · '}${esc(notification.app || 'App')}</strong><span>${esc(notification.title || 'Notification received')}</span></div>` : '') +
    `<div class="live-status-body"${collapsed ? ' hidden' : ''}>` +
    (Number.isFinite(Number(row.confidence)) ? `<span class="live-status-confidence">Confidence ${Math.round(Number(row.confidence) * 100)}%</span>` : '') +
    (row.app ? `<span>· ${esc(row.app)}</span>` : '') + (ev.label ? `<span>· ${esc(ev.label)} ${esc(ago(Number(ev.at) || at))}</span>` : '') + eventHtml + '</div>';
  $('#live-status-toggle').onclick = () => {
    const next = store_.get('live_status_collapsed') !== '1';
    store_.set('live_status_collapsed', next ? '1' : '0');
    renderBanner();
  };
}

/* ---------- overview ---------- */
function overview() {
  if (!Object.keys(devices).length) return setView(noPhones());
  const apps = data.appUsage.filter(inRange), scr = data.screen.filter(inRange);
  const sm = data.summary.filter(inRange).sort(byDate);
  const dev = latestDevice();
  const devDoc = devices[primary()] || {};
  const volume = devDoc.volume || {};
  const events = data.calendar.filter(inRange).length;
  const phones = sel === 'all' && multi()
    ? `<div class="cards">${scope().map(id => { const d = devices[id], st = devStatus(d), l = d.last || {};
        return card(`<span class="dot dot-${st.k}"></span> ${esc(d.name)}`, l.batteryPct !== undefined ? n(l.batteryPct) + '%' : '—', esc(st.t) + (l.charging ? ' · charging' : '')); }).join('')}</div>`
    : '';
  const single = !(sel === 'all' && multi());
  const yesterday = shiftDay(today(), -1);
  const todayApp = sum(data.appUsage.filter(r => r.date === today()), r => n(r.usageSec));
  const oldApp = sum(data.appUsage.filter(r => r.date === yesterday), r => n(r.usageSec));
  const todayScreen = sum(data.screen.filter(r => r.date === today()), r => n(r.screenSec));
  const oldScreen = sum(data.screen.filter(r => r.date === yesterday), r => n(r.screenSec));
  const todayUnlocks = sum(data.screen.filter(r => r.date === today()), r => n(r.unlocks));
  const oldUnlocks = sum(data.screen.filter(r => r.date === yesterday), r => n(r.unlocks));
  setView(
    phones + `<div class="cards">` +
    card('App usage', apps.length ? fmtSec(sum(apps, r => n(r.usageSec))) : '—', trendText(todayApp, oldApp)) +
    card('Screen time', scr.length ? fmtSec(sum(scr, r => n(r.screenSec))) : '—', trendText(todayScreen, oldScreen)) +
    card('Unlocks', scr.length ? sum(scr, r => n(r.unlocks)) : '—', trendText(todayUnlocks, oldUnlocks)) +
    (single ? card('Battery', dev ? n(dev.batteryPct) + '%' : '—', dev ? (n(dev.charging) ? 'Charging' : 'Not charging') : '') +
      card('Free storage', dev ? gb(dev.freeStorageMB) : '—', dev ? 'of ' + gb(dev.totalStorageMB) : '') + rateCard() : '') +
    card('Calendar events', cal ? events : '—', cal ? '' : 'open the Calendar tab to load') +
    `</div>` +
    (single ? panel('<h3>Current volume levels</h3><p class="hint">Latest levels reported by the phone · ' + esc(volume.ringerMode || 'ringer mode unknown') + '</p><div class="cards">' +
      ['media','ring','alarm','notification','call'].map(ch => card(ch[0].toUpperCase()+ch.slice(1), volume[ch] === undefined ? '—' : n(volume[ch]) + '%')).join('') +
      '</div>') : '') +
    box('c1', 'Daily app usage and screen time (minutes)') +
    panel('<h3>Daily summary</h3>' + table(
      ['Date', 'App usage', 'Screen time', 'Unlocks', 'Top app', 'Events'],
      sm.slice().reverse().map(r => [r.date, fmtMin(n(r.totalAppUsageMin)), fmtMin(n(r.totalScreenMin)), n(r.unlocks),
        esc(r.topApp) || '—', n(r.calendarEvents)]))));
  chart('c1', 'bar', sm.map(r => r.date), [
    { label: 'App usage', data: sm.map(r => Math.round(n(r.totalAppUsageMin))), backgroundColor: COLORS[0] },
    { label: 'Screen time', data: sm.map(r => Math.round(n(r.totalScreenMin))), backgroundColor: COLORS[1] }]);
}

/* ---------- device tab: pick a time range and how finely to slice it ---------- */
const RANGES = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 864e5, '3d': 3 * 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 };
const BUCKETS = { sec: 1000, min: 60e3, hour: 3600e3, day: 864e5 };
const autoBucket = span => (span <= 2 * 3600e3 ? 'sec' : span <= 12 * 3600e3 ? 'min' : span <= 7 * 864e5 ? 'hour' : 'day');
function bucketize(rows, b) {
  if (b === 'sec') return rows;
  const ms = BUCKETS[b], g = new Map();
  rows.forEach(r => { const k = Math.floor(ts(r) / ms) * ms; if (!g.has(k)) g.set(k, []); g.get(k).push(r); });
  return [...g.entries()].sort((a, b2) => a[0] - b2[0]).map(([k, rs]) => {
    const avg = f => rs.reduce((t, r) => t + n(r[f]), 0) / rs.length, last = rs[rs.length - 1];
    return { timestamp: k, date: last.date, batteryPct: +avg('batteryPct').toFixed(1), charging: last.charging, currentMa: Math.round(avg('currentMa')),
      tempC: +avg('tempC').toFixed(1), freeStorageMB: last.freeStorageMB, totalStorageMB: last.totalStorageMB, network: last.network };
  });
}
function deviceView() {
  const ids = scope(); if (!ids.length) return setView(noPhones());
  const span = RANGES[devRange], bucket = devBucket === 'auto' ? autoBucket(span) : devBucket, from = Date.now() - span;
  const hoursNeeded = Math.min(72, Math.ceil(span / 3.6e6));
  if (ids.some(id => (store[id] || {}).rawHours < hoursNeeded)) { Promise.all(ids.map(id => loadRaw(id, hoursNeeded))).then(() => { rebuild(); if (tab === 'device') deviceView(); }); }
  const series = ids.map(id => ({ id, rows: bucketize(devRows(id).filter(r => ts(r) >= from), bucket) }));
  const dev = latestDevice(), allRows = devRows(primary()).filter(inRange);
  const deviceDoc = devices[primary()] || {}, volume = deviceDoc.volume || {};
  const sessions = sum(data.summary.filter(inRange), r => n(r.chargingSessions));
  const note = [bucket === 'sec' || bucket === 'min' ? 'Samples arrive every 15 s while a dashboard is open (Live) and about every 15 minutes otherwise, so quiet periods show as gaps.' : '',
    (bucket === 'sec' || bucket === 'min') && span > 72 * 3600e3 ? 'Per-second and per-minute detail is kept for 72 hours; older history is hourly.' : ''].filter(Boolean).join(' ');
  setView(
    panel('<div class="nbar"><b>Show</b>' +
      sel_('drange', [['1h', 'Last hour'], ['6h', 'Last 6 hours'], ['24h', 'Last 24 hours'], ['3d', 'Last 3 days'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']], devRange) +
      '<b>One point per</b>' + sel_('dbucket', [['auto', 'Automatic'], ['sec', 'Sample (seconds)'], ['min', 'Minute'], ['hour', 'Hour'], ['day', 'Day']], devBucket) +
      `<span class="hint">${esc(bucket === 'sec' ? 'raw samples' : '1 ' + bucket)} · ${series.reduce((t, s) => t + s.rows.length, 0)} points</span></div>` + (note ? `<p class="hint">${esc(note)}</p>` : '')) +
    `<div class="cards">` +
    card('Battery', dev ? n(dev.batteryPct) + '%' : '—', dev ? 'as of ' + stamp(ts(dev)) : '') +
    card('Charging', dev ? (n(dev.charging) ? 'Yes' : 'No') : '—', `${sessions} session${sessions === 1 ? '' : 's'} in range (estimated)`) +
    rateCard() +
    card('Temperature', dev && dev.tempC !== undefined && dev.tempC !== '' ? n(dev.tempC).toFixed(1) + ' °C' : '—') +
    card('Free storage', dev ? gb(dev.freeStorageMB) : '—', dev ? 'of ' + gb(dev.totalStorageMB) : '') +
    card('Network', dev ? esc(dev.network) : '—') +
    `</div>` +
    panel('<h3>Current volume levels</h3><p class="hint">Latest phone report · ' + esc(volume.ringerMode || 'ringer mode unknown') + '</p><div class="cards">' +
      ['media','ring','alarm','notification','call'].map(ch => card(ch[0].toUpperCase()+ch.slice(1), volume[ch] === undefined ? '—' : n(volume[ch]) + '%')).join('') + '</div>') +
    `<div class="two">${box('c1', 'Battery history (%)')}${box('c2', 'Free storage (GB)')}</div>` +
    panel('<h3>Recent status snapshots</h3>' + table(['Time', 'Battery', 'Charging', 'Current', 'Network', 'Free storage'],
      allRows.slice(-12).reverse().map(r => [stamp(ts(r)), n(r.batteryPct) + '%', n(r.charging) ? 'Yes' : 'No',
        n(r.currentMa) ? n(r.currentMa) + ' mA' : '—', esc(r.network), gb(r.freeStorageMB)]))));
  $('#drange').onchange = e => { devRange = e.target.value; deviceView(); };
  $('#dbucket').onchange = e => { devBucket = e.target.value; deviceView(); };
  const gap = Math.max(BUCKETS[bucket] * 4, 40 * 60e3), fine = span <= 36 * 3600e3;
  const axis = { type: 'linear', min: from, max: Date.now(), ticks: { maxTicksLimit: 8, callback: v => (fine ? clock(v, bucket === 'sec') : stamp(v)) } };
  const opts = (extra = {}) => ({ parsing: false, animation: false, scales: { x: axis, ...(extra.scales || {}) },
    plugins: { legend: { display: ids.length > 1 }, tooltip: { callbacks: { title: it => new Date(it[0].parsed.x).toLocaleString() } } } });
  const ds = (f, fn = v => n(v)) => series.map((s, i) => ({ label: devName(s.id), data: s.rows.map(r => ({ x: ts(r), y: fn(r[f]) })),
    borderColor: COLORS[i % COLORS.length], backgroundColor: COLORS[i % COLORS.length], pointRadius: s.rows.length > 300 ? 0 : 2, tension: .2, spanGaps: gap }));
  chart('c1', 'line', undefined, ds('batteryPct'), opts({ scales: { y: { min: 0, max: 100 } } }));
  chart('c2', 'line', undefined, ds('freeStorageMB', v => +(n(v) / 1024).toFixed(1)), opts());
}

/* ---------- app usage over time: minute / hour / day ---------- */
const AT_RANGES = { minute: [['1h', 'Last hour'], ['3h', 'Last 3 hours'], ['6h', 'Last 6 hours']],
  hour: [['12h', 'Last 12 hours'], ['24h', 'Last 24 hours'], ['48h', 'Last 48 hours'], ['7d', 'Last 7 days']] };
const AT_MS = { '1h': 3600e3, '3h': 3 * 3600e3, '6h': 6 * 3600e3, '12h': 12 * 3600e3, '24h': 864e5, '48h': 2 * 864e5, '7d': 7 * 864e5 };
function drawTimeline() {
  const host = $('#attl'); if (!host) return;
  if (!AT_RANGES[atRes] && atRes !== 'day') atRes = 'hour';
  if (atRes !== 'day' && !AT_RANGES[atRes].some(r => r[0] === atRange)) atRange = atRes === 'minute' ? '3h' : '24h';
  const needDays = atRes === 'hour' && atRange === '7d' ? 7 : 2;
  if (scope().some(id => (store[id] || {}).hourlyDays < needDays)) Promise.all(scope().map(id => loadHourly(id, needDays))).then(() => { rebuild(); drawTimeline(); });
  const size = atRes === 'minute' ? 60e3 : atRes === 'hour' ? 3600e3 : 864e5;
  const from = atRes === 'day' ? new Date(cutoff() + 'T00:00:00').getTime() : Date.now() - AT_MS[atRange];
  let items = [];
  if (atRes === 'minute') data.hourly.forEach(r => (r.min || []).forEach((s, i) => { const t = n(r.timestamp) + i * 60e3; if (s > 0 && t >= from) items.push({ t, pkg: r.package, name: r.appName || r.package, sec: n(s) }); }));
  else if (atRes === 'hour') data.hourly.forEach(r => { if (n(r.timestamp) + 3600e3 > from) items.push({ t: n(r.timestamp), pkg: r.package, name: r.appName || r.package, sec: n(r.usageSec) }); });
  else data.appUsage.filter(inRange).forEach(r => items.push({ t: new Date(r.date + 'T00:00:00').getTime(), pkg: r.package, name: r.appName || r.package, sec: n(r.usageSec) }));
  const names = {}; items.forEach(i => { names[i.pkg] = i.name; });
  if (atApp && !names[atApp]) atApp = '';
  const all = items; if (atApp) items = items.filter(i => i.pkg === atApp);
  const tot = {}; items.forEach(i => { tot[i.pkg] = (tot[i.pkg] || 0) + i.sec; });
  const top = Object.keys(tot).sort((a, b) => tot[b] - tot[a]).slice(0, atApp ? 1 : 5);
  const start = Math.floor(from / size) * size, labels = [], idx = {};
  for (let t = start; t <= Date.now(); t += size) { idx[t] = labels.length; labels.push(t); }
  const unit = atRes === 'minute' ? 1 : 60;                                   // minute view: seconds; others: minutes
  const rows = top.map(p => ({ p, name: names[p], d: new Array(labels.length).fill(0) })).concat(atApp ? [] : [{ p: '', name: 'Other', d: new Array(labels.length).fill(0) }]);
  items.forEach(i => { const k = idx[Math.floor(i.t / size) * size]; if (k === undefined) return; const r = rows.find(x => x.p === i.pkg) || rows[rows.length - 1]; r.d[k] += i.sec / unit; });
  const lab = t => atRes === 'minute' ? clock(t) : atRes === 'hour' ? (AT_MS[atRange] > 2 * 864e5 ? stamp(t).slice(0, 8) + ':00' : clock(t)) : ymd(new Date(t));
  host.innerHTML = panel('<h3>App usage over time</h3><div class="nbar">' +
    sel_('atres', [['minute', 'Per minute'], ['hour', 'Per hour'], ['day', 'Per day']], atRes) +
    (atRes === 'day' ? '<span class="hint">uses the 1 / 7 / 30 day buttons at the top</span>' : sel_('atrange', AT_RANGES[atRes], atRange)) +
    sel_('atapp', [['', 'All apps'], ...Object.keys(names).sort((a, b) => names[a].localeCompare(names[b])).map(p => [p, names[p]])], atApp) +
    '</div>' + (atRes === 'minute' ? '<p class="hint">Bars show seconds of use in each minute. Android does not record app use below one second.</p>' : '') +
    '<div class="chartbox"><canvas id="atc"></canvas></div>' +
    (top.length ? '<div class="kvs">' + top.map(p => `<div class="kv"><span>${esc(names[p])}</span><b>${fmtSec(tot[p])}</b></div>`).join('') + '</div>' : '<p class="empty">No app usage in this period yet.</p>'));
  $('#atres').onchange = e => { atRes = e.target.value; drawTimeline(); };
  if ($('#atrange')) $('#atrange').onchange = e => { atRange = e.target.value; drawTimeline(); };
  $('#atapp').onchange = e => { atApp = e.target.value; drawTimeline(); };
  const el = $('#atc');
  if (el && window.Chart) charts.push(new Chart(el, { type: 'bar', data: { labels: labels.map(lab), datasets: rows.map((r, i) => ({ label: r.name, data: r.d.map(v => +v.toFixed(1)), backgroundColor: COLORS[i % COLORS.length] })) },
    options: { responsive: true, maintainAspectRatio: false, animation: false, scales: { x: { stacked: true, ticks: { maxTicksLimit: 12 } }, y: { stacked: true, title: { display: true, text: atRes === 'minute' ? 'seconds' : 'minutes' } } } } }));
}

/* ---------- remote control ---------- */
const STATUS_CLS = { queued: 'st-pending', pushed: 'st-pending', pending: 'st-pending', received: 'st-pending', running: 'st-pending', done: 'st-done', failed: 'st-failed', expired: 'st-failed' };
const POWER_MODES = ['normal', 'saver', 'ultra'];
function powerModeData(d) { const raw = d?.powerMode; return raw && typeof raw === 'object' ? raw : { mode: raw || 'normal', rev: 0, by: d?.powerModeChangedBy || 'web:legacy', at: d?.powerModeChangedAt || 0 }; }
function devicePowerMode(d) { const mode = powerModeData(d).mode; return POWER_MODES.includes(mode) ? mode : 'normal'; }
function cstat(t, cls) {
  const el = $('#cstatus'); if (!el) { msg(t); return; }
  el.innerHTML = cls ? `<span class="pill pill-${cls}">${esc(t)}</span>` : esc(t);
}
function drawAudit(list) {
  const el = $('#audit'); if (!el) return;
  const rows = (list || []).slice(0, 20).map(c => [
    stamp(c.createdAt), esc(c.type), esc(String(c.params || '').replace(/[{}"]/g, '').slice(0, 100)),
    `<span class="${STATUS_CLS[c.status] || ''}">${esc(c.status || 'unknown')}</span>`,
    `Pushed ${c.pushedAt ? esc(stamp(c.pushedAt)) : '—'}<br>Received ${c.receivedAt ? esc(stamp(c.receivedAt)) : '—'}<br>Running ${c.runningAt ? esc(stamp(c.runningAt)) : '—'}<br>Done ${c.completedAt ? esc(stamp(c.completedAt)) : '—'}`,
    esc(c.errorCode ? `${c.errorCode}: ${c.errorMessage || c.result || ''}` : (c.result || '—'))
  ]);
  el.innerHTML = table(['Created', 'Command', 'Parameters', 'Stage', 'Stage times', 'Result / error'], rows);
}
function stopAudit() { if (auditUnsub) { auditUnsub(); auditUnsub = null; } }
function startAudit() {
  stopAudit(); if (!ctl || !db) return;
  auditUnsub = onSnapshotGuarded(query(collection(db, 'devices', ctl, 'commands'), orderBy('createdAt', 'desc'), limit(20)), s => drawAudit(s.docs.map(d => ({ id: d.id, ...d.data() }))), undefined, 'startAudit:' + ctl);
}
/** Runs a command: Cloud Function validates and pushes it, then we watch the command document until the phone reports back. */
async function sendCmd(type, params, label, btn) {
  const d = devices[ctl];
  if (!d) { cstat('Choose a phone first.', 'bad'); return null; }
  if (isFrozen(d)) { cstat(`${label}: this phone is frozen. Resume it in the phone app first.`, 'bad'); return null; }
  if (btn) btn.disabled = true;
  cstat(`Running “${label}”…`, 'run');
  let r;
  try { r = await api('command', { deviceId: ctl, type, params: params || {} }); }
  catch (e) { reportFailure('sendCmd:' + type, e, { notify: false }); cstat(`${label}: ${e.message}`, 'bad'); if (btn) btn.disabled = false; return null; }
  cstat(r.pushed ? `Waiting for the phone to confirm ${label.toLowerCase()}…` : `Queued for the phone's next sync; waiting for ${label.toLowerCase()}…`, 'run');
  toast(r.pushed ? `${label}: command sent.` : `${label}: queued for the phone's next sync.`, 'success');
  const id = ctl;
  return await new Promise(resolve => {
    let finished = false, stop = null, timer = null;
    const end = (text, ok, c) => { if (finished) return; finished = true; if (stop) stop(); clearTimeout(timer); cstat(text, ok ? 'ok' : 'bad'); if (btn) btn.disabled = false; resolve(c); };
    stop = onSnapshotGuarded(doc(db, 'devices', id, 'commands', r.id), snap => {
      const c = snap.data(); if (!c) return;
      if (['done', 'failed', 'expired'].includes(c.status)) { end(`${label}: ${c.status}${c.errorCode ? ' · ' + c.errorCode : ''}${c.errorMessage || c.result ? ' — ' + (c.errorMessage || c.result) : ''}`, c.status === 'done', c); }
      else cstat(`${label}: ${c.status}${c.receivedAt ? ' · received ' + stamp(c.receivedAt) : ''}${c.runningAt ? ' · running ' + stamp(c.runningAt) : ''}`, 'run');
    }, error => end(`${label}: command status listener failed: ${error.message}`, false, null), 'sendCmd:' + type + ':' + id);
    timer = setTimeout(() => end(`${label}: no terminal reply after 10 minutes. The command document remains in the Command log for diagnosis.`, false, null), 610000);
  });
}


/* ---------- temporary Photos relay ---------- */
function newRelayId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  return 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/[x]/g, () => Math.floor(Math.random() * 16).toString(16));
}
function isPhotoCompositeIndexFailure(error) {
  const code = String(error && error.code || ''), message = String(error && error.message || error || '');
  const hasCreateIndexUrl = message.includes('https://console.firebase.google.com/') &&
    /firestore\/indexes/i.test(message) && /create_composite=/i.test(message);
  return /failed-precondition/i.test(code + ' ' + message) && hasCreateIndexUrl;
}
function photoIndexAdminMessage() {
  return 'This feature needs a one-time Firestore index. An administrator needs to click the link in the browser console (F12) to create it, then reload.';
}
function photoFailureHint(error) {
  const code = String(error && error.code || ''), message = String(error && error.message || error || '');
  if (isPhotoCompositeIndexFailure(error)) return photoIndexAdminMessage();
  if (code.includes('permission-denied')) return 'Firestore denied this photo read. Deploy the latest firestore.rules and confirm this signed-in account is the registered owner or is explicitly shared on this device.';
  return '';
}
function showPhotoListenerError(label, error) {
  if (isPhotoCompositeIndexFailure(error)) {
    // Keep the complete URL/error available to administrators in DevTools; do not dump it into a user toast.
    console.error('[ActivityTracker Photos] Firestore composite-index creation URL and raw listener error:', error);
    toast(photoIndexAdminMessage(), 'error');
    return;
  }
  toast(label + ': ' + (error && error.message || error) + (photoFailureHint(error) ? ' — ' + photoFailureHint(error) : ''), 'error');
}
function photoStatusWarning(d) {
  if (!d) return '';
  const problems = [];
  if (d.photosEnabled === false) problems.push('the Photos switch is OFF on the phone (Settings → Remote control commands → Photos)');
  if (d.photoAccess === 'none') problems.push('gallery permission is not granted on the phone');
  if (d.photoAccess === 'partial') problems.push('Android is limited to “selected photos” on the phone, so only those can appear');
  return problems.length ? `<p class="warn" id="photos-status">Photos may not load: ${problems.join('; ')}. Status is from the phone’s last sync.</p>` : '';
}
function expectedPreviewCount(text) {
  const m = /sent (\d+)(?: of \d+)? previews/.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}
/** The phone said it uploaded N previews; confirm they actually reached this browser, and say why if not. */
async function verifyPhotoDelivery(batchId, resultText) {
  const expected = expectedPreviewCount(resultText);
  if (!expected) return;
  const arrived = () => [...photoItems.keys()].filter(k => k.startsWith(batchId + '/')).length;
  const deadline = Date.now() + 10000;
  while (arrived() < expected && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500));
  if (arrived() < expected) {
    reportFailure('photoPreviewDelivery', new Error(`The phone reported ${expected} preview(s) but only ${arrived()} reached this browser. Check that the latest firestore.rules and firestore.indexes.json are deployed, that no listener error was shown, and that both clocks are correct.`));
  }
}
function rememberPhotoPath(deviceId, collectionName, docId) {
  photoDocPaths.add(`${deviceId}/${collectionName}/${docId}`);
}
function renderPhotoItems() {
  const host = $('#photos-grid');
  if (!host) return;
  const previousScrollLeft = host.scrollLeft;
  const rows = [...photoItems.values()].sort((a, b) => Number(b.dateAddedSec || 0) - Number(a.dateAddedSec || 0) || Number(b.assetId || 0) - Number(a.assetId || 0));
  if (rows.length) {
    const oldest = rows[rows.length - 1];
    photoCursor = { cursorTime: Number(oldest.dateAddedSec) || 0, cursorId: Number(oldest.assetId) || 0 };
    host.innerHTML = rows.map((p, i) => {
      const time = Number(p.dateTakenMs) > 0 ? new Date(Number(p.dateTakenMs)).toLocaleString() : new Date(Number(p.dateAddedSec) * 1000).toLocaleString();
      return `<button class="photo-tile" data-photo-asset="${esc(p.assetId)}" aria-label="Open photo ${i + 1}, ${esc(time)}"><img loading="lazy" alt="Phone photo ${i + 1}" src="data:image/jpeg;base64,${p.imageBase64}"><small>${esc(time)}</small></button>`;
    }).join('');
    host.querySelectorAll('img').forEach((im, i) => im.addEventListener('error', () => reportFailure('photoPreviewDecode', new Error(`Preview ${i + 1} could not be displayed; the phone sent unreadable image data.`)), { once: true }));
  } else {
    host.innerHTML = '<p class="empty photo-strip-empty">No photos have arrived yet. Check that Photos is enabled on the phone and gallery permission is granted.</p>';
  }
  host.scrollLeft = previousScrollLeft;
  const next = $('#photos-next'); if (next) next.disabled = !rows.length || photoBusy;
}
async function cleanupFullPhoto() {
  if (photoFullUnsub) { photoFullUnsub(); photoFullUnsub = null; }
  const path = photoFullPath; photoFullPath = '';
  const wrap = $('#photos-full'); if (wrap) wrap.hidden = true;
  const img = $('#photos-full-image'); if (img) img.removeAttribute('src');
  if (path && db) {
    try { await deleteDoc(doc(db, ...path.split('/'))); } catch (error) { reportFailure('cleanupPhotoRelay', error, { notify: false }); /* expiry cleanup is the safety net */ }
    photoDocPaths.delete(path);
  }
}
async function cleanupPhotos() {
  photoBatchUnsubs.forEach(stop => { try { stop(); } catch (error) { reportFailure('unsubscribePhotoBatch', error, { notify: false }); } }); photoBatchUnsubs = [];
  await cleanupFullPhoto();
  const paths = new Set(photoDocPaths); photoDocPaths.clear();
  const batches = photoBatchRefs.slice(); photoBatchRefs = [];
  if (db) {
    // Query every batch the page requested, not only docs already delivered to a listener.
    await Promise.all(batches.map(async ({ deviceId, batchId }) => {
      try {
        const q = query(collection(db, 'devices', deviceId, 'photo_previews'),
          where('batchId', '==', batchId), where('expiresAt', '>', Timestamp.fromMillis(Date.now() + 30000)));
        const snap = await getDocs(q); snap.docs.forEach(d => paths.add(`devices/${deviceId}/photo_previews/${d.id}`));
      } catch (error) { reportFailure('cleanupFullPhoto', error, { notify: false }); /* page-close/permission/network failures are covered by expiry cleanup */ }
    }));
    await Promise.all([...paths].map(async path => {
      try { await deleteDoc(doc(db, ...path.split('/'))); } catch (error) { reportFailure('cleanupPhoto', error, { notify: false }); /* Firestore TTL and Apps Script cleanup remain enabled */ }
    }));
  }
  photoItems.clear(); photoCursor = null; photoBusy = false;
  const grid = $('#photos-grid'); if (grid) grid.innerHTML = '';
  const next = $('#photos-next'); if (next) next.disabled = true;
}
/** Photo query listener: reattach exactly once after refreshing the signed-in user's Firebase ID token. */
function onPhotoSnapshotWithAuthRetry(reference, next, onFinalError, label) {
  let stopped = false, retried = false, currentUnsub = null;
  const path = reference?.path || 'unknown path';
  const stop = () => { stopped = true; if (currentUnsub) { currentUnsub(); currentUnsub = null; } };
  const attach = () => {
    if (stopped || !auth?.currentUser || !user) return;
    currentUnsub = onSnapshot(reference, snap => {
      try { next(snap); } catch (e) { reportFailure(label, e); }
    }, async error => {
      if (!stopped && !retried && (error?.code === 'permission-denied' || /permission/i.test(error?.message || ''))) {
        retried = true;
        try {
          await auth.currentUser.getIdToken(true);
          if (!stopped) { if (currentUnsub) currentUnsub(); currentUnsub = null; attach(); }
          return;
        } catch (refreshError) {
          reportFailure(label + ':token-refresh', refreshError, { notify: false });
        }
      }
      if (!stopped) {
        const detail = `${label}: Firestore listener failed at ${path}: ${error?.code || 'unknown'} — ${error?.message || error}. Token refresh ${retried ? 'was attempted once' : 'was not needed'}.`;
        const finalError = new Error(detail);
        finalError.code = String(error?.code || '');
        finalError.originalError = error;
        reportFailure(label + ':' + path, finalError, { notify: false });
        if (typeof onFinalError === 'function') onFinalError(finalError);
      }
    });
  };
  attach();
  return stop;
}

function watchPhotoBatch(deviceId, batchId) {
  photoBatchRefs.push({ deviceId, batchId });
  const q = query(collection(db, 'devices', deviceId, 'photo_previews'),
    where('batchId', '==', batchId), where('expiresAt', '>', Timestamp.fromMillis(Date.now() + 30000)));
  const stop = onPhotoSnapshotWithAuthRetry(q, snap => {
    snap.docs.forEach(s => {
      const p = s.data();
      rememberPhotoPath(deviceId, 'photo_previews', s.id);
      if (p && p.imageBase64 && p.mimeType === 'image/jpeg' && Number(p.expiresAt?.toMillis?.() || 0) > Date.now()) {
        photoItems.set(`${batchId}/${s.id}`, { ...p, docId: s.id });
      }
    });
    renderPhotoItems();
  }, error => showPhotoListenerError('Photo preview listener stopped', error), 'watchPhotoBatch:' + deviceId);
  photoBatchUnsubs.push(stop);
}
async function loadPhotoPage() {
  const id = photosDeviceId || primary();
  if (!id || !devices[id]) { toast('Select a paired phone first.', 'error'); return; }
  if (isFrozen(devices[id])) { toast('This phone is frozen. Resume it in the phone app first.', 'error'); return; }
  photosDeviceId = id; ctl = id;
  const batchId = newRelayId();
  photoBusy = true; const load = $('#photos-load'), next = $('#photos-next');
  if (load) load.disabled = true; if (next) next.disabled = true;
  const params = { batchId, cursorTime: photoCursor?.cursorTime || 0, cursorId: photoCursor?.cursorId || 0 };
  try {
    watchPhotoBatch(id, batchId);
    const result = await sendCmd('photos_list', params, 'Load photos', load);
    if (!result || result.status !== 'done') toast(result?.result || 'The phone did not return the photo batch. Check that it is online, its Photos switch is ON and gallery permission is granted.', 'error');
    else await verifyPhotoDelivery(batchId, result.result);
  } finally {
    photoBusy = false;
    if (load) load.disabled = false;
    renderPhotoItems();
  }
}
async function openFullPhoto(assetId) {
  await cleanupFullPhoto();
  const id = photosDeviceId || primary(); if (!id) return;
  ctl = id;
  const fullId = newRelayId(), path = `devices/${id}/photo_full/${fullId}`;
  photoFullPath = path; rememberPhotoPath(id, 'photo_full', fullId);
  const imgWrap = $('#photos-full'), img = $('#photos-full-image');
  if (imgWrap) imgWrap.hidden = false;
  if (img) img.alt = 'Temporary phone photo';
  let fullShown = false;
  if (img) img.addEventListener('error', () => { if (img.getAttribute('src')) reportFailure('photoFullDecode', new Error('The full photo could not be displayed; the phone sent unreadable image data.')); }, { once: true });
  photoFullUnsub = onPhotoSnapshotWithAuthRetry(doc(db, 'devices', id, 'photo_full', fullId), snap => {
    if (!snap.exists()) return;
    const p = snap.data();
    if (p.mimeType === 'image/jpeg' && p.imageBase64 && Number(p.expiresAt?.toMillis?.() || 0) > Date.now() && img) {
      img.src = `data:image/jpeg;base64,${p.imageBase64}`; fullShown = true;
    }
  }, error => showPhotoListenerError('Full-image listener stopped', error), 'openFullPhoto:' + id);
  const result = await sendCmd('photos_full', { fullId, assetId: String(assetId) }, 'Open photo');
  if (!result || result.status !== 'done') { toast(result?.result || 'The phone could not send this photo.', 'error'); return; }
  const deadline = Date.now() + 10000;
  while (!fullShown && photoFullPath === path && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500));
  if (!fullShown && photoFullPath === path) reportFailure('photoFullDelivery', new Error('The phone reported sending the full photo, but it did not reach this browser. Check that the latest firestore.rules are deployed and that no listener error was shown.'));
}
function photosView() {
  const ids = Object.keys(devices);
  if (!ids.length) return setView(noPhones());
  if (!photosDeviceId || !devices[photosDeviceId]) photosDeviceId = primary();
  const d = devices[photosDeviceId], frozen = isFrozen(d);
  setView(panel('<h3>Phone gallery</h3>' + sel_('photos-device', ids.map(id => [id, devices[id].name || 'Phone']), photosDeviceId) +
    `<p class="hint">Only photos visible under this phone’s granted Android gallery permission can be shown. The phone must be online and the Photos switch must be enabled in its Settings.</p>` +
    photoStatusWarning(d) +
    '<p class="warn">Temporary relay only: the app does not save these images to permanent storage. Once shown, however, the browser or operating system could be used to save or screenshot a displayed photo; this app cannot prevent that.</p>' +
    '<p id="cstatus" class="statline"></p><div class="actions"><button id="photos-load" class="primary"' + (frozen ? ' disabled' : '') + '>Load photos</button><button id="photos-next"' + (frozen || !photoCursor ? ' disabled' : '') + '>Load next 10</button><button id="photos-clear">Clear previews</button></div>') +
    panel('<h3>Recent photos</h3><div id="photos-grid" class="photo-strip" role="region" aria-label="Recent photo previews" tabindex="0"></div>') +
    panel('<h3>Command log</h3><div id="audit"></div>') +
    '<div id="photos-full" class="photo-viewer" hidden><div class="photo-viewer-head"><b>Temporary full image</b><button id="photos-full-close" aria-label="Close photo">Close</button></div><img id="photos-full-image" alt="Temporary phone photo"></div>');
  $('#photos-device').onchange = async e => {
    await cleanupPhotos(); photosDeviceId = e.target.value; photosView();
  };
  $('#photos-load').onclick = () => loadPhotoPage();
  $('#photos-next').onclick = () => loadPhotoPage();
  $('#photos-clear').onclick = async () => { await cleanupPhotos(); toast('Temporary photo previews deleted.'); };
  $('#photos-grid').onclick = e => { const b = e.target.closest('[data-photo-asset]'); if (b) openFullPhoto(b.dataset.photoAsset); };
  ctl = photosDeviceId || primary(); startAudit();
  $('#photos-full-close').onclick = () => cleanupFullPhoto();
  renderPhotoItems();
}
function openPhotosTab() {
  if (!photosDeviceId && !primary()) { toast('Pair a phone before opening Photos.', 'error'); return; }
  photosPendingOpen = true;
  $('#photos-pin').value = ''; $('#photos-pin-msg').textContent = '';
  $('#photos-pin-dialog').showModal(); $('#photos-pin').focus();
}
async function verifyPhotosPin() {
  const pin = $('#photos-pin').value.trim(), id = photosDeviceId || primary();
  if (!/^[0-9]{4,8}$/.test(pin)) { $('#photos-pin-msg').textContent = 'Enter the 4–8 digit view PIN.'; return; }
  const button = $('#photos-pin-submit'); button.disabled = true; $('#photos-pin-msg').textContent = 'Verifying view PIN…';
  try {
    await api('verifyViewPin', { deviceId: id, pin });
    photosAuthorized = true; photosDeviceId = id; photosPendingOpen = false;
    $('#photos-pin-dialog').close(); openTab('photos');
  } catch (e) { reportFailure('verifyPhotosPin', e, { notify: false }); $('#photos-pin-msg').textContent = e.message || 'Unable to verify the view PIN.'; }
  finally { button.disabled = false; }
}

function remoteView() {
  const ids = Object.keys(devices); if (!ids.length) return setView(noPhones());
  if (!devices[ctl]) ctl = primary();
  const d = devices[ctl], frozen = isFrozen(d);
  const btn = (id, label) => `<button data-cmd="${id}"${frozen ? ' disabled' : ''}>${label}</button>`;
  setView(
    panel('<h3>Phone</h3>' + sel_('ctlsel', ids.map(id => [id, devices[id].name]), ctl) +
      `<p class="hint">${esc(devStatus(d).t)}</p>` + (frozen ? '<p class="warn">❄ Frozen: every command is blocked until the phone is resumed in its app.</p>' : '')) +
    panel('<h3>Remote control</h3><p id="cstatus" class="statline"></p><div class="btns">' +
      `<button id="refreshPhone" class="primary"${frozen ? ' disabled' : ''}>Refresh phone</button>` +
      btn('ring', 'Ring') + btn('ring_stop', 'Stop ring') + btn('flashlight_on', 'Flashlight on') + btn('flashlight_off', 'Flashlight off') +
      btn('dnd_on', 'Do Not Disturb on') + btn('dnd_off', 'Do Not Disturb off') + btn('lock_screen', 'Lock screen') +
      btn('bluetooth_on', 'Bluetooth on') + btn('bluetooth_off', 'Bluetooth off') +
      '</div><p class="hint" style="margin-top:10px">Each command can be switched off in the phone’s settings. Commands remain valid for up to 10 minutes and report queued, pushed, received, running and terminal stages. ' +
      'The Activity Tracker icon stays visible, and its tracking notification cannot be hidden or remotely disabled.</p>') +
    panel('<h3>Volume</h3><p class="hint">Levels are percentages of each Android audio stream. Changing silent or vibrate mode requires Do Not Disturb access on the phone.</p>' +
      '<div class="volume-grid">' + ['media','ring','alarm','notification','call'].map(ch => { const v = n((d.volume || {})[ch]); return `<div class="volume-item"><label>${ch[0].toUpperCase()+ch.slice(1)} <b id="vol-${ch}-value">${v}%</b></label><input type="range" min="0" max="100" value="${v}" id="vol-${ch}" ${frozen ? 'disabled' : ''}><button data-volume="${ch}" ${frozen ? 'disabled' : ''}>Apply</button></div>`; }).join('') + '</div>' +
      `<p>Current ringer mode: <b>${esc((d.volume || {}).ringerMode || 'unknown')}</b> · ` + sel_('ringerMode', [['normal','Normal'],['vibrate','Vibrate'],['silent','Silent']], (d.volume || {}).ringerMode || 'normal') + ` <button id="applyRinger" ${frozen ? 'disabled' : ''}>Apply mode</button></p>`) +
    panel('<h3>Lost mode</h3><p class="hint">Lost mode rings at full alarm volume, enables continuous high-accuracy location when permission is granted, and sends last-known coordinates at 15%, 5% and 2% battery. A visible lost-mode notification remains on the phone. Live and Lost mode always override Battery Saver / Ultra Saver location throttling; Lost uses continuous high accuracy and Live uses its normal 5–10 second behavior. The slower Saver interval resumes when the override ends.</p>' +
      '<input id="lostMessage" maxlength="240" value="This phone is lost. Please call the owner." aria-label="Lock-screen lost message">' +
      `<div class="actions"><button id="lostOn" class="danger" ${frozen ? 'disabled' : ''}>Phone is lost</button><button id="lostOff" ${frozen ? 'disabled' : ''}>End lost mode</button><span class="hint">Status: ${d.lostMode ? 'active' : 'off'}</span></div>`) +
    panel('<h3>Open app</h3><p class="hint">Opens directly if the phone is locked. If it is unlocked and in use, Android requires one tap on the notification — no app can skip that either.</p>' +
      '<select id="pkg"></select><button id="openApp"' + (frozen ? ' disabled' : '') + '>Open</button>') +
    panel('<h3>Audit trail</h3><div id="audit"></div>'));
  $('#ctlsel').onchange = e => { ctl = e.target.value; remoteView(); };
  $('#refreshPhone').onclick = async e => { const c = await sendCmd('sync_now', {}, 'Refresh phone', e.target); if (c && c.status === 'done') { await load(true); cstat('Refresh phone: done, data reloaded ' + new Date().toLocaleTimeString(), 'ok'); } };
  $('#openApp').onclick = e => { const v = $('#pkg').value; if (v) sendCmd('open_app', { package: v }, 'Open app', e.target); };
  $('#view').querySelectorAll('[data-cmd]').forEach(b => b.onclick = e => {
    const c = b.dataset.cmd;
    if (c === 'dnd_on' || c === 'dnd_off') sendCmd('dnd_mode', { on: c === 'dnd_on' }, b.textContent, e.target);
    else sendCmd(c, {}, b.textContent, e.target);
  });
  $('#view').querySelectorAll('[data-volume]').forEach(b => b.onclick = e => {
    const ch = b.dataset.volume, level = +$('#vol-' + ch).value;
    sendCmd('set_volume', { channel: ch, level }, `Set ${ch} volume`, e.target);
  });
  ['media','ring','alarm','notification','call'].forEach(ch => { const el = $('#vol-' + ch); if (el) el.oninput = () => { $('#vol-' + ch + '-value').textContent = el.value + '%'; }; });
  $('#applyRinger').onclick = e => sendCmd('set_volume', { ringerMode: $('#ringerMode').value }, 'Set ringer mode', e.target);
  $('#lostOn').onclick = e => sendCmd('lost_mode', { on: true, message: $('#lostMessage').value }, 'Enable lost mode', e.target);
  $('#lostOff').onclick = e => sendCmd('lost_mode', { on: false }, 'End lost mode', e.target);
  const apps = (d.installedApps || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  $('#pkg').innerHTML = apps.length ? '<option value="">Choose an app…</option>' + apps.map(a => `<option value="${esc(a.package)}">${esc(a.name)}</option>`).join('')
    : '<option value="">No app list yet — open the Android app once and sync</option>';
  startAudit();
}

/* ---------- owner-only device data deletion ---------- */
const DEVICE_SUBCOLLECTIONS = ['samples','rollup_hour','usage','usage_hourly','screen','calendar','notifications','locations_daily','activity_daily','places','geofence_events','geofences','phone_alerts','commands','photo_previews','photo_full','shares','watchRules','watchCandidates','liveStatus','pinResetRequests'];
let pendingDeleteDeviceId = '';
function updateDeleteSelectedButton() {
  const b = $('#delete-selected-device'); if (!b) return;
  const id = primary(), d = id ? devices[id] : null;
  const live = !!d && devStatus(d).k === 'live';
  b.hidden = !registeredOwner || !d || live;
  b.title = live ? 'This phone is live and may immediately re-create its device document when it syncs.' : 'Delete this device data only.';
}
function openDeleteDeviceDialog(id) {
  if (!registeredOwner || !devices[id]) return toast('Only the registered owner can delete a device.', 'error');
  const d = devices[id], live = devStatus(d).k === 'live';
  if (live) return toast('This device is live and may immediately re-register. Pause it or delete it while offline.', 'warning');
  pendingDeleteDeviceId = id;
  $('#delete-device-name').value = '';
  $('#delete-device-msg').textContent = '';
  $('#delete-device-warning').textContent = `Target: ${d.name || id}. Last seen ${ago(d.lastSeen)}. This cannot be undone.`;
  $('#delete-device-dialog').showModal();
  $('#delete-device-name').focus();
}
async function deleteDeviceData(id, expectedName) {
  if (!registeredOwner) throw new Error('Only the registered owner can delete device data.');
  const device = devices[id]; if (!device) throw new Error('Selected device no longer exists.');
  if (String(expectedName).trim() !== String(device.name || '').trim()) throw new Error('The typed device name does not match exactly.');
  if (devStatus(device).k === 'live') throw new Error('Device is currently live; deleting it risks immediate re-registration.');
  // Remove each subcollection before the parent document so rules can still verify device ownership.
  for (const name of DEVICE_SUBCOLLECTIONS) {
    let snap;
    do {
      snap = await getDocs(query(collection(db, 'devices', id, name), limit(450)));
      if (!snap.empty) {
        const batch = writeBatch(db);
        snap.docs.forEach(item => batch.delete(item.ref));
        let completed = false, lastError;
        for (let attempt = 0; attempt < 3 && !completed; attempt++) {
          try { await batch.commit(); completed = true; }
          catch (error) { lastError = error; if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1))); }
        }
        if (!completed) throw new Error(`Could not delete ${name} documents for ${id}: ${lastError?.message || 'unknown batch failure'}`);
      }
    } while (snap.size === 450);
  }
  await deleteDoc(doc(db, 'devices', id));
  delete devices[id];
  if (sel === id) sel = 'all';
  if (ctl === id) ctl = '';
  stopAudit();
  await cleanupPhotos();
  fillSelect();
  await load(true); render();
  return true;
}
function bindDeleteDeviceControls() {
  const headerButton = $('#delete-selected-device');
  if (headerButton) headerButton.onclick = () => { const id = primary(); if (id) openDeleteDeviceDialog(id); };
  const cancel = $('#delete-device-cancel'), confirm = $('#delete-device-confirm');
  if (cancel) cancel.onclick = () => $('#delete-device-dialog').close();
  if (confirm) confirm.onclick = async () => {
    const id = pendingDeleteDeviceId, d = devices[id]; if (!id || !d) return;
    confirm.disabled = true; $('#delete-device-msg').textContent = 'Deleting device-scoped collections…';
    try {
      await deleteDeviceData(id, $('#delete-device-name').value);
      $('#delete-device-dialog').close(); toast('Device data deleted. The phone may re-register if it syncs again.', 'success');
    } catch (error) { reportFailure('deleteDeviceData:' + id, error, { notify: false }); $('#delete-device-msg').textContent = error.message; }
    finally { confirm.disabled = false; }
  };
}

/* ---------- phones & alerts ---------- */
async function phonesView() {
  const ids = Object.keys(devices);
  const cards = (await Promise.all(ids.map(async id => {
    const d = devices[id], st = devStatus(d), a = Object.assign({ lowBattery: 15, offlineMin: 120, leftBehindMinutes: 120 }, d.alerts || {});
    let accessPanel = '';
    if (registeredOwner) {
      let shareRows = [];
      try {
        const shareSnap = await getDocs(collection(db, 'devices', id, 'shares'));
        shareRows = shareSnap.docs.map(x => ({ uid: x.id, ...x.data() }));
      } catch (e) { reportFailure('loadSharedAccess:' + id, e, { notify: false }); console.warn('Could not load shared access for', id, e); }
      const rows = shareRows.length ? shareRows.map(x => `<div class="nbar share-row"><div><b>${esc(x.email || 'Google account')}</b><div class="hint">${esc(String(x.method || ''))} · ${x.pairedAt ? esc(new Date(Number(x.pairedAt)).toLocaleString()) : 'date unavailable'}</div></div><button class="danger" data-share-remove-device="${esc(id)}" data-share-remove-uid="${esc(x.uid)}">Remove access</button></div>`).join('') : '<p class="empty">No shared users have access to this device.</p>';
      let resetRows = [];
      try {
        const resetSnap = await getDocs(query(collection(db, 'devices', id, 'pinResetRequests'), orderBy('createdAt', 'desc'), limit(10)));
        resetRows = resetSnap.docs.map(x => ({ id: x.id, ...x.data() })).filter(x => x.status === 'pending').slice(0, 5);
      } catch (e) { reportFailure('loadPinResetRequests:' + id, e, { notify: false }); }
      const resetPanel = resetRows.length ? '<h4>PIN recovery requests</h4><p class="hint">A phone user requested a PIN reset. Approval allows that phone to choose a new local PIN; it does not reveal the old PIN.</p>' + resetRows.map(r => `<div class="nbar"><div><b>Request pending</b><div class="hint">${r.createdAt?.toDate ? esc(r.createdAt.toDate().toLocaleString()) : 'Time unavailable'} · expires after 15 minutes</div></div><button class="danger" data-pin-reset-approve="${esc(r.id)}" data-pin-reset-device="${esc(id)}">Approve PIN reset</button></div>`).join('') : '';
      accessPanel = panel(`<h4>Shared access</h4><p class="hint">${shareRows.length} of ${maxSharedUsers} slots used</p>${rows}${resetPanel}`);
    }
    return panel(`<h3><span class="dot dot-${st.k}"></span> ${esc(d.name)} <span class="hint">${esc(d.model || '')}</span></h3>` +
      (registeredOwner && st.k !== 'live' ? `<button class="danger" data-delete-device="${esc(id)}">Delete device data</button>` : (registeredOwner ? '<p class="hint">Delete hidden while this phone is live to reduce immediate re-registration risk.</p>' : '')) +
      `<p class="hint">${esc(st.t)} · app ${esc(d.appVersion || '?')} · data schema v${esc(d.schemaVersion ?? '?')}${d.pairedAt ? ' · originally paired ' + new Date(d.pairedAt).toLocaleDateString() : ''}</p>` +
      `<div class="nbar"><input type="text" data-name="${id}" value="${esc(d.name)}" maxlength="40" aria-label="Phone name"><button data-savename="${id}">Rename</button></div>` +
      `<div class="nbar"><label class="inl">E-mail me when battery ≤ <input type="number" min="0" max="90" data-low="${id}" value="${a.lowBattery}"> % (0 = off)</label>` +
      `<label class="inl">…or no data for <input type="number" min="0" max="1440" data-off="${id}" value="${a.offlineMin}"> min (0 = off)</label>` +
      `<label class="inl">Stationary outside zones for <input type="number" min="1" data-left="${id}" value="${a.leftBehindMinutes || 120}"> min</label>` +
      `<button data-savealerts="${id}">Save alerts</button></div>` + accessPanel);
  }))).join('') || noPhones();
  const alertsPanel = registeredOwner
    ? panel('<h3>Gmail alerts</h3><p class="hint">Alerts are sent from your project’s Gmail sender to the address below. Airplane mode disconnects the phone from the internet, so an airplane-mode alert can reach the server only after the phone reconnects.</p>' +
      '<label class="sw"><input type="checkbox" id="alertson"><span class="knob"></span><span>Send alert e-mails</span></label>' +
      `<input type="text" id="alertmail" placeholder="${esc(user.email || '')}" aria-label="Alert e-mail address">` +
      '<div class="nbar"><button id="savemail">Save</button><button id="testmail">Send test e-mail</button><span id="mailst" class="hint"></span></div>')
    : panel('<h3>Gmail alerts</h3><p class="hint">A test alert is sent to the Google account currently signed in. Device-wide alert preferences are managed by registered owners.</p><button id="testmail">Send test e-mail</button>');
  setView(cards + alertsPanel);
  $('#view').querySelectorAll('[data-delete-device]').forEach(b => b.onclick = () => openDeleteDeviceDialog(b.dataset.deleteDevice));
  bindDeleteDeviceControls();
  if (registeredOwner) {
    try {
      const u = await getDoc(doc(db, 'users', user.uid));
      if ($('#alertson')) { $('#alertson').checked = !(u.exists() && u.data().alertsEnabled === false); $('#alertmail').value = (u.exists() && u.data().alertEmail) || ''; }
    } catch (e) { reportFailure('loadPhoneDetails', e, { notify: false }); /* defaults shown */ }
    try {
      const pairSnap = await getDocs(query(collection(db, 'users', user.uid, 'pair_events'), orderBy('timestamp', 'desc'), limit(15)));
      const pairRows = [];
      pairSnap.forEach(x => pairRows.push(x.data()));
      const pairTable = table(['Method', 'Result', 'Device', 'Time'], pairRows.map(x => [
        esc(String(x.method || '')), esc(String(x.status || '')), esc(x.deviceId ? String(x.deviceId).slice(0, 10) : '—'),
        esc(new Date(n(x.timestamp)).toLocaleString())
      ]), 'pairing-history.csv');
      $('#view').insertAdjacentHTML('beforeend', panel('<h3>Pairing attempt history</h3><p class="hint">Successes and failures are recorded without pairing codes or email addresses.</p>' + pairTable));
    } catch (e) { reportFailure('loadPairingHistory', e, { notify: false }); /* pairing history is supplementary */ }
  }
  $('#testmail').onclick = async () => {
    try { const r = await api('testAlert'); if (r.sent === false) { toast('Test alert could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Test alert sent to ' + r.to, 'success'); }
    catch (e) { reportFailure('loadPhone', e, { notify: false }); msg(e.message); }
  };
  if ($('#savemail')) $('#savemail').onclick = async () => {
    try { await setDoc(doc(db, 'users', user.uid), { alertsEnabled: $('#alertson').checked, alertEmail: $('#alertmail').value.trim(), updatedAt: Date.now() }, { merge: true }); toast('Email alert settings saved.', 'success'); }
    catch (e) { reportFailure('saveEmailSettings', e, { notify: false }); toast('Could not save email settings: ' + e.message, 'error'); }
  };
  $('#view').onclick = async e => {
    const t = e.target.closest('button'); if (!t) return;
    const v = key => $(`[${key}="${t.dataset[key.replace('data-', '')]}"]`);
    try {
      if (t.dataset.savename) { const nm = v('data-name').value.trim(); if (nm) await updateDoc(doc(db, 'devices', t.dataset.savename), { name: nm }); toast('Renamed. The phone adopts the new name on its next sync.', 'success'); }
      else if (t.dataset.savealerts) { const id = t.dataset.savealerts; await updateDoc(doc(db, 'devices', id), { alerts: { lowBattery: Math.max(0, +document.querySelector(`[data-low="${id}"]`).value || 0), offlineMin: Math.max(0, +document.querySelector(`[data-off="${id}"]`).value || 0), leftBehindMinutes: Math.max(1, +document.querySelector(`[data-left="${id}"]`).value || 120) } }); toast('Alert settings saved.', 'success'); }
      else if (t.dataset.pinResetApprove) {
        if (!registeredOwner) throw new Error('Only the registered owner can approve PIN recovery.');
        const deviceId = t.dataset.pinResetDevice, requestId = t.dataset.pinResetApprove;
        const deviceName = devices[deviceId]?.name || deviceId;
        if (!confirm(`Approve a new local settings PIN for ${deviceName}? The old PIN will remain secret and cannot be recovered.`)) return;
        await updateDoc(doc(db, 'devices', deviceId, 'pinResetRequests', requestId), {
          status: 'approved', approvedAt: Timestamp.now(), approvedByUid: user.uid
        });
        toast('PIN recovery approved. The phone can now set a new PIN.', 'success');
        await phonesView();
      }
      else if (t.dataset.shareRemoveUid) {
        if (!confirm('Remove this person’s access to the selected phone?')) return;
        await api('revokeShare', { deviceId: t.dataset.shareRemoveDevice, uid: t.dataset.shareRemoveUid });
        toast('Shared access removed.', 'success');
        await phonesView();
      }
    } catch (err) { reportFailure('saveSettings', err, { notify: false }); toast('Could not save: ' + err.message, 'error'); }
  };
}

/* ---------- live notifications drawer ---------- */
function renderDrawer() {
  const list = Object.values(liveNotes).flat().sort((a, b) => n(b.timestamp) - n(a.timestamp)).slice(0, 100);
  const seen = n(store_.get(K.seen)), open = !$('#drawer').hidden;
  const unread = list.filter(r => n(r.timestamp) > seen).length;
  const b = $('#bellbadge'); b.textContent = unread > 99 ? '99+' : unread; b.hidden = open || !unread;
  if (open && list.length) store_.set(K.seen, String(n(list[0].timestamp)));
  $('#drawerlist').innerHTML = list.length ? list.map(r => { const watched = Number(r.watchMatchCount || (r.watchRuleIds || []).length) > 0 || !!r.watch?.ruleId; return `<div class="nrow${watched ? ' watched' : ''}"><div class="d">${esc(String(r.time || '').slice(0, 5))}<br><span class="hint">${esc(String(r.date || '').slice(5))}</span></div><div><div class="a">${esc(r.appName || r.package)}` +
    (watched ? '<span class="watch-match-badge">★ Watchlist match</span>' : '') + (multi() ? `<span class="chip">${esc(devName(r.deviceId))}</span>` : '') + '</div>' + (r.title ? `<div>${esc(r.title)}</div>` : '') + (r.text ? `<div class="m x">${esc(r.text)}</div>` : '') + '</div></div>'; }).join('')
    : '<p class="empty">No notifications yet. Grant notification access in the phone app’s Settings screen.</p>';
}

/* ---------- loading ---------- */
const ymdAgo = k => { const d = new Date(); d.setDate(d.getDate() - k); return ymd(d); };
async function loadRaw(id, hours) {
  const s = (store[id] ||= {}); s.rawHours = Math.max(s.rawHours || 0, hours);
  const snap = await getDocs(query(collection(db, 'devices', id, 'samples'), where('timestamp', '>=', Date.now() - s.rawHours * 3.6e6), orderBy('timestamp', 'desc'), limit(s.rawHours > 24 ? 20000 : 6000)));
  s.samples = snap.docs.map(d => d.data()).reverse();
}
async function loadHourly(id, daysBack) {
  const s = (store[id] ||= {}); s.hourlyDays = Math.max(s.hourlyDays || 0, daysBack);
  const snap = await getDocs(query(collection(db, 'devices', id, 'usage_hourly'), where('timestamp', '>=', Date.now() - s.hourlyDays * 864e5)));
  s.hourly = snap.docs.map(d => d.data());
}
async function loadDevice(id) {
  try {
    const s = (store[id] ||= {}), dref = doc(db, 'devices', id), cut = customStart || ymdAgo(30);
    s.rawHours = Math.max(24, s.rawHours || 0); s.hourlyDays = Math.max(2, s.hourlyDays || 0);
    const [u, sc, r] = await Promise.all([
      getDocs(query(collection(dref, 'usage'), where('date', '>=', cut))),
      getDocs(query(collection(dref, 'screen'), where('date', '>=', cut))),
      getDocs(query(collection(dref, 'rollup_hour'), where('timestamp', '>=', Date.now() - 30 * 864e5)))]);
    s.usage = u.docs.map(d => d.data()); s.screen = sc.docs.map(d => d.data()); s.rollup = r.docs.map(d => d.data());
    await Promise.all([loadRaw(id, s.rawHours), loadHourly(id, s.hourlyDays)]);
  } catch (error) { reportFailure('loadDevice:' + id, error, { notify: false }); throw error; }
}
function rebuild() {
  const out = { appUsage: [], screen: [], device: [], hourly: [] };
  scope().forEach(id => {
    const s = store[id]; if (!s) return;
    (s.usage || []).forEach(r => out.appUsage.push({ ...r, deviceId: id }));
    (s.screen || []).forEach(r => out.screen.push({ ...r, deviceId: id }));
    (s.hourly || []).forEach(r => out.hourly.push({ ...r, deviceId: id }));
    const raw = s.samples || [], rawStart = raw.length ? ts(raw[0]) : Infinity;
    (s.rollup || []).filter(r => ts(r) < rawStart).forEach(r => out.device.push({ ...r, deviceId: id }));   // hourly averages where raw samples are gone
    raw.forEach(r => out.device.push({ ...r, deviceId: id }));
  });
  const by = {}, mk = d => (by[d] ||= { date: d, totalAppUsageMin: 0, totalScreenMin: 0, unlocks: 0, apps: {}, calendarEvents: 0, chargingSessions: 0 });
  out.appUsage.forEach(r => { const x = mk(r.date); x.totalAppUsageMin += n(r.usageSec) / 60; const k = r.appName || r.package; x.apps[k] = (x.apps[k] || 0) + n(r.usageSec); });
  out.screen.forEach(r => { const x = mk(r.date); x.totalScreenMin += n(r.screenSec) / 60; x.unlocks += n(r.unlocks); });
  (cal || []).forEach(e => { if (by[e.date]) by[e.date].calendarEvents++; });
  scope().forEach(id => { let prev = null; out.device.filter(r => r.deviceId === id).sort((a, b) => ts(a) - ts(b)).forEach(r => { if (prev !== null && !prev && n(r.charging) === 1) mk(r.date).chargingSessions++; prev = n(r.charging) === 1; }); });
  out.summary = Object.values(by).map(x => ({ ...x, topApp: Object.entries(x.apps).sort((a, b) => b[1] - a[1]).map(e => e[0])[0] || '' }));
  out.calendar = cal || [];
  data = out;
}

/* ---------- views / render ---------- */
/* ---------- coordinates-only location dashboard ---------- */
function haversine(a, b) {
  const rad = x => x * Math.PI / 180, R = 6371000;
  const dLat = rad(b.lat-a.lat), dLng = rad(b.lng-a.lng);
  const x = Math.sin(dLat/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLng/2)**2;
  return 2*R*Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
}
const coordinateText = p => `${Number(p.lat).toFixed(6)}, ${Number(p.lng).toFixed(6)}`;
async function copyText(text) { try { await navigator.clipboard.writeText(text); toast('Copied to clipboard.', 'success'); } catch (error) { reportFailure('copyText', error, { notify: false }); toast('Clipboard access was blocked by this browser.', 'error'); } }
async function locationView() {
  const id = primary(); if (!id) return setView(noPhones());
  setView('<div class="cards"><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>'));
  try {
    const d = devices[id] || {}, pos = d.lastKnownLocation || null;
    const date = today();
    const [daySnap, zoneSnap] = await Promise.all([
      getDoc(doc(db, 'devices', id, 'locations_daily', date)),
      getDocs(collection(db, 'devices', id, 'geofences'))
    ]);
    const fixes = (daySnap.exists() ? (daySnap.data().fixes || []) : []).slice().sort((a,b)=>n(a.t)-n(b.t));
    let distance = 0; for (let i=1;i<fixes.length;i++) distance += haversine(fixes[i-1], fixes[i]);
    const last = pos || fixes[fixes.length-1] || null;
    const zones = zoneSnap.docs.map(x=>({id:x.id,...x.data()}));
    const shares = Array.isArray(d.activeShares) ? d.activeShares : [];
    const latest = last ? panel(`<h3>Latest coordinates</h3><div class=\"kvs\"><div class=\"kv\"><span>Latitude, longitude</span><b class=\"coord\">${esc(coordinateText(last))}</b></div><div class=\"kv\"><span>Accuracy</span><b>${Math.round(n(last.acc))} m</b></div><div class=\"kv\"><span>Speed</span><b>${(n(last.speed)*3.6).toFixed(1)} km/h</b></div><div class=\"kv\"><span>Fix time</span><b>${(last.ts || last.t) ? `${new Date(n(last.ts || last.t)).toLocaleString()} · ${ago(n(last.ts || last.t))}` : '—'}</b></div><div class=\"kv\"><span>Source</span><b>${esc(last.source || 'unknown')}</b></div></div><button id=\"copyLatest\">Copy coordinates</button>`) : empty('No position reported yet. Grant location access in Android Location setup, then enable normal/live/lost tracking.');
    const rows = fixes.map(f=>[new Date(n(f.t)).toLocaleTimeString(), `<span class=\"coord\">${esc(coordinateText(f))}</span>`, `${Math.round(n(f.acc))} m`, `${(n(f.speed)*3.6).toFixed(1)} km/h`, esc(f.source || 'GPS'), esc(f.activity || 'unknown'), `<button data-copy=\"${esc(coordinateText(f))}\">Copy</button>`]);
    const zonesHtml = zones.map(z=>[esc(z.name || z.id), `<span class=\"coord\">${Number(z.lat).toFixed(6)}, ${Number(z.lng).toFixed(6)}</span>`, `${n(z.radius)} m`, z.enabled === false ? 'Off' : 'On', `<button data-zone-delete=\"${esc(z.id)}\">Delete</button>`]);
    const shareHtml = shares.map(sh=>[new Date(n(sh.createdAt)).toLocaleString(), new Date(n(sh.expiresAt)).toLocaleString(), sh.revoked ? 'Revoked' : n(sh.expiresAt)>Date.now() ? 'Active' : 'Expired', sh.revoked || n(sh.expiresAt)<=Date.now() ? '—' : `<button data-share-revoke=\"${esc(sh.tokenId)}\">Revoke</button>`]);
    setView(latest + panel(`<h3>Today's location history</h3><p class=\"hint\">${fixes.length} fixes · approximate trail distance ${(distance/1000).toFixed(2)} km. Coordinates only; no map or geocoding.</p>${table(['Time','Coordinates','Accuracy','Speed','Source','Activity',''], rows)}`) +
      panel('<h3>Geofences</h3><p class=\"hint\">Set a circular zone by entering coordinates or filling from the phone’s current position. Alerts are sent on enter and leave.</p>' +
        '<div class=\"formgrid\"><label>Name<input id=\"zoneName\" maxlength=\"60\" placeholder=\"Home\"></label><label>Latitude<input id=\"zoneLat\" type=\"number\" min=\"-90\" max=\"90\" step=\"any\" placeholder=\"e.g. 26.2\"></label><label>Longitude<input id=\"zoneLng\" type=\"number\" min=\"-180\" max=\"180\" step=\"any\" placeholder=\"e.g. 92.8\"></label><label>Radius (metres)<input id=\"zoneRadius\" type=\"number\" min=\"0.1\" step=\"any\" value=\"150\"></label></div><div class=\"actions\"><button id=\"useCurrent\">Use phone current position</button><button id=\"saveZone\" class=\"primary\">Save geofence</button></div>' + table(['Zone','Coordinates','Radius','Enabled',''], zonesHtml)) +
      panel('<h3>Temporary coordinate sharing</h3><p class=\"hint\">Anyone who has the link can see only the latest coordinates until expiry or revocation. Choose 1, 6 or 24 hours.</p><div class=\"actions\">' + sel_('shareHours', [[1,'1 hour'],[6,'6 hours'],[24,'24 hours']], 1) + '<button id=\"createShare\">Create share link</button></div><p id=\"shareLink\" class=\"coord\">' + esc(lastShareLink) + '</p>' + table(['Created','Expires','Status',''], shareHtml)));
    if ($('#copyLatest')) $('#copyLatest').onclick=()=>copyText(coordinateText(last));
    $('#view').querySelectorAll('[data-copy]').forEach(b=>b.onclick=()=>copyText(b.dataset.copy));
    $('#useCurrent').onclick=()=>{if(!pos)return toast('No current phone position is available.', 'error');$('#zoneLat').value=pos.lat;$('#zoneLng').value=pos.lng;toast('Coordinates filled from the phone position.', 'success');};
    $('#saveZone').onclick=async()=>{try{await api('setGeofence',{deviceId:id,name:$('#zoneName').value,lat:+$('#zoneLat').value,lng:+$('#zoneLng').value,radius:+$('#zoneRadius').value});toast('Geofence saved. The phone will refresh registered zones on its next sync.', 'success');locationView();}catch(e){reportFailure('saveGeofence:' + id, e, { notify: false });toast('Could not save geofence: '+e.message, 'error');}};
    $('#view').querySelectorAll('[data-zone-delete]').forEach(b=>b.onclick=async()=>{try{await api('deleteGeofence',{deviceId:id,id:b.dataset.zoneDelete});toast('Geofence deleted.', 'success');locationView();}catch(e){reportFailure('deleteGeofence:' + id, e, { notify: false });toast('Could not delete geofence: ' + e.message, 'error');}});
    $('#createShare').onclick=async()=>{try{const r=await api('createShare',{deviceId:id,hours:+$('#shareHours').value});const url=new URL('share.html',location.href);url.searchParams.set('token',r.token);lastShareLink=url.toString();$('#shareLink').textContent=lastShareLink;await copyText(lastShareLink);toast('Share link created and copied.', 'success');}catch(e){reportFailure('createShare:' + id, e, { notify: false });toast('Share creation failed: '+e.message, 'error');}};
    $('#view').querySelectorAll('[data-share-revoke]').forEach(b=>b.onclick=async()=>{try{await api('revokeLocationShare',{deviceId:id,tokenId:b.dataset.shareRevoke});toast('Share link revoked.', 'success');locationView();}catch(e){reportFailure('revokeLocationShare:' + id, e, { notify: false });msg('Could not revoke share link: ' + e.message);}});
  } catch(e) { reportFailure('locationView', e, { notify: false }); setView(empty('Could not load location data: '+e.message)); }
}

/* ---------- daily activity, period comparisons, and named places ---------- */
async function activityView() {
  const id=primary(); if(!id)return setView(noPhones());
  setView('<div class="cards"><div class="skeleton"></div><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>'));
  try {
    const [activitySnap, placesSnap]=await Promise.all([getDocs(collection(db,'devices',id,'activity_daily')),getDocs(collection(db,'devices',id,'places'))]);
    const rows=activitySnap.docs.map(x=>({id:x.id,...x.data()})).sort((a,b)=>String(a.date||a.id).localeCompare(String(b.date||b.id))).slice(-365);
    const todayDate=new Date(); const start=new Date(todayDate);
    if(activityRange==='day'){} else if(activityRange==='week'){start.setDate(start.getDate()-6);} else {start.setDate(1);}
    const prevStart=new Date(start); if(activityRange==='day') prevStart.setDate(prevStart.getDate()-1); else if(activityRange==='week') prevStart.setDate(prevStart.getDate()-7); else {prevStart.setMonth(prevStart.getMonth()-1);prevStart.setDate(1);}
    const daysN=Math.floor((todayDate-start)/86400000)+1;
    const key=d=>ymd(d), current=rows.filter(r=>r.date>=key(start)&&r.date<=today()), previous=rows.filter(r=>r.date>=key(prevStart)&&r.date<key(start));
    const totals=arr=>({steps:sum(arr,r=>n(r.steps)),dist:sum(arr,r=>n(r.distanceMeters))});
    const cur=totals(current),prev=totals(previous),pct=(a,b)=>b>0?((a-b)/b*100):null;
    const avgSteps=current.length?Math.round(cur.steps/daysN):0, avgDist=current.length?cur.dist/daysN:0;
    const delta=pct(cur.steps,prev.steps), deltaText=delta===null?'No previous-period data':`${delta>=0?'+':''}${delta.toFixed(1)}% vs previous ${activityRange}`;
    const distDelta=pct(cur.dist,prev.dist), distDeltaText=distDelta===null?'No previous-period data':`${distDelta>=0?'+':''}${distDelta.toFixed(1)}% vs previous ${activityRange}`;
    const places=placesSnap.docs.map(x=>({id:x.id,...x.data()}));
    const items=places.map(pl=>`<div class=\"nbar\"><span><b>${esc(pl.label||pl.id)}</b> · ${(n(pl.totalMinutes)/60).toFixed(1)} h dwell · ${Number(pl.lat||0).toFixed(5)}, ${Number(pl.lng||0).toFixed(5)}</span><input data-place-label=\"${esc(pl.id)}\" maxlength=\"60\" value=\"${esc(pl.label||'')}\"><button data-place-save=\"${esc(pl.id)}\">Rename</button></div>`).join('')||'<p class=\"empty\">No stationary places detected yet.</p>';
    setView(panel('<h3>Activity</h3><div class=\"periods\"><button data-period=\"day\" class=\"'+(activityRange==='day'?'on':'')+'\">Day</button><button data-period=\"week\" class=\"'+(activityRange==='week'?'on':'')+'\">Week</button><button data-period=\"month\" class=\"'+(activityRange==='month'?'on':'')+'\">Month</button></div><p class=\"hint\">Health Connect history where access is granted; phone step counter and GPS-trail distance are fallbacks.</p>')+
      `<div class=\"cards\">${card('Steps',cur.steps.toLocaleString(),deltaText)}${card('Distance',(cur.dist/1000).toFixed(2)+' km',`${(avgDist/1000).toFixed(2)} km average per day · ${distDeltaText}`)}${card('Average steps',avgSteps.toLocaleString(),'per calendar day in selected period')}${card('Previous steps',prev.steps.toLocaleString(),'immediately preceding period')}</div>`+
      box('activityChart','Daily steps and distance')+panel('<h3>Daily steps and distance</h3>'+table(['Date','Steps','Distance (km)','Source'], current.map(r=>[esc(r.date||r.id),n(r.steps).toLocaleString(),(n(r.distanceMeters)/1000).toFixed(2),esc(r.source||'unknown')]),'steps-distance.csv'))+panel('<h3>Detected places</h3><p class=\"hint\">Places are coordinate clusters of stationary periods. Rename them here; no map is used.</p>'+items));
    $('#view').querySelectorAll('[data-period]').forEach(b=>b.onclick=()=>{activityRange=b.dataset.period;activityView();});
    $('#view').querySelectorAll('[data-place-save]').forEach(b=>b.onclick=async()=>{const placeId=b.dataset.placeSave,label=document.querySelector(`[data-place-label=\"${placeId}\"]`).value.trim();try{await api('renamePlace',{deviceId:id,placeId,label});toast('Place renamed.', 'success');activityView();}catch(e){reportFailure('renamePlace:' + id, e, { notify: false });toast('Rename failed: '+e.message, 'error');}});
    const chartRows = activityRange === 'day'
      ? rows.filter(r => (r.date || r.id) === today())
      : activityRange === 'week'
        ? rows.filter(r => r.date >= key(start) && r.date <= today())
        : rows.filter(r => r.date >= key(start) && r.date <= today());
    chart('activityChart','bar',chartRows.map(r=>r.date||r.id),[
      {label:'Steps',data:chartRows.map(r=>n(r.steps)),yAxisID:'y'},
      {label:'Distance km',data:chartRows.map(r=>+(n(r.distanceMeters)/1000).toFixed(2)),yAxisID:'y1'}
    ],{scales:{y:{beginAtZero:true,title:{display:true,text:'Steps'}},y1:{beginAtZero:true,position:'right',grid:{drawOnChartArea:false},title:{display:true,text:'Distance (km)'}}}});
  } catch(e){reportFailure('activityView', e, { notify: false });setView(empty('Could not load activity data: '+e.message));}
}

/* ---------- Settings: alerts, usage limits, weekly summary, collection cadence and data health ---------- */
const LIVE_OPTIONS = [[5, 'Every 5 seconds'], [10, 'Every 10 seconds'], [15, 'Every 15 seconds'], [30, 'Every 30 seconds'], [60, 'Every 60 seconds']];
const IDLE_OPTIONS = [[1, 'Every 1 minute'], [2, 'Every 2 minutes'], [5, 'Every 5 minutes'], [10, 'Every 10 minutes'], [15, 'Every 15 minutes']];
const FREQ_OPTIONS = [[15, 'Every 15 minutes'], [30, 'Every 30 minutes'], [60, 'Every hour'], [180, 'Every 3 hours'], [480, 'Every 8 hours']];
const FULL_SYNC_HEALTH_TYPES = new Set(['appUsage', 'screenTime', 'calendar', 'location', 'stepsDistance', 'alerts']);
const HEALTH_TYPES = [
  ['statusBattery', 'Status / battery', 'frequency'], ['appUsage', 'App usage', 'frequency'], ['screenTime', 'Screen time', 'frequency'],
  ['calendar', 'Calendar', 'frequency'], ['notifications', 'Notifications', 'frequency'], ['location', 'Location', 'frequency'],
  ['stepsDistance', 'Steps / distance', 'frequency'], ['volume', 'Volume', 'frequency'], ['geofenceEvents', 'Geofence events', 'event'], ['alerts', 'Alerts', 'frequency']
];
function collectionMode(d) {
  const features = d.health?.features || {};
  if (Number(d.dashboardLiveUntil || 0) > Date.now()) return 'live';
  if (features.liveModeEnabled === true) return 'idle';
  return 'background';
}
function cadenceOption(value, options, fallback) {
  const v = Number(value);
  return options.some(([allowed]) => allowed === v) ? v : fallback;
}
function collectionExpectedMs(d, type) {
  const powerMode = devicePowerMode(d);
  const locationOverride = !!d.lostMode || Number(d.dashboardLiveUntil || 0) > Date.now();
  if (powerMode === 'saver' && type === 'stepsDistance') return 24 * 60 * 60 * 1000;
  if (powerMode === 'saver' && (type === 'appUsage' || type === 'screenTime')) return 30 * 60 * 1000;
  if (powerMode === 'saver' && type === 'location' && !locationOverride) return 30 * 60 * 1000;
  if (powerMode === 'ultra' && type === 'location' && !locationOverride) return 60 * 60 * 1000;
  const mode = collectionMode(d);
  let intervalMs = mode === 'live'
    ? Math.max(60000, cadenceOption(d.collectionLiveSeconds, LIVE_OPTIONS, 15) * 1000)
    : mode === 'idle'
      ? cadenceOption(d.collectionIdleMinutes, IDLE_OPTIONS, 1) * 60000
      : cadenceOption(d.collectionFrequencyMinutes, FREQ_OPTIONS, 15) * 60000;
  // These streams are produced by the full sync, which runs every 20 live/idle ticks.
  if ((mode === 'live' || mode === 'idle') && FULL_SYNC_HEALTH_TYPES.has(type)) intervalMs *= 20;
  return intervalMs;
}
function formatExpected(ms) {
  if (ms < 60000) return `every ${Math.max(5, Math.round(ms / 1000))} s`;
  const minutes = ms / 60000;
  return Number.isInteger(minutes) ? `every ${minutes} min` : `about every ${minutes.toFixed(1)} min`;
}
function healthCause(d, type) {
  const h = d.health || {}, p = h.permissions || {}, f = h.features || {};
  if (p.notificationsAllowed === false) return 'The persistent tracking notification is blocked; enable Activity Tracker notifications in Android Settings.';
  if (type === 'calendar' && p.calendarAccess === false) return 'Calendar read permission is not granted in Android Settings.';
  if (type === 'notifications' && f.notificationCaptureEnabled === false) return 'Notification capture is switched off on the phone.';
  if (type === 'notifications' && p.notificationListenerEnabled === false) return 'Notification access was revoked in Android Settings.';
  if ((type === 'appUsage' || type === 'screenTime') && p.usageAccess === false) return 'Usage access was revoked in Android Settings.';
  if (type === 'location' && (p.locationAllTimeGranted === false || f.locationTrackingEnabled === false)) return 'Allow location all the time and check the phone feature setting.';
  if (type === 'stepsDistance' && p.healthConnectGranted === false) return 'Health Connect access is unavailable; step-counter/GPS fallbacks may still report.';
  if (p.batteryOptimizationExempt === false) return 'Battery optimization may be stopping background collection.';
  if (!d.lastSeen || Date.now() - d.lastSeen > 3 * collectionExpectedMs(d, type)) return 'Phone may be offline.';
  return 'Check permissions, the phone feature switch, and battery optimization.';
}
function healthRowsForDevice(id, d) {
  const h = d.health || {}, last = h.lastSuccess || {}, permissions = h.permissions || {}, features = h.features || {};
  const mode = collectionMode(d);
  return HEALTH_TYPES.map(([key, label, cadence]) => {
    const ultraPaused = devicePowerMode(d) === 'ultra' && ['appUsage','screenTime','calendar','notifications','volume','stepsDistance'].includes(key);
    if (ultraPaused) return `<div class="health-row"><b>${esc(label)}</b><span>Collection is paused by Ultra Saver<br><small>Expected: paused in Ultra Saver</small></span><span class="health-state unknown">Paused</span><span class="health-cause">Switch to Normal or Battery Saver to resume this stream.</span></div>`;
    const at = Number(last[key] || 0), expectedMs = cadence === 'event' ? 24 * 60 * 60 * 1000 : collectionExpectedMs(d, key);
    const ageMs = at ? Date.now() - at : Infinity;
    const trackingBlocked = permissions.notificationsAllowed === false;
    const disabled = (key === 'notifications' && (features.notificationCaptureEnabled === false || permissions.notificationListenerEnabled === false)) ||
      (key === 'calendar' && permissions.calendarAccess === false) ||
      ((key === 'appUsage' || key === 'screenTime') && permissions.usageAccess === false) ||
      (key === 'location' && (permissions.locationAllTimeGranted === false || features.locationTrackingEnabled === false));
    const state = trackingBlocked ? 'bad' : disabled ? 'unknown' : cadence === 'event' && !at ? 'good' : !at ? 'unknown' : ageMs > expectedMs * 3 ? 'bad' : ageMs > expectedMs ? 'warn' : 'good';
    const stateText = trackingBlocked ? 'Tracking notification blocked' : disabled ? 'Not enabled / permission needed' : cadence === 'event' && !at ? 'No transition yet' : !at ? 'Waiting for first data' : state === 'bad' ? 'Stalled' : state === 'warn' ? 'Late' : 'Healthy';
    const expectedText = cadence === 'event' ? 'after a zone transition' : `${formatExpected(expectedMs)} (${mode})`;
    const cause = state === 'bad' || (state === 'unknown' && disabled) ? healthCause(d, key) : cadence === 'event' && !at ? 'No geofence transition has occurred yet.' : '';
    return `<div class="health-row"><b>${esc(label)}</b><span>Last arrived: ${esc(at ? ago(at) : 'never')}<br><small>Expected: ${expectedText}</small></span><span class="health-state ${state}">${stateText}</span><span class="health-cause">${esc(cause)}</span></div>`;
  }).join('');
}
function healthPanel() {
  if (!Object.keys(devices).length) return empty('Pair a phone to see data health.');
  return Object.keys(devices).map(id => `<section class="settings-section"><h3>${esc(devName(id))}</h3><div class="health-list">${healthRowsForDevice(id, devices[id])}</div></section>`).join('');
}
function appChoiceList(current, deviceId) {
  const apps = new Map();
  const rows = store[deviceId]?.usage || data.appUsage.filter(r => r.deviceId === deviceId);
  rows.forEach(r => { const pkg = String(r.package || ''); if (pkg) apps.set(pkg, r.appName || pkg); });
  if (current && !apps.has(current)) apps.set(current, current);
  return '<option value="">Choose an app</option>' + [...apps.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([pkg, label]) => `<option value="${esc(pkg)}" ${pkg === current ? 'selected' : ''}>${esc(label)} · ${esc(pkg)}</option>`).join('');
}
function currentLimitUsage(rule) {
  const day = today(), s = store[rule.deviceId] || {};
  const rows = rule.type === 'screenTime'
    ? (s.screen || data.screen.filter(r => r.deviceId === rule.deviceId)).filter(r => r.date === day)
    : (s.usage || data.appUsage.filter(r => r.deviceId === rule.deviceId)).filter(r => r.date === day && r.package === rule.appPackage);
  return rule.type === 'screenTime' ? sum(rows, r => n(r.screenSec)) / 60 : sum(rows, r => n(r.usageSec)) / 60;
}
function renderRuleRows() {
  const deviceOpts = Object.keys(devices).map(id => `<option value="${esc(id)}">${esc(devName(id))}</option>`).join('');
  return settingsRules.map((r, i) => {
    const current = currentLimitUsage(r);
    return `<div class="rule-row" data-rule="${i}">
      <label>Phone<select data-rule-field="deviceId" data-index="${i}">${deviceOpts.replace(`value="${esc(r.deviceId)}"`, `value="${esc(r.deviceId)}" selected`)}</select></label>
      <label>Rule<select data-rule-field="type" data-index="${i}"><option value="screenTime" ${r.type === 'screenTime' ? 'selected' : ''}>Daily total screen time</option><option value="app" ${r.type === 'app' ? 'selected' : ''}>Per-app usage</option></select></label>
      <label>App<select data-rule-field="appPackage" data-index="${i}" ${r.type !== 'app' ? 'disabled' : ''}>${appChoiceList(r.appPackage, r.deviceId)}</select></label>
      <label>Limit (min)<input type="number" min="10" max="1440" data-rule-field="limitMinutes" data-index="${i}" value="${Number(r.limitMinutes) || 120}"></label>
      <div class="rule-action"><label class="sw"><input type="checkbox" data-rule-field="enabled" data-index="${i}" ${r.enabled === true ? 'checked' : ''}><span class="knob"></span><span>On</span></label><small>Today: ${Math.round(current)} / ${Number(r.limitMinutes) || 120} min</small> <button data-rule-remove="${i}" class="danger">Remove</button></div>
    </div>`;
  }).join('') || '<p class="empty">No usage-limit rules yet. Add a screen-time or app limit. All rules are OFF until enabled.</p>';
}
function cadenceChangedMeta(d) {
  const by = d.collectionChangedBy === 'phone' ? 'the phone' : 'the dashboard';
  return `Last changed from ${by}, ${ago(Number(d.collectionChangedAt) || 0)}`;
}
function refreshCadenceCards() {
  Object.keys(devices).forEach(id => {
    const d = devices[id];
    const meta = document.querySelector(`[data-cadence-meta="${CSS.escape(id)}"]`);
    if (meta) meta.textContent = cadenceChangedMeta(d);
    const card = document.querySelector(`[data-cadence-card="${CSS.escape(id)}"]`);
    if (!card) return;
    const notice = card.querySelector('[data-phone-notice]');
    if (d.collectionChangedBy === 'phone' && !notice) {
      const p = document.createElement('p'); p.className = 'cadence-phone-notice'; p.dataset.phoneNotice = id;
      p.textContent = 'This phone changed its collection frequency.'; card.querySelector('.cadence-meta')?.after(p);
    } else if (d.collectionChangedBy !== 'phone' && notice) notice.remove();
    const values = cadenceValuesFromInputs(id);
    const live = cadenceOption(d.collectionLiveSeconds, LIVE_OPTIONS, 15);
    const idle = cadenceOption(d.collectionIdleMinutes, IDLE_OPTIONS, 1);
    const bg = cadenceOption(d.collectionFrequencyMinutes, FREQ_OPTIONS, 15);
    const els = { live: $('#freq-live-' + id), idle: $('#freq-idle-' + id), bg: $('#freq-bg-' + id) };
    const overridden = devicePowerMode(d) === 'saver' || devicePowerMode(d) === 'ultra';
    if (els.live) { els.live.value = String(live); els.live.disabled = overridden; }
    if (els.idle) { els.idle.value = String(idle); els.idle.disabled = overridden; }
    if (els.bg) { els.bg.value = String(bg); els.bg.disabled = overridden; }
    let overrideNote = card.querySelector('[data-power-override]');
    if (overridden && !overrideNote) { overrideNote = document.createElement('p'); overrideNote.className = 'cadence-phone-notice'; overrideNote.dataset.powerOverride = 'true'; card.querySelector('.cadence-meta')?.after(overrideNote); }
    if (overrideNote) { if (overridden) overrideNote.textContent = `Overridden by ${powerModeLabel(devicePowerMode(d))}. Saved intervals are retained and apply again in Normal mode.`; else overrideNote.remove(); }
    const estimate = $('#cadence-estimate-' + id);
    if (estimate) estimate.innerHTML = cadenceEstimateHtml(live, idle, bg);
  });
}

async function settingsView() {
  setView('<div class="cards"><div class="skeleton"></div><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>'));
  try {
    const snap = registeredOwner ? await getDoc(doc(db, 'users', user.uid)) : null;
    await Promise.all(Object.keys(devices).map(id => loadDevice(id)));
    ownerSettings = snap && snap.exists() ? snap.data() : {};
    settingsReady = true;
    settingsRules = Array.isArray(ownerSettings.usageLimitRules) ? ownerSettings.usageLimitRules.map(r => ({ ...r })) : [];
    const masterOn = ownerSettings.alertsEnabled !== false;
    const frequencyCards = Object.keys(devices).map(id => {
      const d = devices[id];
      const live = LIVE_OPTIONS.some(x => x[0] === Number(d.collectionLiveSeconds)) ? Number(d.collectionLiveSeconds) : 15;
      const idle = IDLE_OPTIONS.some(x => x[0] === Number(d.collectionIdleMinutes)) ? Number(d.collectionIdleMinutes) : 1;
      const background = FREQ_OPTIONS.some(x => x[0] === Number(d.collectionFrequencyMinutes)) ? Number(d.collectionFrequencyMinutes) : 15;
      const overridden = devicePowerMode(d) === 'saver' || devicePowerMode(d) === 'ultra';
      return `<section class="cadence-device" data-cadence-card="${esc(id)}"><h4>${esc(devName(id))}</h4><div class="cadence-meta" data-cadence-meta="${esc(id)}">${cadenceChangedMeta(d)}</div>${d.collectionChangedBy === 'phone' ? '<p class="cadence-phone-notice" data-phone-notice="' + esc(id) + '">This phone changed its collection frequency.</p>' : ''}${overridden ? `<p class="cadence-phone-notice">Overridden by ${powerModeLabel(devicePowerMode(d))}. Saved intervals are retained and apply again in Normal mode.</p>` : ''}<div class="cadence-grid">
        <label>Live — dashboard open${sel_('freq-live-' + id, LIVE_OPTIONS, live, overridden)}<small>Collection checks while this dashboard is open and its Live switch is on. Minimum 5 seconds; unchanged fast status data keeps a 60-second write floor.</small></label>
        <label>Idle — dashboard closed, tracking service running${sel_('freq-idle-' + id, IDLE_OPTIONS, idle, overridden)}<small>Used when the dashboard is closed and the phone's Always-on foreground sync service remains active.</small></label>
        <label>Background fallback${sel_('freq-bg-' + id, FREQ_OPTIONS, background, overridden)}<small>WorkManager when the faster foreground tracking service is not running. Android requires at least 15 minutes.</small></label>
      </div><div class="cadence-estimate" id="cadence-estimate-${esc(id)}">${cadenceEstimateHtml(live, idle, background)}</div></section>`;
    }).join('') || '<p class="empty">Pair a phone to set its collection frequency.</p>';
    const weekdays = [['0','Sunday'],['1','Monday'],['2','Tuesday'],['3','Wednesday'],['4','Thursday'],['5','Friday'],['6','Saturday']];
    const hours = Array.from({ length: 24 }, (_, i) => [String(i), `${String(i).padStart(2,'0')}:00`]);
    if (!registeredOwner) {
      setView(
        panel('<div class="settings-section"><h3>Collection frequency</h3><p class="hint">Choose separate intervals for dashboard-open Live, dashboard-closed Idle while the foreground tracking service is running, and background fallback. The persistent tracking notification remains visible whenever monitoring runs.</p>' + frequencyCards + '<div class="actions"><button id="settings-save-frequency" class="primary">Save collection settings</button><button id="settings-reset-frequency">Reset to defaults</button></div></div>') +
        panel('<div class="settings-section"><h3>Test e-mail alerts</h3><p class="hint">Test emails are sent to the Google account currently signed in. Account-wide usage rules and scheduled weekly-summary preferences are managed by registered owners; the weekly test summary includes only phones shared with you.</p><div class="actions"><button id="settings-test-alert">Send test alert</button><button id="settings-test-usage">Send test usage-limit email</button><button id="settings-test-weekly">Send test weekly summary</button></div></div>') +
        panel('<div class="settings-section"><h3>Appearance</h3><p class="hint">Theme preference is stored in this browser. System theme is used until you choose Light or Dark.</p><button id="settings-theme">Use ' + (document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark') + ' theme</button></div>') +
        panel('<div class="settings-section"><h3>Data health</h3><p class="hint">Green = on time; amber = late; red = stalled after more than three expected intervals. Permission and battery-saving hints appear when known.</p><div id="settings-health-content">' + healthPanel() + '</div></div>') +
        diagnosticsPanelHtml()
      );
      bindDiagnosticsPanel();
      $('#settings-test-alert').onclick = async () => { try { const r = await api('testAlert'); if (r.sent === false) { toast('Test alert could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Test alert sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testAlert', e, { notify: false }); toast(e.message, 'error'); } };
      $('#settings-test-usage').onclick = async () => { try { const r = await api('testUsageLimit'); if (r.sent === false) { toast('Test usage-limit email could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Test usage-limit email sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testUsageLimit', e, { notify: false }); toast(e.message, 'error'); } };
      $('#settings-test-weekly').onclick = async () => { try { const r = await api('testWeeklySummary'); if (r.sent === false) { toast('Test weekly summary could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Test weekly summary sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testWeeklySummary', e, { notify: false }); toast(e.message, 'error'); } };
      $('#settings-theme').onclick = () => { setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); settingsView(); };
      $('#settings-save-frequency').onclick = saveFrequencies;
      $('#settings-reset-frequency').onclick = resetFrequencies;
      $('#view').querySelectorAll('[id^="freq-live-"],[id^="freq-idle-"],[id^="freq-bg-"]').forEach(el => el.addEventListener('change', () => updateCadenceEstimateFromInputs(el.id)));
      return;
    }
    setView(
      panel('<div class="settings-section"><h3>Email alerts</h3><p class="hint">The existing master switch gates all alert, usage-limit, and weekly-summary email.</p><label class="sw"><input type="checkbox" id="settings-alerts" ' + (masterOn ? 'checked' : '') + '><span class="knob"></span><span>Send alert e-mails</span></label><label>Alert email address<input type="email" id="settings-alert-email" maxlength="254" value="' + esc(ownerSettings.alertEmail || '') + '" placeholder="' + esc(user.email || '') + '"></label><button id="settings-test-alert">Send test alert</button></div>') +
      panel('<div class="settings-section"><h3>Collection frequency</h3><p class="hint">Choose separate intervals for dashboard-open Live, dashboard-closed Idle while the foreground tracking service is running, and background fallback. Intervals shorter than 15 minutes run only while the visible MonitoringService/LiveService is active; WorkManager cannot run below 15 minutes. The persistent tracking notification remains visible whenever monitoring runs.</p>' + frequencyCards + '<div class="actions"><button id="settings-save-frequency" class="primary">Save collection settings</button><button id="settings-reset-frequency">Reset to defaults</button></div></div>') +
      panel('<div class="settings-section"><h3>Usage limits</h3><p class="hint">Off by default. Turn on the master switch and then enable individual rules.</p><label class="sw"><input type="checkbox" id="usage-enabled" ' + (ownerSettings.usageLimitsEnabled === true ? 'checked' : '') + '><span class="knob"></span><span>Enable usage-limit emails</span></label><p class="privacy-note">Privacy: each email contains the phone name, rule/app name, configured limit, minutes used today, local date, a limit-reached notice and a Dashboard settings reminder. It contains no notification text or location.</p><div id="usage-rules">' + renderRuleRows() + '</div><div class="actions"><button id="add-screen-rule">Add screen-time limit</button><button id="add-app-rule">Add app limit</button><button id="save-usage">Save usage limits</button><button id="test-usage-email">Send test email</button></div><p class="hint" id="usage-status"></p></div>') +
      panel('<div class="settings-section"><h3>Weekly summary</h3><p class="hint">Off by default. An hourly Apps Script trigger sends one combined email for all phones at your chosen local day and hour.</p><label class="sw"><input type="checkbox" id="weekly-enabled" ' + (ownerSettings.weeklySummaryEnabled === true ? 'checked' : '') + '><span class="knob"></span><span>Enable weekly summary</span></label><div class="formgrid"><label>Day<select id="weekly-day">' + weekdays.map(([v,l]) => `<option value="${v}" ${Number(ownerSettings.weeklySummaryDay ?? 1) === Number(v) ? 'selected' : ''}>${l}</option>`).join('') + '</select></label><label>Hour<select id="weekly-hour">' + hours.map(([v,l]) => `<option value="${v}" ${Number(ownerSettings.weeklySummaryHour ?? 9) === Number(v) ? 'selected' : ''}>${l}</option>`).join('') + '</select></label><label>Time zone<input id="settings-timezone" value="' + esc(ownerSettings.timeZone || scriptTimeZone || 'UTC') + '" placeholder="Asia/Kolkata"></label></div><p class="privacy-note">Privacy: each summary includes its date range and time zone; per phone it lists screen-time/unlock totals, daily averages and prior-week change, top 5 apps, 3 busiest hours, steps/distance when available, and up to 30 place labels with dwell time. It excludes coordinates, notification text and map links, and ends with the opt-out instruction.</p><button id="test-weekly-summary">Send me a test summary now</button><p class="hint" id="weekly-status"></p></div>') +
      panel('<div class="settings-section"><h3>Appearance</h3><p class="hint">Theme preference is stored in this browser. System theme is used until you choose Light or Dark.</p><button id="settings-theme">Use ' + (document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark') + ' theme</button></div>') +
      panel('<div class="settings-section"><h3>Data health</h3><p class="hint">Green = on time; amber = late; red = stalled after more than three expected intervals. Permission and battery-saving hints appear when known.</p><div id="settings-health-content">' + healthPanel() + '</div></div>') +
      '<div class="actions"><button id="settings-save-all" class="primary">Save settings</button></div>' +
      diagnosticsPanelHtml()
    );
    bindDiagnosticsPanel();
    $('#settings-test-alert').onclick = async () => { try { const r = await api('testAlert'); if (r.sent === false) { toast('Test alert could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Test alert sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testAlert', e, { notify: false }); toast(e.message, 'error'); } };
    $('#settings-theme').onclick = () => { setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); settingsView(); };
    $('#settings-save-frequency').onclick = saveFrequencies;
    $('#settings-reset-frequency').onclick = resetFrequencies;
    $('#view').querySelectorAll('[id^="freq-live-"],[id^="freq-idle-"],[id^="freq-bg-"]').forEach(el => el.addEventListener('change', () => updateCadenceEstimateFromInputs(el.id)));
    $('#add-screen-rule').onclick = () => {
      const id = $('#device').value && $('#device').value !== 'all' ? $('#device').value : primary();
      if (!id) return toast('Pair a phone first.', 'error');
      if (settingsRules.length >= 30) return toast('You can add up to 30 total usage rules.', 'error');
      if (settingsRules.some(r => r.type === 'screenTime' && r.deviceId === id)) return toast('A daily screen-time rule already exists for this phone.', 'error');
      settingsRules.push({ id: newRuleId(), deviceId: id, type: 'screenTime', limitMinutes: 120, enabled: false }); settingsView();
    };
    $('#add-app-rule').onclick = () => {
      if (settingsRules.length >= 30) return toast('You can add up to 30 total usage rules.', 'error');
      if (settingsRules.filter(r => r.type === 'app').length >= 20) return toast('You can add up to 20 app rules.', 'error');
      const id = $('#device').value && $('#device').value !== 'all' ? $('#device').value : primary();
      if (!id) return toast('Pair a phone first.', 'error');
      settingsRules.push({ id: newRuleId(), deviceId: id, type: 'app', appPackage: '', appName: '', limitMinutes: 60, enabled: false }); settingsView();
    };
    $('#usage-rules').addEventListener('change', e => {
      const field = e.target.dataset.ruleField, i = Number(e.target.dataset.index); if (!field || !settingsRules[i]) return;
      settingsRules[i][field] = e.target.type === 'checkbox' ? e.target.checked : field === 'limitMinutes' ? Number(e.target.value) : e.target.value;
      if (field === 'deviceId') {
        const appSelect = $('#usage-rules').querySelector(`[data-rule-field="appPackage"][data-index="${i}"]`);
        if (appSelect) { appSelect.innerHTML = appChoiceList(settingsRules[i].appPackage, settingsRules[i].deviceId); appSelect.disabled = settingsRules[i].type !== 'app'; }
      }
      if (field === 'appPackage') { const opt = e.target.selectedOptions[0]; settingsRules[i].appName = opt ? opt.textContent.split(' · ')[0] : ''; }
      if (field === 'type') {
        const appSelect = $('#usage-rules').querySelector(`[data-rule-field="appPackage"][data-index="${i}"]`);
        if (appSelect) appSelect.disabled = settingsRules[i].type !== 'app';
        if (settingsRules[i].type !== 'app') { delete settingsRules[i].appPackage; delete settingsRules[i].appName; }
        if (settingsRules[i].type === 'app' && appSelect) appSelect.value = settingsRules[i].appPackage || '';
      }
    });
    $('#usage-rules').addEventListener('click', e => { const b = e.target.closest('[data-rule-remove]'); if (!b) return; settingsRules.splice(Number(b.dataset.ruleRemove), 1); settingsView(); });
    $('#save-usage').onclick = saveUsageLimits;
    $('#test-usage-email').onclick = async () => { try { const r = await api('testUsageLimit'); if (r.sent === false) { toast('Usage-limit test could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Usage-limit test sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testUsageLimit', e, { notify: false }); toast(e.message, 'error'); } };
    $('#test-weekly-summary').onclick = async () => { try { const r = await api('testWeeklySummary'); if (r.sent === false) { toast('Weekly-summary test could not be sent. Check Apps Script Executions for the MailApp error.', 'error'); return; } toast('Weekly-summary test sent to ' + r.to, 'success'); } catch (e) { reportFailure('settings.testWeeklySummary', e, { notify: false }); toast(e.message, 'error'); } };
    $('#settings-save-all').onclick = saveSettingsAll;
    $('#weekly-enabled').onchange = () => { ownerSettings.weeklySummaryEnabled = $('#weekly-enabled').checked; };
  } catch (e) { reportFailure('settingsView', e, { notify: false }); setView(empty('Could not load Settings: ' + e.message) + diagnosticsPanelHtml()); bindDiagnosticsPanel(); }
}
function newRuleId() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID().replace(/-/g, '').slice(0, 20) : 'rule' + Date.now() + Math.floor(Math.random() * 10000); }
function cadenceValuesFromInputs(id) {
  return {
    collectionLiveSeconds: Number($('#freq-live-' + id)?.value),
    collectionIdleMinutes: Number($('#freq-idle-' + id)?.value),
    collectionFrequencyMinutes: Number($('#freq-bg-' + id)?.value)
  };
}
function cadenceEstimate(liveSeconds, idleMinutes, backgroundMinutes) {
  // Two core writes per telemetry batch; live/idle are mutually exclusive, so use the faster active-service
  // rate as a 24-hour upper bound, then add the independent WorkManager fallback baseline.
  const liveDay = Math.ceil((86400 / liveSeconds) * 2);
  const idleDay = Math.ceil((1440 / idleMinutes) * 2);
  const fallbackDay = Math.ceil((1440 / backgroundMinutes) * 2);
  const liveStatusBudget = 10; // Conservative allowance for on-change state transitions.
  const auxiliary = liveStatusBudget; // Candidate writes scale with notifications and are called out separately below.
  return { liveDay, idleDay, fallbackDay, auxiliary, total: Math.max(liveDay, idleDay) + fallbackDay + auxiliary };
}
function cadenceEstimateHtml(live, idle, background) {
  const e = cadenceEstimate(live, idle, background);
  const state = e.total >= 16000 ? 'bad' : e.total >= 12000 ? 'warn' : 'good';
  const warning = state === 'bad' ? '<strong class="cadence-warning bad">High write estimate — this approaches or exceeds the 20,000 writes/day free-tier allowance.</strong>' :
    state === 'warn' ? '<strong class="cadence-warning warn">Elevated write estimate — monitor daily Firestore usage.</strong>' :
    '<span class="cadence-ok">Below the warning threshold for the 20,000 writes/day free-tier allowance.</span>';
  return `<div class="cadence-estimate-main"><b>Estimated core Firestore writes per day: ${e.total.toLocaleString()}</b><span>Live all day: ${e.liveDay.toLocaleString()} · Idle all day: ${e.idleDay.toLocaleString()} · Background fallback: ${e.fallbackDay.toLocaleString()} · Live-status allowance: ${e.auxiliary.toLocaleString()}</span></div>${warning}<small>Conservative upper bound: assumes up to two core writes per active telemetry batch and the faster of Live/Idle for 24 hours, plus fallback batches and 10 live-status transitions. Watchlist candidate counters now add approximately one Firestore write for each captured notification; this variable notification-driven write volume is not included in the fixed cadence estimate. Notification-history writes, changed app-usage rows and location batches also add writes. Watch-alert e-mails are not Firestore writes; monitor actual daily usage against the 20,000 writes/day free-tier allowance. Faster intervals can use more battery.</small>`;
}
function updateCadenceEstimateFromInputs(changedId) {
  const id = changedId.replace(/^freq-(live|idle|bg)-/, '');
  const values = cadenceValuesFromInputs(id);
  if (!values.collectionLiveSeconds || !values.collectionIdleMinutes || !values.collectionFrequencyMinutes) return;
  const host = $('#cadence-estimate-' + id);
  if (host) host.innerHTML = cadenceEstimateHtml(values.collectionLiveSeconds, values.collectionIdleMinutes, values.collectionFrequencyMinutes);
}
async function saveFrequencies(quiet = false) {
  try {
    let skipped = 0;
    for (const id of Object.keys(devices)) {
      if (devicePowerMode(devices[id]) === 'saver' || devicePowerMode(devices[id]) === 'ultra') { skipped++; continue; }
      const values = cadenceValuesFromInputs(id);
      if (!LIVE_OPTIONS.some(x => x[0] === values.collectionLiveSeconds)) throw new Error('Choose a supported Live interval.');
      if (!IDLE_OPTIONS.some(x => x[0] === values.collectionIdleMinutes)) throw new Error('Choose a supported Idle interval.');
      if (!FREQ_OPTIONS.some(x => x[0] === values.collectionFrequencyMinutes)) throw new Error('Choose a supported background interval.');
      const metadata = { collectionChangedBy: 'dashboard', collectionChangedAt: Date.now() };
      await updateDoc(doc(db, 'devices', id), { ...values, ...metadata });
      Object.assign(devices[id], values, metadata);
    }
    if (!quiet) toast(skipped ? `Saved Normal-mode phones. ${skipped} phone(s) skipped because Battery Saver / Ultra Saver overrides cadence.` : 'Collection settings saved. Active tracking services apply changes within about 15 seconds; background fallback applies on its next run.', 'success');
    try { for (const id of scope()) await api('command', { deviceId: id, type: 'sync_now', params: {} }); } catch (error) { reportFailure('refreshAfterCadenceSave', error, { notify: false }); }
    const healthContent = $('#settings-health-content'); if (healthContent) healthContent.innerHTML = healthPanel();
    healthDotUpdate();
    return true;
  } catch (e) { reportFailure('saveFrequencies', e, { notify: false }); if (!quiet) toast('Could not save collection settings: ' + e.message, 'error'); return false; }
}
async function resetFrequencies() {
  const defaults = { collectionLiveSeconds: 15, collectionIdleMinutes: 1, collectionFrequencyMinutes: 15,
    collectionChangedBy: 'dashboard', collectionChangedAt: Date.now() };
  try {
    for (const id of Object.keys(devices)) {
      if (devicePowerMode(devices[id]) === 'saver' || devicePowerMode(devices[id]) === 'ultra') continue;
      await updateDoc(doc(db, 'devices', id), defaults);
      Object.assign(devices[id], defaults);
    }
    settingsView();
    try { for (const id of scope()) await api('command', { deviceId: id, type: 'sync_now', params: {} }); } catch (error) { reportFailure('refreshAfterCadenceSave', error, { notify: false }); }
    toast('Collection settings reset to defaults.', 'success');
    healthDotUpdate();
  } catch (e) { reportFailure('resetFrequencies', e, { notify: false }); toast('Could not reset collection settings: ' + e.message, 'error'); }
}
function validateUsageRules() {
  if (settingsRules.length > 30) throw new Error('Maximum 30 total usage rules.');
  const appRules = settingsRules.filter(r => r.type === 'app');
  if (appRules.length > 20) throw new Error('Maximum 20 app rules.');
  const ids = new Set();
  settingsRules.forEach(r => {
    if (!r.id || typeof r.id !== 'string' || r.id.length > 64 || ids.has(r.id)) throw new Error('Each usage rule needs a unique ID.');
    ids.add(r.id);
    if (!devices[r.deviceId]) throw new Error('A rule refers to a phone that is no longer paired.');
    if (!Number.isInteger(Number(r.limitMinutes)) || Number(r.limitMinutes) < 10 || Number(r.limitMinutes) > 1440) throw new Error('Rule limits must be 10–1440 minutes.');
    if (!['screenTime', 'app'].includes(r.type) || typeof r.enabled !== 'boolean') throw new Error('Check each rule type and on/off switch.');
    if (r.type === 'app' && (!r.appPackage || String(r.appPackage).length > 200 || String(r.appName || '').length > 120)) throw new Error('Choose a valid app for every app limit.');
  });
}
async function saveUsageLimits() {
  try {
    validateUsageRules();
    await setDoc(doc(db, 'users', user.uid), { usageLimitsEnabled: $('#usage-enabled').checked, usageLimitRules: settingsRules, updatedAt: Date.now() }, { merge: true });
    ownerSettings.usageLimitsEnabled = $('#usage-enabled').checked;
    toast('Usage limits saved.', 'success');
  } catch (e) { reportFailure('saveUsageLimits', e, { notify: false }); toast('Could not save usage limits: ' + e.message, 'error'); }
}
async function saveSettingsAll() {
  try {
    validateUsageRules();
    const timeZone = ($('#settings-timezone')?.value || scriptTimeZone || 'UTC').trim();
    if (timeZone.length > 80) throw new Error('Time zone value is too long.');
    try { new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date()); } catch (error) { reportFailure('validateTimeZone', error, { notify: false }); throw new Error('Enter a valid IANA time zone, for example Asia/Kolkata.', { cause: error }); }
    const values = {
      alertsEnabled: $('#settings-alerts').checked,
      alertEmail: $('#settings-alert-email').value.trim(),
      usageLimitsEnabled: $('#usage-enabled').checked,
      usageLimitRules: settingsRules,
      weeklySummaryEnabled: $('#weekly-enabled').checked,
      weeklySummaryDay: Number($('#weekly-day').value),
      weeklySummaryHour: Number($('#weekly-hour').value),
      timeZone,
      updatedAt: Date.now()
    };
    await setDoc(doc(db, 'users', user.uid), values, { merge: true });
    ownerSettings = { ...ownerSettings, ...values };
    ownerTimeZone = timeZone;
    await Promise.all(Object.keys(devices).map(id => updateDoc(doc(db, 'devices', id), { collectionTimeZone: timeZone })));
    const frequencySaved = await saveFrequencies(true);
    toast(frequencySaved ? 'Settings saved.' : 'Email settings saved, but collection frequency could not be saved.', frequencySaved ? 'success' : 'error');
  } catch (e) { reportFailure('saveSettingsAll', e, { notify: false }); toast('Could not save settings: ' + e.message, 'error'); }
}
function setTheme(theme, persist = true) {
  const chosen = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = chosen;
  if (persist) store_.set(K.theme, chosen);
  const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.content = chosen === 'dark' ? '#10141b' : '#f5f6f8';
  if (window.Chart) {
    const css = getComputedStyle(document.documentElement);
    Chart.defaults.color = css.getPropertyValue('--mute').trim();
    Chart.defaults.borderColor = css.getPropertyValue('--line').trim();
    charts.forEach(c => { try { c.destroy(); } catch (error) { reportFailure('destroyChart', error, { notify: false }); } }); charts = [];
  }
}
function updateResponsiveNav() {
  const mobile = matchMedia('(max-width: 760px)').matches;
  $('#mobile-tabs').hidden = !mobile;
  $('#tabs').hidden = mobile;
  document.querySelectorAll('#tabs button,#mobile-tabs button[data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === tab));
}
function openTab(name) {
  if (name === 'photos' && tab === 'photos' && photosAuthorized) return;
  if (name === 'photos' && !photosAuthorized) { openPhotosTab(); return; }
  if (tab === 'photos' && name !== 'photos') { void cleanupPhotos(); photosAuthorized = false; }
  tab = name; $('#mobile-more').hidden = true; $('#mobile-more-button').setAttribute('aria-expanded', 'false');
  $('#view').onclick = null;
  document.querySelectorAll('#tabs button,#mobile-tabs button[data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === name));
  render();
}
function buildMobileMore() {
  const entries = [['calendar','Calendar'],['notifications','Notifications'],['watchlist','Watchlist'],['insights','Insights'],['remote','Remote control'],['location','Location'],['activity','Activity'],['photos','Photos'],['phones','Phones & alerts'],['settings','Settings']];
  $('#mobile-more').innerHTML = entries.map(([v,l]) => `<button role="menuitem" data-t="${v}">${l}</button>`).join('');
}
function healthDotUpdate() {
  const dot = $('#health-dot'); if (!dot) return;
  let worst = 'good';
  Object.values(devices).forEach(d => HEALTH_TYPES.forEach(([key, label, cadence]) => {
    if (devicePowerMode(d) === 'ultra' && ['appUsage','screenTime','calendar','notifications','volume','stepsDistance'].includes(key)) return;
    const h = d.health || {}, p = h.permissions || {}, f = h.features || {};
    if (p.notificationsAllowed === false) { worst = 'bad'; return; }
    const disabled = (key === 'notifications' && (f.notificationCaptureEnabled === false || p.notificationListenerEnabled === false)) ||
      (key === 'calendar' && p.calendarAccess === false) ||
      ((key === 'appUsage' || key === 'screenTime') && p.usageAccess === false) ||
      (key === 'location' && (p.locationAllTimeGranted === false || f.locationTrackingEnabled === false));
    if (disabled) { if (worst === 'good') worst = 'warn'; return; }
    if (p.batteryOptimizationExempt === false && worst === 'good') worst = 'warn';
    if (cadence === 'event' && !(h.lastSuccess || {})[key]) return;
    const at = Number((h.lastSuccess || {})[key] || 0), expMs = cadence === 'event' ? 24 * 60 * 60 * 1000 : collectionExpectedMs(d, key);
    if (!at && worst === 'good') worst = 'warn';
    else if (at && Date.now() - at > expMs * 3) worst = 'bad';
    else if (at && Date.now() - at > expMs && worst !== 'bad') worst = 'warn';
  }));
  dot.className = 'health-dot ' + (worst === 'good' ? '' : worst);
  dot.title = worst === 'bad' ? 'Data health: stalled items; open Settings' : worst === 'warn' ? 'Data health: late or not yet received items; open Settings' : 'Data health: open Settings';
}

const views = { overview, apps: appsView, screen: screenView, device: deviceView, calendar: calView, notifications: notesView, watchlist: watchlistView, insights: insightsView, remote: remoteView, location: locationView, activity: activityView, photos: photosView, phones: phonesView, settings: settingsView };
function render() {
  if (tab !== 'remote') stopAudit();
  renderBanner();
  if (!user) return;
  (views[tab] || overview)();
}
let renderTimer = 0;
function softRender() {            // live data arrived: redraw the data tabs, but never while someone is using a drop-down
  if (!['overview', 'device', 'insights', 'location', 'activity'].includes(tab)) return;
  if (document.activeElement && document.activeElement.tagName === 'SELECT') return;
  clearTimeout(renderTimer); renderTimer = setTimeout(() => { rebuild(); render(); msg('Live · ' + new Date().toLocaleTimeString()); }, 400);
}
async function load(quiet) {
  if (!user) return;
  if (!quiet) { msg('Loading…'); cal = null; notes = null; setView('<div class="cards"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>' + panel('<div class="skeleton"></div>')); }
  try {
    await Promise.all(scope().map(loadDevice));
    rebuild();
    msg('Updated ' + new Date().toLocaleString());
    if (!(quiet && tab === 'remote')) render();
  } catch (e) { reportFailure('load', e, { notify: false }); msg('Could not load data: ' + e.message); }
}

/* ---------- realtime listeners ---------- */
function attachDevice(id) {
  if (deviceUnsubs[id]) return;
  const dref = doc(db, 'devices', id);
  const u1 = onSnapshotGuarded(query(collection(dref, 'samples'), orderBy('timestamp', 'desc'), limit(10)), snap => {     // newest battery samples, instantly
    const s = (store[id] ||= {}); s.samples = s.samples || [];
    const lastTs = s.samples.length ? ts(s.samples[s.samples.length - 1]) : 0;
    const fresh = snap.docs.map(d => d.data()).filter(r => ts(r) > lastTs).reverse();
    if (fresh.length) { s.samples.push(...fresh); softRender(); }
  }, error => msg('Could not load live samples for phone ' + id + ': ' + error.message), 'loadDeviceSamples:' + id);
  const u2 = onSnapshotGuarded(query(collection(dref, 'notifications'), orderBy('timestamp', 'desc'), limit(40)), snap => {
    liveNotes[id] = snap.docs.map(d => ({ ...d.data(), deviceId: id })); renderDrawer();
    if (tab === 'notifications' && notes && document.activeElement && document.activeElement.tagName !== 'SELECT') loadNotes().then(() => { if (tab === 'notifications' && $('#nlist')) drawNotes(); });
  }, error => msg('Could not load live notifications for phone ' + id + ': ' + error.message), 'loadDeviceNotifications:' + id);
  const u3 = onSnapshotGuarded(doc(db, 'devices', id, 'liveStatus', 'current'), snap => {
    liveStatuses[id] = snap.exists() ? snap.data() : null; renderBanner();
  }, error => reportFailure('loadLiveStatus:' + id, error, { notify: false }), 'loadLiveStatus:' + id);
  deviceUnsubs[id] = [u1, u2, u3];
}
function detachDevice(id) { (deviceUnsubs[id] || []).forEach(f => f()); delete deviceUnsubs[id]; delete liveNotes[id]; delete liveStatuses[id]; delete store[id]; renderBanner(); }

const dot = d => ({ live: '🟢', on: '🟡', off: '⚪', frozen: '❄️' }[devStatus(d).k]);
function fillSelect() {
  const ids = Object.keys(devices);
  if (sel !== 'all' && !devices[sel]) sel = ids.length > 1 ? 'all' : (ids[0] || 'all');
  const opts = (ids.length > 1 ? [['all', 'All phones']] : []).concat(ids.map(id => [id, `${dot(devices[id])} ${devices[id].name}`]));
  const el = $('#device');
  el.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('') || '<option value="">No phones yet</option>';
  el.value = sel;
  renderStatusStrip(); updateDeleteSelectedButton();
  if (el.value !== sel && opts.length) { sel = opts[0][0]; el.value = sel; }
}
function startDevices() {
  console.log('[DEBUG] startDevices called, user.uid =', user && user.uid);
  const deviceQuery = registeredOwner
    ? collection(db, 'devices')
    : query(collection(db, 'devices'), where('sharedUids', 'array-contains', user.uid));
  unsubs.push(onSnapshotGuarded(deviceQuery, async snap => {
    console.log('[DEBUG] devices snapshot fired, doc count =', snap.docs.length, snap.docs.map(d => d.id));
    const priorDevices = devices;
    const prev = new Set(Object.keys(priorDevices)), now = {};
    snap.docs.forEach(d => { now[d.id] = d.data(); });
    const sharedAccessChanged = snap.docs.some(d =>
      JSON.stringify((priorDevices[d.id] && priorDevices[d.id].sharedUids) || []) !== JSON.stringify(now[d.id].sharedUids || [])
    );
    devices = now;
    if (registeredOwner && ownerTimeZone) snap.docs.forEach(d => { if (d.data().collectionTimeZone !== ownerTimeZone) updateDoc(doc(db, 'devices', d.id), { collectionTimeZone: ownerTimeZone }).catch(error => reportFailure('updateDeviceTimeZone:' + d.id, error, { notify: false })); });
    const added = Object.keys(now).filter(id => !prev.has(id)), gone = [...prev].filter(id => !now[id]);
    gone.forEach(detachDevice);
    const saved = store_.get(K.sel); if (!prev.size && saved && (saved === 'all' || now[saved])) sel = saved;
    fillSelect(); renderBanner(); renderStatusStrip(); healthDotUpdate();
    if (added.length || gone.length) {
      added.forEach(id => attachDevice(id));
      cal = null; notes = null;
      await load(true); heartbeat();
      if (!Object.keys(now).length) { rebuild(); render(); msg(''); }
    } else if (tab === 'settings') { refreshCadenceCards(); }
    else if (tab === 'phones' && sharedAccessChanged && !(document.activeElement && document.activeElement.tagName === 'INPUT')) {
      await phonesView();
    }
  }, e => { console.error('[DEBUG] devices snapshot error:', e.code, e.message); msg('Could not read your phones: ' + e.message); }, 'loadDevices:' + (registeredOwner ? 'registered-owner' : 'shared-user')));
}


async function watchlistView() {
  const id = primary();
  if (!id || !devices[id]) return setView(noPhones());
  setView(panel('<h3>Notification watchlist</h3><p class="hint">Conversation candidates are discovered from notification metadata. Matching runs on the phone from its locally cached rules. Conversation text is stored only for an explicitly watched person/group when that rule’s Include preview toggle is ON, the phone notification-text switch is ON, and the master Notifications switch is ON.</p><p class="loading">Loading watch rules and candidates…</p>'));
  try {
    const base = collection(db, 'devices', id, 'watchRules');
    const [rulesSnap, candidatesSnap, notificationSnap] = await Promise.all([
      getDocs(query(base, orderBy('updatedAt', 'desc'), limit(100))),
      getDocs(query(collection(db, 'devices', id, 'watchCandidates'), orderBy('lastSeen', 'desc'), limit(300))),
      getDocs(query(collection(db, 'devices', id, 'notifications'), orderBy('timestamp', 'desc'), limit(500)))
    ]);
    if (tab !== 'watchlist') return;
    const rules = rulesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const candidates = candidatesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const lastMatchByRule = new Map();
    notificationSnap.docs.forEach(d => {
      const row = d.data(), at = Number(row.timestamp || 0);
      (Array.isArray(row.watchRuleIds) ? row.watchRuleIds : []).forEach(ruleId => {
        if (!lastMatchByRule.has(ruleId)) lastMatchByRule.set(ruleId, at);
      });
    });
    const identityPart = (pkg, key) => {
      const value = String(key || '').trim(), prefix = String(pkg || '').trim() + '|';
      return (value.startsWith(prefix) ? value.slice(prefix.length) : value).trim().toLowerCase().replace(/\s+/g, ' ');
    };
    const sameConversation = (pkg, a, b) => identityPart(pkg, a) !== '' && identityPart(pkg, a) === identityPart(pkg, b);
    const ruleKey = (pkg, key) => rules.find(r => r.packageName === pkg && (r.allApp || sameConversation(pkg, r.conversationKey, key)));
    const installed = Array.isArray(devices[id].installedApps) ? devices[id].installedApps : [];
    const appMap = new Map();
    installed.forEach(a => { if (a && a.package) appMap.set(a.package, a.name || a.package); });
    candidates.forEach(c => appMap.set(c.packageName, c.appLabel || appMap.get(c.packageName) || c.packageName));
    const notificationApps = new Set(candidates.map(c => c.packageName));
    const appOptions = [...appMap.entries()].sort((a,b) => Number(notificationApps.has(b[0])) - Number(notificationApps.has(a[0])) || a[1].localeCompare(b[1])).map(([pkg,label]) => `<option value="${esc(pkg)}">${esc(label)}${notificationApps.has(pkg) ? ' · notifications seen' : ''}</option>`).join('');
    const ruleRows = rows => rows.map(r => {
      const canFavorite = r.createdByUid ? r.createdByUid === user?.uid : registeredOwner;
      const target = r.allApp ? 'All conversations' : (r.displayName || r.conversationKey || 'Conversation');
      const openButton = r.allApp
        ? '<button type="button" class="link-button" disabled title="Choose a person-specific rule to view a conversation">All conversations</button>'
        : `<button type="button" class="link-button" data-watch-open="${esc(r.id)}">${esc(target)}</button>`;
      return `<tr class="watch-rule-row${r.allApp ? ' app-wide' : ''}" data-watch-row="${esc(r.id)}">
        <td>${esc(r.appLabel || r.packageName)}</td>
        <td>${openButton}</td>
        <td><button type="button" class="watch-favorite-toggle${r.favorite ? ' is-favorite' : ''}" data-watch-favorite="${esc(r.id)}" ${canFavorite ? '' : 'disabled'} aria-label="${r.favorite ? 'Remove from favorites' : 'Add to favorites'}" title="${canFavorite ? (r.favorite ? 'Remove from Favorites' : 'Add to Favorites') : 'Only the rule creator can favorite this rule'}">${r.favorite ? '★' : '☆'}</button></td>
        <td><span class="watch-highlight-badge">★ Highlight</span></td>
        <td><label><input type="checkbox" data-watch-field="emailEnabled" data-watch-id="${esc(r.id)}" ${r.emailEnabled ? 'checked' : ''}> E-mail me</label></td>
        <td><label><input type="checkbox" data-watch-field="includeText" data-watch-id="${esc(r.id)}" ${r.includeText ? 'checked' : ''}> Include preview</label></td>
        <td><label><input type="checkbox" data-watch-field="muted" data-watch-id="${esc(r.id)}" ${r.muted ? 'checked' : ''}> Muted</label></td>
        <td>${lastMatchByRule.has(r.id) ? esc(ago(lastMatchByRule.get(r.id))) : 'Never'}</td>
        <td><button data-watch-delete="${esc(r.id)}" class="danger">Remove</button></td>
      </tr>`;
    }).join('');

    async function showConversation(rule) {
      if (!rule || rule.allApp) { toast('Choose a person-specific Watchlist rule to open a conversation.'); return; }
      const identity = identityPart(rule.packageName, rule.conversationKey);
      if (!identity) { toast('This rule has no specific conversation identity.'); return; }
      const conversationKey = `${rule.packageName}|${identity}`;
      const messages = [], seen = new Set();
      let cursor = null, busy = false, hasMore = true;
      const appName = rule.appLabel || rule.packageName || 'App';
      const appMonogram = (() => {
        const known = { 'com.whatsapp': 'WA', 'com.instagram.android': 'IG', 'org.telegram.messenger': 'TG', 'com.facebook.orca': 'M', 'com.google.android.apps.messaging': 'SMS', 'com.discord': 'DC' };
        return known[rule.packageName] || String(appName).trim().split(/\s+/).slice(0, 2).map(x => x[0] || '').join('').toUpperCase() || 'APP';
      })();
      setView(panel(`<div class="conversation-head"><button id="watch-conversation-back" type="button">← Back to Watchlist</button><div><h3>Conversation · ${esc(rule.displayName || identity)}</h3><p class="hint">${esc(appName)}</p></div></div>
        <p class="conversation-disclosure">Shows notification previews, not a complete message log. Some messages never generate a preview, some apps collapse several messages into one notification, and read-but-not-notified messages are not shown.</p>
        ${rule.includeText === true ? '' : '<p class="hint">Preview capture is currently off for this rule. Enable “Include preview” in the Watchlist row to store future previews here. Previously captured entries remain visible.</p>'}
        <div id="watch-conversation-messages" class="watch-conversation-messages"><p class="loading">Loading stored notification previews…</p></div>
        <button id="watch-conversation-more" class="more" type="button" hidden>Load next 200</button>`));
      $('#watch-conversation-back').onclick = () => watchlistView();
      const draw = () => {
        const sorted = messages.slice().sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence);
        let html = '', lastDay = '';
        sorted.forEach(m => {
          const date = new Date(m.timestamp);
          const day = Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
          if (day !== lastDay) { html += `<div class="conversation-day-divider"><span>${esc(day)}</span></div>`; lastDay = day; }
          const time = Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
          const direction = ['incoming', 'outgoing'].includes(m.direction) ? m.direction : 'unknown';
          const directionLabel = direction === 'unknown' ? 'Direction unknown' : direction === 'outgoing' ? 'Outgoing' : 'Incoming';
          html += `<article class="watch-message-row ${direction}">
            <span class="conversation-app-icon" title="${esc(appName)}">${esc(appMonogram)}</span>
            <div class="watch-message-content"><div class="watch-message-meta"><strong>${esc(m.sender || directionLabel)}</strong><span>${esc(time)}</span></div>
              <div class="watch-message-bubble">${esc(m.text)}${m.fullTextAvailable ? '' : '<span class="preview-only">(preview only)</span>'}</div>
              ${m.groupedCount > 1 ? `<small class="watch-message-group-count">Grouped notification · ${n(m.groupedCount)} messages</small>` : ''}
            </div>
          </article>`;
        });
        $('#watch-conversation-messages').innerHTML = html || '<p class="empty">No stored notification previews for this person yet. New matching notifications will appear here.</p>';
      };
      const loadNext = async () => {
        if (busy || !hasMore) return;
        busy = true;
        const button = $('#watch-conversation-more');
        if (button) { button.disabled = true; button.textContent = 'Loading…'; }
        try {
          const constraints = [where('conversationKey', '==', conversationKey), orderBy('timestamp', 'asc'), limit(200)];
          if (cursor) constraints.push(startAfter(cursor));
          const snapshot = await getDocs(query(collection(db, 'devices', id, 'notifications'), ...constraints));
          if (tab !== 'watchlist' || !$('#watch-conversation-messages')) return;
          if (snapshot.docs.length) cursor = snapshot.docs[snapshot.docs.length - 1];
          hasMore = snapshot.docs.length === 200;
          snapshot.docs.forEach(d => {
            const row = d.data();
            const items = Array.isArray(row.conversationMessages) ? row.conversationMessages : [];
            if (items.length) {
              items.forEach((item, index) => {
                const messageId = d.id + ':' + index;
                if (seen.has(messageId)) return;
                seen.add(messageId);
                messages.push({
                  text: String(item.text || ''), sender: String(item.sender || ''),
                  timestamp: Number(item.timestamp || row.timestamp || 0), direction: String(item.direction || 'unknown'),
                  fullTextAvailable: item.fullTextAvailable === true, groupedCount: Number(item.groupedCount || 1),
                  sequence: messages.length
                });
              });
            } else if (rule.includeText === true && (Array.isArray(row.watchRuleIds) ? row.watchRuleIds : []).includes(rule.id) && String(row.text || '').trim()) {
              // Older records already stored under this exact rule remain available as preview-only bubbles.
              const messageId = d.id + ':legacy-preview';
              if (!seen.has(messageId)) {
                seen.add(messageId);
                messages.push({ text: String(row.text), sender: String(row.conversationTitle || ''), timestamp: Number(row.timestamp || 0),
                  direction: 'unknown', fullTextAvailable: false, groupedCount: 1, sequence: messages.length });
              }
            }
          });
          draw();
          if (button) { button.hidden = !hasMore; button.disabled = false; button.textContent = 'Load next 200'; }
        } catch (error) {
          reportFailure('watchConversation:' + id, error);
          toast('Could not load this conversation: ' + error.message, 'error');
          if (button) { button.disabled = false; button.textContent = 'Retry loading'; button.hidden = false; }
        } finally { busy = false; }
      };
      $('#watch-conversation-more').onclick = loadNext;
      await loadNext();
    }

    const drawCandidates = () => {
      const pkg = $('#watch-app-filter')?.value || '';
      const recent = $('#watch-recent')?.checked !== false, minAt = Date.now() - 30 * 864e5;
      const visible = candidates.filter(c => (!pkg || c.packageName === pkg) && (!recent || Number(c.lastSeen || 0) >= minAt));
      $('#watch-candidate-body').innerHTML = visible.map(c => {
        const existing = ruleKey(c.packageName, c.conversationKey);
        return `<tr><td>${esc(c.appLabel || c.packageName)}</td><td>${esc(c.displayName || 'Conversation')}</td><td>${esc(ago(Number(c.lastSeen) || 0))}</td><td>${n(c.count)}</td><td>${existing ? '<span class="pill">Watched</span>' : `<button data-watch-add="${esc(c.id)}">Watch conversation</button>`} <button data-watch-app="${esc(c.id)}">Watch all from app</button></td></tr>`;
      }).join('') || '<tr><td colspan="5">No candidates match this app/filter. A person or group appears after it sends a notification that the phone receives.</td></tr>';
    };

    const favorites = rules.filter(r => r.favorite === true);
    const table = rows => `<div class="tw"><table><thead><tr><th>App</th><th>Person / group</th><th>Favorite</th><th>Highlight</th><th>E-mail</th><th>Preview</th><th>Muted</th><th>Last match</th><th></th></tr></thead><tbody>${ruleRows(rows) || '<tr><td colspan="9">No rules in this section.</td></tr>'}</tbody></table></div>`;
    setView(panel(`<h3>Notification watchlist · ${esc(devName(id))}</h3>
      <p class="hint">Phone-side matching is local. Each rule highlights matching notifications. E-mail is sent only when both this rule’s E-mail me toggle and the owner’s global Send alert e-mails switch are on. The server deduplicates individual notification events, limits each rule to one e-mail per 2 minutes and caps delivery at 30 e-mails per device per day; bursts are grouped into a digest. Message previews are off by default for e-mail.</p>
      <h4>Favorites</h4>${table(favorites)}<h4>All</h4>${table(rules)}
      <h4>Choose an app, then a conversation</h4><div class="formgrid"><label>App<select id="watch-app-filter"><option value="">All installed apps</option>${appOptions}</select></label><label class="sw"><input id="watch-recent" type="checkbox" checked><span class="knob"></span><span>Recent (30 days)</span></label></div>
      <p class="hint">Notification-capable apps (apps that have generated notifications) appear first; other installed apps are also listed. Apps are taken from the phone's installed-app list. People/groups appear here only after a notification from them reaches the phone; Android does not allow this app to enumerate private chat lists directly. Names are selected from observed candidates; there is no free-text name entry.</p>
      <div class="tw"><table><thead><tr><th>App</th><th>Conversation</th><th>Last seen</th><th>Observed notifications</th><th>Action</th></tr></thead><tbody id="watch-candidate-body"></tbody></table></div>
      <p class="hint">Conversation opens only for a person/group-specific rule. It shows notification previews, not a complete message log. Message content is stored only when that rule’s Include preview toggle, the phone’s notification-text switch, and the master Notifications switch are all ON. App-wide rules alone never capture conversation content.</p>`));
    drawCandidates();
    $('#watch-app-filter').onchange = drawCandidates; $('#watch-recent').onchange = drawCandidates;
    $('#view').onclick = async e => {
      const add = e.target.closest('[data-watch-add],[data-watch-app]');
      const toggle = e.target.closest('[data-watch-field]');
      const favorite = e.target.closest('[data-watch-favorite]');
      const open = e.target.closest('[data-watch-open]');
      const row = !e.target.closest('button,input,label,select,a') ? e.target.closest('[data-watch-row]') : null;
      const del = e.target.closest('[data-watch-delete]');
      try {
        if (open || row) {
          const ruleId = open?.dataset.watchOpen || row?.dataset.watchRow;
          const selectedRule = rules.find(r => r.id === ruleId);
          if (selectedRule) await showConversation(selectedRule);
        } else if (favorite) {
          const selectedRule = rules.find(r => r.id === favorite.dataset.watchFavorite);
          if (!selectedRule) throw new Error('The selected Watchlist rule is no longer available.');
          const canFavorite = selectedRule.createdByUid ? selectedRule.createdByUid === user?.uid : registeredOwner;
          if (!canFavorite) throw new Error('Only the rule creator can change this favorite.');
          await updateDoc(doc(db, 'devices', id, 'watchRules', selectedRule.id), { favorite: selectedRule.favorite !== true });
          toast(selectedRule.favorite === true ? 'Removed from Favorites.' : 'Added to Favorites.', 'success');
          await watchlistView();
        } else if (add) {
          const candidate = candidates.find(c => c.id === (add.dataset.watchAdd || add.dataset.watchApp));
          if (!candidate) throw new Error('The selected candidate is no longer available. Reload the Watchlist tab.');
          const allApp = !!add.dataset.watchApp;
          const dupe = rules.find(r => r.packageName === candidate.packageName && (allApp ? r.allApp : sameConversation(candidate.packageName, r.conversationKey, candidate.conversationKey)));
          if (dupe) { toast('This watch rule already exists.'); return; }
          const ruleRef = doc(collection(db, 'devices', id, 'watchRules'));
          const now = Date.now();
          if (!user?.uid) throw new Error('Your signed-in account could not be identified. Reload and sign in again.');
          await setDoc(ruleRef, { packageName: candidate.packageName, appLabel: candidate.appLabel || candidate.packageName,
            conversationKey: allApp ? '' : candidate.conversationKey, displayName: allApp ? 'All conversations' : candidate.displayName || 'Conversation',
            isGroup: !!candidate.isGroup, allApp, emailEnabled: false, includeText: false, muted: false,
            favorite: false, createdByUid: user.uid, createdAt: now, updatedAt: now });
          try { await api('command', { deviceId: id, type: 'sync_now', params: { reason: 'watchlist-rule-updated' } }); } catch (wakeError) { reportFailure('watchlistWake:' + id, wakeError, { notify: false }); }
          toast('Watch rule added. Phone rule cache will refresh automatically.', 'success'); await watchlistView();
        } else if (toggle) {
          await updateDoc(doc(db, 'devices', id, 'watchRules', toggle.dataset.watchId), { [toggle.dataset.watchField]: toggle.checked, updatedAt: Date.now() });
          try { await api('command', { deviceId: id, type: 'sync_now', params: { reason: 'watchlist-rule-updated' } }); } catch (wakeError) { reportFailure('watchlistWake:' + id, wakeError, { notify: false }); }
          toast('Watch rule updated.', 'success');
        } else if (del) {
          await deleteDoc(doc(db, 'devices', id, 'watchRules', del.dataset.watchDelete)); try { await api('command', { deviceId: id, type: 'sync_now', params: { reason: 'watchlist-rule-updated' } }); } catch (wakeError) { reportFailure('watchlistWake:' + id, wakeError, { notify: false }); } toast('Watch rule removed.', 'success'); await watchlistView();
        }
      } catch (error) { reportFailure('watchlistAction:' + id, error); toast('Watchlist update failed: ' + error.message, 'error'); }
    };
  } catch (error) { reportFailure('watchlistView:' + id, error); setView(panel('<h3>Watchlist unavailable</h3><p class="error">Could not load notification watch data: ' + esc(error.message) + '</p>')); }
}

/* ---------- live mode: while this page is open, ask each phone to report every 15 s ---------- */
async function heartbeat() {
  if (document.hidden || !$('#auto').checked || !user) return;
  for (const id of scope()) { if (isFrozen(devices[id])) continue; try { await api('heartbeat', { deviceId: id }); } catch (e) { reportFailure('heartbeat:' + id, e, { notify: false }); /* phone may be offline */ } }
}
setInterval(heartbeat, 30000);
// Keep the Firebase session alive/validated even when the Live heartbeat is switched off.
setInterval(async () => {
  if (!user || document.hidden) return;
  try { await user.getIdToken(); }
  catch (error) {
    reportFailure('refreshGoogleToken', error, { notify: false });
    stopAll(); showLogin('Your Google sign-in session expired. Sign in again to continue.');
    try { await signOut(auth); } catch (error) { reportFailure('signOut', error, { notify: false }); }
  }
}, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) heartbeat(); });

/* ---------- QR pairing (camera) ---------- */
let stream = null, scanning = false;
async function openScan() {
  $('#scan').showModal(); $('#scanmsg').textContent = 'Starting camera…';
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    const v = $('#vid'); v.srcObject = stream; await v.play();
    scanning = true; $('#scanmsg').textContent = 'Point the camera at the QR code on the phone.'; scanLoop();
  } catch (e) { reportFailure('openScan', e, { notify: false }); $('#scanmsg').textContent = 'Camera not available (' + e.message + '). Choose a photo of the QR code below instead.'; }
}
function stopScan() { scanning = false; if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; } $('#vid').srcObject = null; }
async function scanLoop() {
  const v = $('#vid'), c = $('#qrcanvas'), g = c.getContext('2d', { willReadFrequently: true });
  let det = null;
  if ('BarcodeDetector' in window) { try { det = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { reportFailure('createBarcodeDetector', e, { notify: false }); det = null; } }
  while (scanning) {
    if (v.readyState >= 2) {
      let text = '';
      try {
        if (det) { const r = await det.detect(v); if (r.length) text = r[0].rawValue; }
        else if (window.jsQR) { c.width = v.videoWidth; c.height = v.videoHeight; g.drawImage(v, 0, 0); const im = g.getImageData(0, 0, c.width, c.height); const q = jsQR(im.data, c.width, c.height); if (q) text = q.data; }
      } catch (e) { reportFailure('scanQrFrame', e, { notify: false }); /* try again */ }
      if (text && await handleQr(text)) return;
    }
    await sleep(det ? 150 : 250);
  }
}
async function handleQr(text) {
  let o; try { o = JSON.parse(text); } catch (e) { reportFailure('parseQrPayload', e, { notify: false }); return false; }
  if (!o || o.v !== 1 || !o.d || !o.c) return false;
  stopScan(); $('#scanmsg').textContent = 'Pairing…';
  try {
    const r = await api('pair', { deviceId: o.d, code: o.c });
    $('#scanmsg').textContent = `Paired “${r.name}” ✓ It will appear in the phone list now.`;
    store_.set(K.sel, o.d); sel = o.d;
    setTimeout(() => { $('#scan').close(); }, 1500);
  } catch (e) { reportFailure('handleQr', e, { notify: false }); $('#scanmsg').textContent = 'Pairing failed: ' + e.message + ' — close this and try again.'; }
  return true;
}
$('#qrfile').addEventListener('change', e => {
  const f = e.target.files[0]; if (!f) return;
  const img = new Image(); img.onload = async () => {
    const c = $('#qrcanvas'), g = c.getContext('2d'); c.width = img.width; c.height = img.height; g.drawImage(img, 0, 0);
    const q = window.jsQR && jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
    if (!q || !(await handleQr(q.data))) $('#scanmsg').textContent = 'No pairing QR code found in that photo.';
  };
  img.src = URL.createObjectURL(f); e.target.value = '';
});
$('#scan').addEventListener('close', stopScan);
$('#scancancel').addEventListener('click', () => $('#scan').close());
$('#addphone').addEventListener('click', openScan);
$('#pairpinbutton').addEventListener('click', () => {
  $('#paircode').value = '';
  $('#pairpinmsg').textContent = '';
  $('#pairpin-dialog').showModal();
  $('#paircode').focus();
});
$('#pairpincancel').addEventListener('click', () => $('#pairpin-dialog').close());
$('#pairpinsubmit').addEventListener('click', async () => {
  const code = $('#paircode').value.trim();
  if (!/^[0-9]{4}$/.test(code)) { $('#pairpinmsg').textContent = 'Enter the four-digit code shown on the phone.'; return; }
  const button = $('#pairpinsubmit'); button.disabled = true; $('#pairpinmsg').textContent = 'Verifying pairing code…';
  try {
    const result = await api('pairByPin', { code });
    if (result.deviceId) { store_.set(K.sel, result.deviceId); sel = result.deviceId; }
    $('#pairpinmsg').textContent = `Paired “${result.name || 'Phone'}” ✓`;
    await phonesView();
    setTimeout(() => $('#pairpin-dialog').close(), 900);
  } catch (e) { reportFailure('pairWithPin', e, { notify: false }); $('#pairpinmsg').textContent = 'Pairing failed: ' + e.message; }
  finally { button.disabled = false; }
});

$('#photos-pin-cancel').addEventListener('click', () => { photosPendingOpen = false; $('#photos-pin-dialog').close(); });
$('#photos-pin-submit').addEventListener('click', verifyPhotosPin);
$('#photos-pin').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); verifyPhotosPin(); } });

/* ---------- auth ---------- */
function showLogin(t) {
  $('#account-menu').hidden = true;
  $('#account-chip').setAttribute('aria-expanded', 'false');
  const scan = $('#scan'); if (scan && scan.open) scan.close();
  const pin = $('#pairpin-dialog'); if (pin && pin.open) pin.close();
  $('#login').hidden = false; $('#app').hidden = true; $('#loginmsg').textContent = t || '';
}
function stopAll() { registeredOwner = false; maxSharedUsers = 5; $('#pairing-actions').hidden = false; void cleanupPhotos(); photosAuthorized = false; photosPendingOpen = false; unsubs.forEach(f => f()); unsubs = []; Object.keys(deviceUnsubs).forEach(detachDevice); stopAudit(); devices = {}; store = {}; liveNotes = {}; cal = null; notes = null; }
async function boot() {
  showLogin('Verifying your Google account…');
  try {
    const bootInfo = await api('bootstrap');
    scriptTimeZone = bootInfo.scriptTimeZone || 'UTC';
    registeredOwner = bootInfo.registeredOwner === true || bootInfo.ownerAllowed === true;
    maxSharedUsers = Number(bootInfo.maxSharedUsers) > 0 ? Number(bootInfo.maxSharedUsers) : 5;
    ownerTimeZone = registeredOwner ? String(bootInfo.ownerTimeZone || scriptTimeZone || 'UTC') : '';
    // Only registered owners can read their private /users/{uid} configuration document.
    if (registeredOwner) {
      const ownerDoc = await getDoc(doc(db, 'users', user.uid));
      ownerTimeZone = ownerDoc.exists() ? String(ownerDoc.data().timeZone || ownerTimeZone || scriptTimeZone || 'UTC') : String(ownerTimeZone || scriptTimeZone || 'UTC');
    }
    $('#pairing-actions').hidden = registeredOwner;
    $('#range-from').value = cutoff(); $('#range-to').value = today();
    if (registeredOwner) {
      const m = await getDoc(doc(db, 'meta', 'schema'));
      if (m.exists() && m.data().version > SCHEMA) $('#banner').innerHTML = '<div class="note">A newer version of this website is available. <button onclick="location.reload()">Reload</button></div>';
    }
    $('#who').textContent = user.email || 'Account';
    $('#menu-email').textContent = user.email || '';
    $('#login').hidden = true; $('#app').hidden = false;
    updateResponsiveNav(); buildMobileMore(); renderStatusStrip(); healthDotUpdate(); startDevices();
  } catch (e) {
    reportFailure('boot', e, { notify: false });
    stopAll(); showLogin(e.message || 'Could not authorize this Google account.');
  }
}
let activeAuthUid = '';
function startFirebase() {
  if (String(FIREBASE_CONFIG.apiKey).startsWith('PASTE')) { showLogin('Fill in website/config.js first (see SETUP.md, step 4).'); $('#signin').disabled = true; return; }
  fbApp = initializeApp(FIREBASE_CONFIG); auth = getAuth(fbApp); db = getFirestore(fbApp);
  onAuthStateChanged(auth, async u => {
    const nextUid = u?.uid || '';
    if (activeAuthUid && nextUid && activeAuthUid !== nextUid) {
      // An account switch must detach listeners owned by the previous UID before booting the new account.
      stopAll();
    }
    activeAuthUid = nextUid;
    user = u;
    if (!u) { stopAll(); showLogin('Sign in with your Google account to view registered devices or accept a shared invitation.'); return; }
    const googleProvider = (u.providerData || []).some(p => p.providerId === 'google.com');
    if (!googleProvider) {
      stopAll(); showLogin('This website requires Google sign-in.');
      try { await signOut(auth); } catch (error) { reportFailure('signOut', error, { notify: false }); }
      return;
    }
    await boot();
  });
}
$('#signin').addEventListener('click', async () => {
  const button = $('#signin');
  // A second click while the first popup is active can make Firebase cancel
  // the earlier request with auth/cancelled-popup-request.
  if (signInRequestInFlight) return;
  if (!auth) {
    const error = new Error('Firebase Authentication is not initialized. Check website/config.js and the Firebase initialization logs.');
    reportFailure('signInWithPopup', error, { notify: false });
    $('#loginmsg').textContent = error.message;
    return;
  }

  signInRequestInFlight = true;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  const originalLabel = button.dataset.originalLabel || button.textContent;
  button.dataset.originalLabel = originalLabel;
  button.textContent = 'Opening Google sign-in…';

  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
      try {
        await signInWithRedirect(auth, new GoogleAuthProvider());
      } catch (redirectError) {
        reportFailure('signInWithRedirect', redirectError, { notify: false });
        $('#loginmsg').textContent = `Google sign-in redirect failed (${redirectError.code || redirectError.name || 'unknown'}): ${redirectError.message || 'No error message returned.'}`;
      }
    } else if (e.code === 'auth/cancelled-popup-request') {
      const explanation = 'Firebase cancelled this popup because another Google sign-in request was started. This can happen when another tab or popup is already signing in. Close extra Activity Tracker tabs or Google sign-in popups, then click Sign in once.';
      reportFailure('signInWithPopup', e, { notify: false });
      $('#loginmsg').textContent = `${explanation} (Firebase: ${e.code})`;
    } else if (e.code === 'auth/popup-closed-by-user') {
      $('#loginmsg').textContent = 'The Google sign-in window was closed before authentication finished. Click Sign in with Google to try again.';
    } else {
      reportFailure('signInWithPopup', e, { notify: false });
      $('#loginmsg').textContent = `Google sign-in failed (${e.code || e.name || 'unknown'}): ${e.message || 'No error message returned.'}`;
    }
  } finally {
    signInRequestInFlight = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = originalLabel;
  }
});
$('#account-chip').addEventListener('click', () => {
  const menu = $('#account-menu'), open = menu.hidden;
  menu.hidden = !open; $('#account-chip').setAttribute('aria-expanded', String(open));
  if (open) $('#menu-settings').focus();
});
function closeAccountMenu() { $('#account-menu').hidden = true; $('#account-chip').setAttribute('aria-expanded', 'false'); }
$('#menu-theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; setTheme(next);
  $('#menu-theme').textContent = next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'; closeAccountMenu();
  render();
});
$('#menu-settings').addEventListener('click', () => { closeAccountMenu(); openTab('settings'); });
$('#menu-logout').addEventListener('click', () => { closeAccountMenu(); $('#logout-dialog').showModal(); });
$('#logout-cancel').addEventListener('click', () => $('#logout-dialog').close());
$('#logout-confirm').addEventListener('click', async () => { $('#logout-dialog').close(); await cleanupPhotos(); stopAll(); await signOut(auth); toast('Logged out.', 'success'); });
document.addEventListener('click', e => {
  if (!e.target.closest('.account-wrap')) closeAccountMenu();
  if (!e.target.closest('#mobile-tabs') && !$('#mobile-more').hidden) { $('#mobile-more').hidden = true; $('#mobile-more-button').setAttribute('aria-expanded', 'false'); }
  const exportButton = e.target.closest('[data-export-table]'); if (exportButton) exportCsv(exportButton.dataset.exportTable);
});
document.addEventListener('keydown', e => {
  const menu = $('#account-menu');
  if (e.key === 'Escape') { const accountWasOpen = !menu.hidden; closeAccountMenu(); $('#mobile-more').hidden = true; $('#mobile-more-button').setAttribute('aria-expanded', 'false'); if (accountWasOpen) $('#account-chip').focus(); return; }
  if (!menu.hidden && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
    const items = [...menu.querySelectorAll('[role=menuitem]')]; if (!items.length) return;
    e.preventDefault(); const current = items.indexOf(document.activeElement); const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(current + step + items.length) % items.length].focus();
  }
});
$('#health-dot').addEventListener('click', () => openTab('settings'));
$('#mobile-more-button').addEventListener('click', () => { const menu = $('#mobile-more'); menu.hidden = !menu.hidden; $('#mobile-more-button').setAttribute('aria-expanded', String(!menu.hidden)); });
$('#mobile-more').addEventListener('click', e => { const b = e.target.closest('[data-t]'); if (b) openTab(b.dataset.t); });

window.addEventListener('pagehide', () => { void cleanupPhotos(); });

/* ---------- events ---------- */
$('#range').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  days = +b.dataset.d; customStart = ''; customEnd = '';
  document.querySelectorAll('#range button').forEach(x => x.classList.toggle('on', x === b));
  $('#range-from').value = cutoff(); $('#range-to').value = today();
  load(true).then(() => render());
});
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button[data-t]'); if (b) openTab(b.dataset.t); });
$('#mobile-tabs').addEventListener('click', e => { const b = e.target.closest('button[data-t]'); if (b) openTab(b.dataset.t); });
$('#apply-range').addEventListener('click', async () => {
  const from = $('#range-from').value, to = $('#range-to').value || today();
  if (!from || !to || from > to) return toast('Choose a valid date range.', 'error');
  customStart = from; customEnd = to; days = Math.max(1, Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1);
  document.querySelectorAll('#range button').forEach(x => x.classList.remove('on'));
  await load(); toast('Date range applied.', 'success');
});
$('#refresh').addEventListener('click', () => load());
bindDeleteDeviceControls();
$('#device').addEventListener('change', async e => {
  sel = e.target.value; store_.set(K.sel, sel); cal = null; notes = null; ctl = sel === 'all' ? ctl : sel;
  await load(true); render(); heartbeat();
});
$('#power-mode').addEventListener('change', async e => {
  const id = primary(), d = id ? devices[id] : null, value = e.target.value;
  if (!d || !POWER_MODES.includes(value)) { renderStatusStrip(); return; }
  const selector = e.target, previous = powerModeData(d), expectedRev = Number(previous.rev) || 0;
  selector.disabled = true;
  let timeoutHandle = null;
  const timeout = new Promise((_, reject) => { timeoutHandle = setTimeout(() => reject(new Error('Power-mode save timed out after 10 seconds.')), 10000); });
  try {
    const saved = await Promise.race([runTransaction(db, async tx => {
      const ref = doc(db, 'devices', id), snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('Device was deleted while saving power mode.');
      const currentRaw = snap.data().powerMode;
      const current = currentRaw && typeof currentRaw === 'object' ? currentRaw : { mode: currentRaw || 'normal', rev: 0 };
      const currentRev = Number(current.rev) || 0;
      if (currentRev !== expectedRev) {
        const conflict = new Error(`Changed elsewhere — now ${powerModeLabel(current.mode)} (revision ${currentRev}).`);
        conflict.code = 'power-mode-conflict'; throw conflict;
      }
      const next = { mode: value, rev: currentRev + 1, by: `web:${user.email || user.uid}`, at: Date.now() };
      tx.update(ref, { powerMode: next });
      return next;
    }), timeout]);
    devices[id] = { ...devices[id], powerMode: saved };
    renderStatusStrip(); refreshCadenceCards(); healthDotUpdate();
    toast(`Power mode saved at ${new Date(saved.at).toLocaleTimeString()}. Waking phone…`, 'success');
    try {
      const command = await api('command', { deviceId: id, type: 'sync_now', params: { powerModeRev: saved.rev } });
      toast(`Power mode saved; FCM wake ${command.pushed ? 'delivered to the messaging service' : 'queued for next sync'}. Phone application is confirmed when its device revision catches up.`, command.pushed ? 'success' : 'info');
    } catch (wakeError) {
      reportFailure('powerModeRemoteSync', wakeError, { notify: false });
      toast(`Power mode saved, but the phone wake failed: ${wakeError.message}. It will retry on the next sync.`, 'error');
    }
  } catch (error) {
    reportFailure('changePowerMode', error, { notify: false });
    try {
      const latest = await getDoc(doc(db, 'devices', id));
      if (latest.exists()) devices[id] = { ...devices[id], ...latest.data() };
    } catch (readError) { reportFailure('powerModeReconcileRead', readError, { notify: false }); }
    if (error.code === 'power-mode-conflict') toast(error.message, 'warning');
    else toast('Could not confirm power-mode save: ' + error.message + '. The latest server revision has been reloaded.', 'error');
    renderStatusStrip(); refreshCadenceCards();
  } finally { clearTimeout(timeoutHandle); selector.disabled = false; renderStatusStrip(); }
});
$('#auto').checked = store_.get(K.auto) !== '0';
$('#auto').addEventListener('change', () => { store_.set(K.auto, $('#auto').checked ? '1' : '0'); heartbeat(); });
$('#bell').addEventListener('click', () => { const d = $('#drawer'); d.hidden = !d.hidden; renderDrawer(); });
$('#drawerclose').addEventListener('click', () => { $('#drawer').hidden = true; renderDrawer(); });
window.addEventListener('resize', updateResponsiveNav);
window.addEventListener('orientationchange', updateResponsiveNav);
$('#range-from').value = cutoff(); $('#range-to').value = today();
setTheme(document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'), !!store_.get(K.theme));
if (window.matchMedia) { const themeMedia = matchMedia('(prefers-color-scheme: dark)'); const followSystemTheme = () => { if (!store_.get(K.theme)) { setTheme(themeMedia.matches ? 'dark' : 'light', false); $('#menu-theme').textContent = themeMedia.matches ? 'Switch to light theme' : 'Switch to dark theme'; if (tab !== 'settings') render(); } }; if (themeMedia.addEventListener) themeMedia.addEventListener('change', followSystemTheme); else if (themeMedia.addListener) themeMedia.addListener(followSystemTheme); }
$('#menu-theme').textContent = document.documentElement.dataset.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
setInterval(() => { renderStatusStrip(); healthDotUpdate(); if (tab === 'settings') { const host = $('#settings-health-content'); if (host) host.innerHTML = healthPanel(); } }, 30000);

/* ---------- installable app (PWA) ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#install').hidden = false; });
$('#install').addEventListener('click', async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#install').hidden = true; });
window.addEventListener('appinstalled', () => { $('#install').hidden = true; });
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data && event.data.type === 'AT_SERVICE_WORKER_FAILURE')
      reportFailure(event.data.failure?.feature || 'serviceWorker', new Error(event.data.failure?.message || 'Service worker failure'));
  });
  navigator.serviceWorker.register('sw.js').catch(error => reportFailure('registerServiceWorker', error, { notify: false }));
}

if (window.Chart) {
  const css = getComputedStyle(document.documentElement);
  Chart.defaults.color = css.getPropertyValue('--mute').trim();
  Chart.defaults.borderColor = css.getPropertyValue('--line').trim();
}

/* Final outer boundary for every dashboard view. Data-loading/listener failures render a named error state. */
function guardViewFailure(name, title, viewFn) {
  return function guardedView(...args) {
    const showFailure = error => {
      reportFailure(name, error, { notify: false });
      const message = error && error.message ? error.message : String(error || 'Unknown failure');
      setView(empty('Could not load ' + title + ': ' + message));
    };
    try {
      const result = viewFn.apply(this, args);
      if (result && typeof result.then === 'function') return result.catch(error => { showFailure(error); return undefined; });
      return result;
    } catch (error) { showFailure(error); return undefined; }
  };
}
function installViewFailureGuards() {
  appsView = guardViewFailure('appsView', 'Apps', appsView);
  screenView = guardViewFailure('screenView', 'Screen time', screenView);
  calView = guardViewFailure('calView', 'Calendar', calView);
  notesView = guardViewFailure('notesView', 'Notifications', notesView);
  insightsView = guardViewFailure('insightsView', 'Insights', insightsView);
  overview = guardViewFailure('overview', 'Overview', overview);
  deviceView = guardViewFailure('deviceView', 'Device details', deviceView);
  photosView = guardViewFailure('photosView', 'Photos', photosView);
  remoteView = guardViewFailure('remoteView', 'Remote control', remoteView);
  phonesView = guardViewFailure('phonesView', 'Phones', phonesView);
  locationView = guardViewFailure('locationView', 'Location', locationView);
  activityView = guardViewFailure('activityView', 'Activity', activityView);
  settingsView = guardViewFailure('settingsView', 'Settings', settingsView);
}

installViewFailureGuards();
startFirebase();
