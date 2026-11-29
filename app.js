import { FIREBASE_CONFIG, BACKEND_URL, SCHEMA } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getFirestore, collection, doc, query, where, orderBy, limit, onSnapshot, getDocs, getDoc, updateDoc, setDoc, deleteField, deleteDoc, Timestamp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

const $ = s => document.querySelector(s);
const K = { sel: 'at_sel', auto: 'at_auto', seen: 'at_notif_seen', theme: 'at_theme' };
const COLORS = ['#3b6df0', '#1fa98f', '#f0a020', '#e5484d', '#8e5bf0', '#8a94a6'];
const CATS = ['All', 'Birthdays', 'Holidays', 'Festivals', 'Meetings', 'Reminders', 'Other'];

/* ---------- state ---------- */
let fbApp = null, auth = null, db = null, user = null;
let devices = {};            // deviceId -> device document (live)
let sel = 'all';             // 'all' or a deviceId
let store = {};              // deviceId -> { usage, screen, hourly, samples, rollup, hourlyDays }
let data = { appUsage: [], screen: [], device: [], calendar: [], summary: [], hourly: [] };
let cal = null, days = 7, tab = 'overview', charts = [], customStart = '', customEnd = '';
let ownerSettings = {}, settingsReady = false, scriptTimeZone = 'UTC', ownerTimeZone = '', settingsRules = [];
let exportSerial = 0, exportTables = new Map(), nGroupByApp = false;
let calCat = 'All', calQ = '', calLimit = 150;
let notes = null, notesAt = 0, nMode = 'day', nDate = '', nApp = '', nSort = 'time_desc', nQ = '', nLimit = 200;
let devRange = '24h', devBucket = 'auto';
let atRes = 'hour', atRange = '24h', atApp = '';
let ctl = '';                 // device the Remote tab controls
let activityRange = 'week', lastShareLink = '';
let liveNotes = {}, unsubs = [], deviceUnsubs = {}, auditUnsub = null;
// Temporary photo relay state. No thumbnails or full images are persisted in browser storage.
let photosAuthorized = false, photosPendingOpen = false, photosDeviceId = '', photoItems = new Map(), photoBatchUnsubs = [];
let photoDocPaths = new Set(), photoBatchRefs = [], photoFullUnsub = null, photoFullPath = '', photoCursor = null, photoBusy = false;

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
    const error = result.j.error || 'request failed';
    if (error === 'unauthorized') {
      stopAll(); showLogin('Your Google sign-in session expired. Sign in again to continue.');
      try { await signOut(auth); } catch (_) { }
      throw new Error('Sign-in required.');
    }
    if (error === 'not_allowlisted') {
      stopAll(); showLogin('This Google account is not in the owner allowlist configured in Apps Script.');
      throw new Error('Google account is not authorized for this dashboard.');
    }
    throw new Error(error);
  }
  return result.j;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store_ = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} }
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
  if (power) { power.disabled = false; power.value = ['normal','saver','ultra'].includes(d.powerMode) ? d.powerMode : 'normal'; }
  const powerBy = d.powerModeChangedBy === 'phone' ? 'the phone' : 'the dashboard';
  if (powerMeta) powerMeta.textContent = `Power mode: ${powerModeLabel(d.powerMode)} · Last changed from ${powerBy}, ${ago(Number(d.powerModeChangedAt) || 0)}${d.powerModeChangedBy === 'phone' ? ' · This phone changed its battery policy.' : ''}`;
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
  } catch (e) { msg('Could not load calendar: ' + e.message); cal = cal || []; }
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
  } catch (e) { msg('Could not load notifications: ' + e.message); notes = notes || []; }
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
    '<select id="napp"></select></div>' +
    `<input id="nsearch" type="search" placeholder="Search app, title or text" value="${esc(nQ)}">` +
    `<label class="sw group-toggle"><input type="checkbox" id="ngroup" ${nGroupByApp ? 'checked' : ''}><span class="knob"></span><span>Group by app</span></label>` +
    '<div class="subtabs" id="nchips"></div>') + '<div id="nlist"></div>');
  const redraw = () => { nLimit = 200; drawNotes(); };
  $('#nmode').onchange = e => { nMode = e.target.value; redraw(); };
  $('#ndate').onchange = e => { nDate = e.target.value || today(); nMode = 'day'; $('#nmode').value = 'day'; redraw(); };
  $('#nprev').onclick = () => { nDate = shiftDay(nDate, -1); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#nnext').onclick = () => { if (nDate < today()) nDate = shiftDay(nDate, 1); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#ntoday').onclick = () => { nDate = today(); nMode = 'day'; $('#nmode').value = 'day'; $('#ndate').value = nDate; redraw(); };
  $('#nsort').onchange = e => { nSort = e.target.value; redraw(); };
  $('#napp').onchange = e => { nApp = e.target.value; redraw(); };
  $('#nsearch').oninput = e => { nQ = e.target.value; redraw(); };
  $('#ngroup').onchange = e => { nGroupByApp = e.target.checked; redraw(); };
  $('#nchips').onclick = e => { const b = e.target.closest('button'); if (b) { nApp = b.dataset.a; redraw(); } };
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

  const q = nQ.trim().toLowerCase();
  const list = inScope.filter(r => (!nApp || (r.appName || r.package) === nApp) &&
    (!q || (String(r.appName || r.package) + ' ' + String(r.title) + ' ' + String(r.text)).toLowerCase().includes(q)));
  const tsv = r => n(r.timestamp), app = r => r.appName || r.package;
  list.sort({
    time_desc: (a, b) => tsv(b) - tsv(a),
    time_asc: (a, b) => tsv(a) - tsv(b),
    date: (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : tsv(a) - tsv(b)),
    app: (a, b) => app(a).localeCompare(app(b)) || tsv(b) - tsv(a),
    appcount: (a, b) => counts[app(b)] - counts[app(a)] || app(a).localeCompare(app(b)) || tsv(b) - tsv(a)
  }[nSort]);
  if (!list.length) { $('#nlist').innerHTML = empty('No notifications captured yet — turn on notification capture and Notification access in the phone app’s Settings.'); return; }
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
    html += `<div class="nrow"><div class="d">${esc(when)}</div><div><div class="a">${mark(app(r))}` +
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


const noPhones = () => panel('<h3>No phones yet</h3><p class="hint">Open the Android app, tap <b>Pair with website (QR)</b>, then tap <b>Add phone</b> above and scan the code.</p>');

function renderBanner() {
  const el = $('#banner'); if (!el) return;
  const frozen = scope().map(id => devices[id]).filter(isFrozen);
  el.innerHTML = frozen.map(d => `<div class="note frozen">❄ <b>${esc(d.name)}</b> is frozen. ${esc(devStatus(d).t)}. Nothing new is collected and remote control is off until it is resumed in the phone app` +
    (d.frozenUntil ? ' (or the timer ends).' : '.') + ' When it resumes, usage from the frozen period is filled in automatically.</div>').join('');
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
    phones +
