import { BACKEND_URL } from './config.js';

const status = document.querySelector('#status');
const position = document.querySelector('#position');
const token = new URLSearchParams(location.search).get('token');
const DIAGNOSTICS_KEY = 'at_error_diagnostics_v1';
let coord = '';

function reportShareFailure(feature, error) {
  const top = error || new Error('Unknown failure');
  let root = top, depth = 0;
  while (root && root.cause && depth++ < 5) root = root.cause;
  const record = {
    id: 'WEB-SHARE-' + Date.now().toString(36),
    layer: 'website-share', feature,
    at: new Date().toISOString(),
    error: String(top.name || 'Error'),
    code: String(top.code || ''),
    message: String(top.message || top).slice(0, 700),
    cause: String((root && root.message) || top.message || top).slice(0, 700),
    stack: String(top.stack || '').slice(0, 6000)
  };
  try {
    const old = JSON.parse(localStorage.getItem(DIAGNOSTICS_KEY) || '[]');
    const rows = Array.isArray(old) ? old : [];
    rows.unshift(record);
    localStorage.setItem(DIAGNOSTICS_KEY, JSON.stringify(rows.slice(0, 40)));
  } catch (storageError) {
    console.warn('[ActivityTracker share] Could not persist diagnostics:', storageError);
  }
  console.error('[ActivityTracker share failure]', record, error);
  return record;
}

window.onerror = (message, source, line, column, error) => {
  reportShareFailure('share.window.onerror', error || new Error(`${message} at ${source || 'unknown'}:${line || 0}:${column || 0}`));
  return true;
};
window.onunhandledrejection = event => {
  reportShareFailure('share.unhandledrejection', event.reason || new Error('Promise rejected without a reason'));
  event.preventDefault();
};

async function refresh() {
  if (!token) { status.textContent = 'Invalid share link.'; return; }
  try {
    const response = await fetch(BACKEND_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ action: 'shareLocation', shareToken: token })
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      const serverFailure = data.failure || {};
      const cause = serverFailure.cause || data.error || `HTTP ${response.status}`;
      throw new Error(`${data.error || 'Share unavailable'}; cause: ${cause}`, { cause: new Error(cause) });
    }
    coord = `${Number(data.lat).toFixed(6)}, ${Number(data.lng).toFixed(6)}`;
    document.querySelector('#coords').textContent = coord;
    document.querySelector('#details').textContent = `Last position update: ${new Date(Number(data.timestamp)).toLocaleString()} · Link expires: ${new Date(Number(data.expiresAt)).toLocaleString()}`;
    position.hidden = false;
    status.textContent = 'Location updated ' + new Date().toLocaleTimeString();
  } catch (error) {
    position.hidden = true;
    const failure = reportShareFailure('share.refresh', error);
    status.textContent = `Location share could not refresh: ${failure.message} [${failure.id}]`;
  }
}

document.querySelector('#copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(coord);
    status.textContent = 'Coordinates copied.';
  } catch (error) {
    const failure = reportShareFailure('share.copyCoordinates', error);
    status.textContent = `Clipboard access unavailable: ${failure.message} [${failure.id}]`;
  }
});

refresh();
setInterval(() => { refresh().catch(error => reportShareFailure('share.refreshTimer', error)); }, 30000);
