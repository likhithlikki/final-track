/**
 * Activity Tracker server part (Google Apps Script, free). It replaces Firebase Cloud Functions (which need a paid plan).
 * The phone and the website read/write Firestore directly (rules in firebase/firestore.rules). This script does only what must
 * not happen in a browser or on a phone: send push messages, pair phones, e-mail alerts, hourly rollups, clean-up, migrations.
 *
 * Script Properties (Project Settings > Script properties):
 *   SERVICE_ACCOUNT  the whole JSON of a Firebase service-account key (Firebase console > Project settings > Service accounts)
 *   WEB_API_KEY      the "apiKey" value of your Firebase web app config
 *   OWNER_EMAILS     comma-separated, lower-case Google account e-mail allowlist
 * Then run setup() once, and Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
 * Owner requests carry a verified Firebase Google ID token and are allowlisted. Narrow phone-only endpoints verify the
 * Firebase ID token UID against devices/{id}.deviceUid; public coordinate sharing requires its signed expiring token.
 */

/* ===================== configuration ===================== */
const SCHEMA_VERSION = 11;
const MAX_SHARED_USERS = 5;               // Server-enforced shared-account capacity; returned by bootstrap and pairStart.
const RATE_PER_MIN = 30;                 // max remote commands per phone per minute
const KEEP_RAW_HOURS = 72;              // raw battery samples kept this long (hourly rollups are kept)
const KEEP_DAYS = 30;                   // notifications and command history
const CMD_TYPES = ['sync_now', 'ring', 'ring_stop', 'flashlight_on', 'flashlight_off', 'lock_screen',
                   'open_app', 'dnd_mode', 'bluetooth_on', 'bluetooth_off', 'set_volume', 'lost_mode', 'photos_list', 'photos_full'];

/* Schema versioning: every phone document carries schemaVersion. To change the data layout later: bump SCHEMA_VERSION,
 * add MIGRATIONS[newVersion] = function (deviceId, dev) {...} (safe to run twice), deploy a new version. Phones are migrated
 * when the website signs in (action "bootstrap") and by the nightly job. */
const MIGRATIONS = {
  2: function (deviceId, dev) { updateDoc_('/devices/' + deviceId, { featureSchemaVersion: 2, lostMode: dev.lostMode === true }); },
  3: function (deviceId, dev) { updateDoc_('/devices/' + deviceId, { featureSchemaVersion: 3, lostMode: dev.lostMode === true }); },
  4: function (deviceId, dev) {
    updateDoc_('/devices/' + deviceId, { linkedAccountHidden: true }, Object.prototype.hasOwnProperty.call(dev, 'ownerEmail') ? ['ownerEmail'] : []);
  },
  5: function (deviceId, dev) {
    if (!dev.collectionFrequencyMinutes) updateDoc_('/devices/' + deviceId, { collectionFrequencyMinutes: 15 });
  },
  6: function (deviceId, dev) {
    if (!dev.collectionTimeZone) updateDoc_('/devices/' + deviceId, { collectionTimeZone: Session.getScriptTimeZone() });
  },
  7: function (deviceId, dev) {
    const live = [5, 10, 15, 30, 60].includes(Number(dev.collectionLiveSeconds)) ? Number(dev.collectionLiveSeconds) : 15;
    const idle = [1, 2, 5, 10, 15].includes(Number(dev.collectionIdleMinutes)) ? Number(dev.collectionIdleMinutes) : 1;
    const background = [15, 30, 60, 180, 480].includes(Number(dev.collectionFrequencyMinutes)) ? Number(dev.collectionFrequencyMinutes) : 15;
    updateDoc_('/devices/' + deviceId, { collectionLiveSeconds: live, collectionIdleMinutes: idle, collectionFrequencyMinutes: background });
  },
  8: function (deviceId, dev) {
    const cadence = collectionCadenceDefaults_(dev);
    updateDoc_('/devices/' + deviceId, cadence);
  },
  9: function (deviceId, dev) {
    updateDoc_('/devices/' + deviceId, Object.assign({}, collectionCadenceDefaults_(dev), powerModeDefaults_(dev)));
  },
  10: function (deviceId, dev) {
    // Photo relay uses short-lived subcollections and a phone-local opt-in switch; no root fields need rewriting.
  },
  11: function (deviceId, dev) {
    // Initialize the multi-user access list without changing legacy ownerUid metadata.
    if (!Array.isArray(dev.sharedUids)) updateDoc_('/devices/' + deviceId, { sharedUids: [] });
  }
};

function cadenceValue_(value, allowed, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && allowed.indexOf(value) >= 0 ? value : fallback;
}
function powerModeDefaults_(dev) {
  const d = dev || {}, old = d.powerMode && typeof d.powerMode === 'object' ? d.powerMode : null;
  const mode = old ? old.mode : d.powerMode;
  const legacyBy = d.powerModeChangedBy === 'phone' ? 'phone:legacy' : 'web:legacy';
  return { powerMode: {
    mode: ['normal', 'saver', 'ultra'].indexOf(mode) >= 0 ? mode : 'normal',
    rev: old && Number.isSafeInteger(Number(old.rev)) ? Number(old.rev) : 0,
    by: old && typeof old.by === 'string' ? old.by : legacyBy,
    at: old && typeof old.at === 'number' ? old.at : (typeof d.powerModeChangedAt === 'number' ? d.powerModeChangedAt : Date.now())
  } };
}
function collectionCadenceDefaults_(dev) {
  const d = dev || {};
  return {
    collectionLiveSeconds: cadenceValue_(d.collectionLiveSeconds, [5, 10, 15, 30, 60], 15),
    collectionIdleMinutes: cadenceValue_(d.collectionIdleMinutes, [1, 2, 5, 10, 15], 1),
    collectionFrequencyMinutes: cadenceValue_(d.collectionFrequencyMinutes, [15, 30, 60, 180, 480], 15),
    collectionChangedBy: ['phone', 'dashboard'].indexOf(d.collectionChangedBy) >= 0 ? d.collectionChangedBy : 'dashboard',
    collectionChangedAt: typeof d.collectionChangedAt === 'number' ? d.collectionChangedAt : Date.now()
  };
}

/** Execute optional work without aborting its parent; the failure is always logged with its feature label. */
function safeRun_(label, fn, fallback) {
  try { return fn(); }
  catch (err) { logRecoverableFailure_(err, 'safeRun_', String(label || 'optional operation')); return fallback === undefined ? null : fallback; }
}
/** Execute required work and preserve the original exception as cause while adding the failing step. */
function safeRunOrThrow_(label, fn) {
  try { return fn(); }
  catch (err) {
    const wrapped = new Error(String(label || 'Operation') + ' failed: ' + String(err && err.message || err));
    wrapped.name = err && err.name || 'Error';
    wrapped.code = err && err.code || 'operation_failed';
    wrapped.cause = err;
    throw wrapped;
  }
}
function stepError_(label, err) {
  const wrapped = new Error(String(label || 'Operation') + ' failed: ' + String(err && err.message || err));
  wrapped.name = err && err.name || 'Error'; wrapped.code = err && err.code || 'operation_failed'; wrapped.cause = err;
  return wrapped;
}
/** Continue a scheduled batch when one item fails; include a privacy-preserving item identifier. */
function forEachItemSafe_(items, functionName, itemLabel, callback) {
  (items || []).forEach(function (item) {
    const label = safeRun_('build item failure label', function () { return itemLabel(item); }, 'item=unknown');
    try { callback(item); }
    catch (err) { logRecoverableFailure_(err, functionName, 'process ' + label); }
  });
}
function sendEmailSafe_(label) {
  const args = Array.prototype.slice.call(arguments, 1);
  // Mail is optional delivery layered over the primary device operation. Log the exact provider
  // exception and return false so a single email failure cannot abort pairing, alerts or a batch.
  return safeRun_(label || 'MailApp.sendEmail', function () { MailApp.sendEmail.apply(MailApp, args); return true; }, false);
}
function mailQuota_(label) {
  return safeRunOrThrow_('Read MailApp daily quota for ' + String(label || 'email operation'), function () { return MailApp.getRemainingDailyQuota(); });
}

/* ===================== setup (run from the editor) ===================== */
function setupImpl_() {
  cfg_();
  token_();                                              // proves the service-account key works
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('rollupHourly').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('checkAlerts').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('sendWeeklySummaries').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('dailyMaintenance').timeBased().everyDays(1).atHour(3).create();
  ScriptApp.newTrigger('cleanupPhotoRelays').timeBased().everyMinutes(15).create();
  mailQuota_('setup permission check');                 // makes Google ask for the e-mail permission now
  Logger.log('Setup OK. Owner allowlist loaded. Now: Deploy > New deployment > Web app (Execute as: Me, access: Anyone) and paste the /exec URL into website/config.js.');
}

function setup() { return runGuardedJob_('setup', function () { return setupImpl_(); }); }


/* ===================== configuration + Google auth for Firestore/FCM ===================== */
let CFG_ = null;
function cfg_() {
  if (!CFG_) {
    const p = PropertiesService.getScriptProperties();
    const raw = p.getProperty('SERVICE_ACCOUNT'), key = p.getProperty('WEB_API_KEY');
    const owners = (p.getProperty('OWNER_EMAILS') || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (!raw || !key || !owners.length) throw new Error('Set Script Properties SERVICE_ACCOUNT, WEB_API_KEY, and OWNER_EMAILS first.');
    const sa = JSON.parse(raw);
    CFG_ = { sa: sa, project: sa.project_id, apiKey: key.trim(), ownerEmails: owners };
  }
  return CFG_;
}
/** OAuth token for the service account (cached ~55 min). Scopes: Firestore + push. */
function token_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('sa_token');
  if (hit) return hit;
  const sa = cfg_().sa, now = Math.floor(Date.now() / 1000);
  const enc = o => Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, '');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging' });
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeRsaSha256Signature(unsigned, sa.private_key)).replace(/=+$/, '');
  const r = safeRunOrThrow_('Fetch Google service-account OAuth token', function () { return UrlFetchApp.fetch('https://oauth2.googleapis.com/token', { method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig } }); });
  const j = JSON.parse(r.getContentText());
  if (!j.access_token) throw new Error('Could not get a Google token: ' + r.getContentText());
  cache.put('sa_token', j.access_token, 3300);
  return j.access_token;
}

/* ===================== Firestore REST helpers ===================== */
const base_ = () => 'https://firestore.googleapis.com/v1/projects/' + cfg_().project + '/databases/(default)/documents';
function toFs_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs_) } };
  const f = {}; Object.keys(v).forEach(k => { f[k] = toFs_(v[k]); });
  return { mapValue: { fields: f } };
}
function fromFs_(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs_);
  if ('mapValue' in v) return fields_(v.mapValue.fields || {});
  return null;
}
function fields_(f) { const o = {}; Object.keys(f || {}).forEach(k => { o[k] = fromFs_(f[k]); }); return o; }
function fetchJson_(url, opt) {
  opt.muteHttpExceptions = true;
  opt.headers = Object.assign({ Authorization: 'Bearer ' + token_() }, opt.headers || {});
  const r = safeRunOrThrow_('Fetch Firestore REST request', function () { return UrlFetchApp.fetch(url, opt); }), code = r.getResponseCode(), text = r.getContentText();
  if (code === 404) return null;
  if (code >= 300) throw new Error('Firestore ' + code + ': ' + text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}
/** One document as a plain object (null if missing). */
function getDoc_(path) {
  const d = fetchJson_(base_() + path, { method: 'get' });
  return d ? fields_(d.fields) : null;
}
/** Merges [obj]'s top-level fields into the document (creates it if missing); [deleteFields] are removed. */
function updateDoc_(path, obj, deleteFields) {
  const names = Object.keys(obj).concat(deleteFields || []);
  const mask = names.map(k => 'updateMask.fieldPaths=' + encodeURIComponent('`' + k + '`')).join('&');
  const f = {}; Object.keys(obj).forEach(k => { f[k] = toFs_(obj[k]); });
  return fetchJson_(base_() + path + '?' + mask, { method: 'patch', contentType: 'application/json', payload: JSON.stringify({ fields: f }) });
}
/** A Firestore commit write for an update; useful when a root field and subcollection must change atomically. */
function updateWrite_(path, obj, deleteFields) {
  const f = {}; Object.keys(obj || {}).forEach(k => { f[k] = toFs_(obj[k]); });
  return {
    update: { name: docName_(path), fields: f },
    updateMask: { fieldPaths: Object.keys(obj || {}).concat(deleteFields || []) }
  };
}
/** filters: [[field, op, value]] with op in EQUAL, LESS_THAN, GREATER_THAN, GREATER_THAN_OR_EQUAL, IS_NOT_NULL. Returns [{_name, ...fields}]. */
function query_(parentPath, collectionId, filters, orderField, dir, lim, namesOnly) {
  const fs = (filters || []).map(f => f[1] === 'IS_NOT_NULL'
    ? { unaryFilter: { op: 'IS_NOT_NULL', field: { fieldPath: f[0] } } }
    : { fieldFilter: { field: { fieldPath: f[0] }, op: f[1], value: toFs_(f[2]) } });
  const q = { from: [{ collectionId: collectionId }] };
  if (fs.length) q.where = fs.length === 1 ? fs[0] : { compositeFilter: { op: 'AND', filters: fs } };
  if (orderField) q.orderBy = [{ field: { fieldPath: orderField }, direction: dir || 'ASCENDING' }];
  if (lim) q.limit = lim;
  if (namesOnly) q.select = { fields: [{ fieldPath: '__name__' }] };
  const res = fetchJson_(base_() + parentPath + ':runQuery', { method: 'post', contentType: 'application/json', payload: JSON.stringify({ structuredQuery: q }) }) || [];
  return res.filter(x => x.document).map(x => Object.assign({ _name: x.document.name }, fields_(x.document.fields)));
}
function commit_(writes) {
  for (let i = 0; i < writes.length; i += 400)
    fetchJson_('https://firestore.googleapis.com/v1/projects/' + cfg_().project + '/databases/(default)/documents:commit',
      { method: 'post', contentType: 'application/json', payload: JSON.stringify({ writes: writes.slice(i, i + 400) }) });
}
const docName_ = path => 'projects/' + cfg_().project + '/databases/(default)/documents' + path;

/** FCM push (HTTP v1). Returns true when Google accepted it. */
function push_(dev, deviceId, data, ttlSec) {
  if (!dev.fcmToken) { logRecoverableFailure_(new Error('No FCM token is registered for this device.'), 'push_', 'send_push; skipped because token is missing'); return false; }
  try {
    const r = safeRunOrThrow_('Send Firebase Cloud Messaging push', function () { return UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + cfg_().project + '/messages:send', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + token_() },
      payload: JSON.stringify({ message: { token: dev.fcmToken, data: data, android: { priority: 'HIGH', ttl: ttlSec + 's' } } }) }); });
    if (r.getResponseCode() === 200) return true;
    const body = String(r.getContentText() || '').slice(0, 500);
    if (/UNREGISTERED|NOT_FOUND/.test(body)) {
      try { updateDoc_('/devices/' + deviceId, { fcmToken: '' }); }
      catch (cleanupError) { logRecoverableFailure_(cleanupError, 'push_', 'clear_rejected_fcm_token'); }
    }
    logRecoverableFailure_(new Error('FCM returned HTTP ' + r.getResponseCode() + (body ? ': ' + body : '')), 'push_', 'send_push; delivery rejected by FCM');
    return false;
  } catch (err) {
    logRecoverableFailure_(err, 'push_', 'send_push; network or authentication failure');
    return false;
  }
}

/* ===================== who is calling ===================== */
/** Checks the Google sign-in token from the website. Returns {uid, email} or null. Phones (anonymous) are refused. */
function verifyUser_(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100) return null;
  // Deliberately verify the Firebase ID token with Identity Toolkit on every owner API call;
  // do not cache a previous verification result across requests.
  const r = safeRunOrThrow_('Verify Google account with Firebase Identity Toolkit', function () { return UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(cfg_().apiKey),
    { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: idToken }) }); });
  if (r.getResponseCode() !== 200) return null;
  const j = JSON.parse(r.getContentText());
  if (!j.users || !j.users.length) return null;
  const u = j.users[0];
  if (!(u.providerUserInfo || []).some(p => p.providerId === 'google.com')) return null;
  const email = String(u.email || '').trim().toLowerCase();
  return { uid: u.localId, email: email, allowed: !!email && cfg_().ownerEmails.indexOf(email) >= 0 };
}
function accessibleDevice_(user, deviceId) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(deviceId))) throw new Error('bad device id');
  const dev = getDoc_('/devices/' + deviceId);
  const shared = !!dev && Array.isArray(dev.sharedUids) && dev.sharedUids.indexOf(user.uid) >= 0;
  if (!dev || (user.allowed !== true && !shared)) throw new Error('Not your device.');
  return dev;
}
const isFrozen_ = d => d.state === 'frozen' && (!d.frozenUntil || d.frozenUntil > Date.now());
const sha256hex_ = s => Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s).map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');

/* ===================== HTTP entry points ===================== */
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
const fail_ = (msg, code) => { const text = String(msg || 'Request failed'); return json_({ ok: false, error: text, failure: { code: code || 'request_rejected', layer: 'apps-script', function: 'doPost', message: text, cause: text, traceId: '', at: new Date().toISOString() } }); };

/** Structured, cross-layer diagnostic envelope. Never return stack traces or credentials to the browser. */
function failureInfo_(err, functionName, action) {
  const top = err || new Error('Unknown failure');
  let root = top, depth = 0;
  while (root && root.cause && depth++ < 5) root = root.cause;
  const message = String(top.message || top || 'Unknown failure').slice(0, 500);
  const cause = String((root && root.message) || message).slice(0, 500);
  const traceId = 'AT-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 0xFFFFFF).toString(36);
  const info = {
    code: String(top.code || 'feature_execution_failed'), layer: 'apps-script', function: functionName || 'unknown',
    action: action || '', message: message, cause: cause, exceptionType: String(top.name || 'Error'),
    traceId: traceId, at: new Date().toISOString()
  };
  try {
    Logger.log('[ActivityTrackerFailure] ' + JSON.stringify(Object.assign({}, info, {
      stack: String(top.stack || '').slice(0, 6000)
    })));
  } catch (loggingError) { if (typeof console !== 'undefined' && console.warn) console.warn('[ActivityTrackerFailure] diagnostic logger unavailable; original failure=' + String(top && top.message || top) + '; logger cause=' + String(loggingError && loggingError.message || loggingError)); }
  return info;
}
/** Records best-effort failures that intentionally use a fallback rather than aborting the parent feature. */
function logRecoverableFailure_(err, functionName, action) {
  return failureInfo_(err, functionName, action || 'recoverable_operation');
}
function failureResponse_(err, functionName, action, user) {
  const info = failureInfo_(err, functionName, action);
  if (user && user.allowed === true) return json_({ ok: false, error: info.message, failure: info });
  const safeFailure = { code: info.code, layer: info.layer, function: info.function, action: info.action, traceId: info.traceId, at: info.at };
  return json_({ ok: false, error: 'The ' + String(action || 'request') + ' request failed. Reference: ' + info.traceId + '. Check with the registered owner if the problem continues.', failure: safeFailure });
}
function runApiAction_(functionName, action, callback, user) {
  try { return json_(callback()); }
  catch (err) {
    const labelled = new Error(String(functionName || action || 'API action') + ' (' + String(action || 'request') + ') failed: ' + String(err && err.message || err));
    labelled.name = err && err.name || 'Error'; labelled.code = err && err.code || 'api_action_failed'; labelled.cause = err;
    return failureResponse_(labelled, functionName, action, user);
  }
}
function runGuardedJob_(functionName, callback) {
  try { return callback(); }
  catch (err) { return { ok: false, error: String(err.message || err), failure: failureInfo_(err, functionName, '') }; }
}

function doGet() { try { return json_({ ok: true, service: 'activity-tracker', schema: SCHEMA_VERSION }); } catch (err) { return failureResponse_(err, 'doGet', 'health'); } }

function doPost(e) {
  let p;
  try { p = JSON.parse(e && e.postData && e.postData.contents || ''); } catch (x) { return failureResponse_(x, 'doPost', 'parse_request'); }
  try {
    // These two narrow endpoints have their own authentication: phoneAlert accepts only a phone's Firebase UID
    // matching devices/{id}.deviceUid; shareLocation accepts only a valid, unexpired signed share token.
    if (p.action === 'shareLocation') return runApiAction_('shareLocation_', p.action, function () { return shareLocation_(p); });
    if (p.action === 'phoneAlert') return runApiAction_('phoneAlert_', p.action, function () { return phoneAlert_(p); });
    if (p.action === 'watchAlert') return runApiAction_('watchAlert_', p.action, function () { return watchAlert_(p); });
    if (p.action === 'viewLinkedEmail') return runApiAction_('viewLinkedEmail_', p.action, function () { return viewLinkedEmail_(p); });
    if (p.action === 'pairStart') return runApiAction_('pairStart_', p.action, function () { return pairStart_(p); });
    if (p.action === 'pairCancel') return runApiAction_('pairCancel_', p.action, function () { return pairCancel_(p); });
    const user = verifyUser_(p.idToken);
    if (!user) return fail_('unauthorized');
    switch (p.action) {
      case 'pair':      return runApiAction_('pair_', p.action, function () { return Object.assign({ ok: true }, pair_(user, p)); }, user);
      case 'pairByPin': return runApiAction_('pairByPin_', p.action, function () { return Object.assign({ ok: true }, pairByPin_(user, p)); }, user);
      case 'command':   return runApiAction_('command_', p.action, function () { return Object.assign({ ok: true }, command_(user, p)); }, user);
      case 'verifyViewPin': return runApiAction_('verifyViewPin_', p.action, function () { return verifyViewPin_(user, p); }, user);
      case 'heartbeat': return runApiAction_('heartbeat_', p.action, function () { return Object.assign({ ok: true }, heartbeat_(user, p)); }, user);
      case 'bootstrap': return runApiAction_('bootstrap_', p.action, function () { return Object.assign({ ok: true }, bootstrap_(user)); }, user);
      case 'testAlert': return runApiAction_('testAlert_', p.action, function () { return Object.assign({ ok: true }, testAlert_(user)); }, user);
      case 'testUsageLimit': return runApiAction_('testUsageLimitEmail_', p.action, function () { return Object.assign({ ok: true }, testUsageLimitEmail_(user)); }, user);
      case 'testWeeklySummary': return runApiAction_('testWeeklySummary_', p.action, function () { return Object.assign({ ok: true }, testWeeklySummary_(user)); }, user);
      case 'setGeofence': return runApiAction_('setGeofence_', p.action, function () { return Object.assign({ ok: true }, setGeofence_(user, p)); }, user);
      case 'deleteGeofence': return runApiAction_('deleteGeofence_', p.action, function () { return Object.assign({ ok: true }, deleteGeofence_(user, p)); }, user);
      case 'renamePlace': return runApiAction_('renamePlace_', p.action, function () { return Object.assign({ ok: true }, renamePlace_(user, p)); }, user);
      case 'createShare': return runApiAction_('createShare_', p.action, function () { return Object.assign({ ok: true }, createShare_(user, p)); }, user);
      case 'revokeShare': return runApiAction_('revokeShare_', p.action, function () { return Object.assign({ ok: true }, revokeShare_(user, p)); }, user);
      case 'revokeLocationShare': return runApiAction_('revokeLocationShare_', p.action, function () { return Object.assign({ ok: true }, revokeLocationShare_(user, p)); }, user);
      default:          return fail_('unknown action');
    }
  } catch (err) { return failureResponse_(err, 'doPost', p && p.action, null); }
}


/* ===================== phone-only linked-account reveal ===================== */
function setViewPinImpl_(pin) {
  const value = String(pin || '');
  if (!/^[0-9]{4,8}$/.test(value)) throw new Error('View PIN must contain 4–8 digits.');
  const salt = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
  PropertiesService.getScriptProperties().setProperty('VIEW_PIN_HASH', salt + '$' + sha256hex_(salt + ':' + value));
  const props = PropertiesService.getScriptProperties().getProperties();
  Object.keys(props).filter(k => k.indexOf('VIEW_PIN_STATE_') === 0).forEach(k => PropertiesService.getScriptProperties().deleteProperty(k));
  Logger.log('VIEW_PIN_HASH updated. Delete the plaintext setViewPin argument from the Apps Script editor history.');
  return 'View PIN hash saved. Remove the plaintext argument from the Apps Script editor history.';
}

function setViewPin(pin) { return runGuardedJob_('setViewPin', function () { return setViewPinImpl_(pin); }); }

function viewPinStateKey_(deviceId) { return 'VIEW_PIN_STATE_' + sha256hex_(deviceId).slice(0, 24); }
function viewPinAttemptLog_(deviceId, result) {
  Logger.log('VIEW_PIN_ATTEMPT device=' + sha256hex_(String(deviceId || '')).slice(0, 12) + ' result=' + result);
}
function viewLinkedEmail_(p) {
  const generic = 'Unable to reveal the linked account. Check the PIN and try again later.';
  const deviceId = String(p.deviceId || '');
  const uid = verifyFirebaseUid_(p.idToken);
  if (!uid || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
    viewPinAttemptLog_(deviceId, 'unauthorized');
    throw new Error(generic);
  }
  const dev = getDoc_('/devices/' + deviceId);
  if (!dev || dev.deviceUid !== uid || !dev.ownerUid) {
    viewPinAttemptLog_(deviceId, 'unauthorized');
    throw new Error(generic);
  }
  const pin = String(p.pin || '');
  const props = PropertiesService.getScriptProperties();
  const configured = props.getProperty('VIEW_PIN_HASH') || '';
  const parts = configured.split('$');
  if (!/^[0-9]{4,8}$/.test(pin) || parts.length !== 2 || !parts[0] || !/^[a-f0-9]{64}$/.test(parts[1])) {
    viewPinAttemptLog_(deviceId, 'rejected');
    throw new Error(generic);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const key = viewPinStateKey_(deviceId), now = Date.now();
    let state = {};
    try { state = JSON.parse(props.getProperty(key) || '{}'); } catch (e) { logRecoverableFailure_(e, 'setViewPinImpl_', 'parse_view_pin_attempt_state; reset to empty state'); state = {}; }
    state.failures = Number(state.failures || 0);
    state.lockouts = Number(state.lockouts || 0);
    state.lockedUntil = Number(state.lockedUntil || 0);
    state.windowStart = Number(state.windowStart || now);
    if (state.lockedUntil > now) {
      viewPinAttemptLog_(deviceId, 'locked');
      throw new Error(generic);
    }
    if (now - state.windowStart > 15 * 60 * 1000) { state.failures = 0; state.windowStart = now; }
    const correct = parts[1] === sha256hex_(parts[0] + ':' + pin);
    if (!correct) {
      state.failures++;
      let outcome = 'failure';
      if (state.failures >= 5) {
        state.lockouts++;
        const delay = Math.min(24 * 60 * 60 * 1000, 15 * 60 * 1000 * Math.pow(2, Math.min(6, state.lockouts - 1)));
        state.lockedUntil = now + delay;
        state.failures = 0;
        state.windowStart = now;
        outcome = 'locked_' + Math.round(delay / 60000) + 'm';
      }
      props.setProperty(key, JSON.stringify(state));
      viewPinAttemptLog_(deviceId, outcome);
      throw new Error(generic);
    }
    // Only fetch the private owner document after both the device identity and the view PIN have passed.
    const owner = getDoc_('/users/' + dev.ownerUid);
    const email = owner && String(owner.email || '').trim();
    if (!email) {
      viewPinAttemptLog_(deviceId, 'missing_linked_account');
      throw new Error(generic);
    }
    props.setProperty(key, JSON.stringify({ failures: 0, lockouts: 0, lockedUntil: 0, windowStart: now }));
    viewPinAttemptLog_(deviceId, 'success');
    return { ok: true, email: email };
  } finally { lock.releaseLock(); }
}

/** Owner-side reauthentication for sensitive temporary gallery viewing. Shares the existing PIN lockout state. */
function verifyViewPin_(user, p) {
  const generic = 'Unable to verify the view PIN. Check it and try again later.';
  const deviceId = String(p.deviceId || '');
  accessibleDevice_(user, deviceId);
  const pin = String(p.pin || ''), props = PropertiesService.getScriptProperties();
  const configured = props.getProperty('VIEW_PIN_HASH') || '', parts = configured.split('$');
  if (!/^[0-9]{4,8}$/.test(pin) || parts.length !== 2 || !parts[0] || !/^[a-f0-9]{64}$/.test(parts[1])) {
    viewPinAttemptLog_(deviceId, 'rejected'); throw new Error(generic);
  }
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const key = viewPinStateKey_(deviceId), now = Date.now();
    let state = {}; try { state = JSON.parse(props.getProperty(key) || '{}'); } catch (e) { logRecoverableFailure_(e, 'verifyViewPin_', 'parse_view_pin_attempt_state; reset to empty state'); state = {}; }
    state.failures = Number(state.failures || 0); state.lockouts = Number(state.lockouts || 0);
    state.lockedUntil = Number(state.lockedUntil || 0); state.windowStart = Number(state.windowStart || now);
    if (state.lockedUntil > now) { viewPinAttemptLog_(deviceId, 'locked'); throw new Error(generic); }
    if (now - state.windowStart > 15 * 60 * 1000) { state.failures = 0; state.windowStart = now; }
    const correct = parts[1] === sha256hex_(parts[0] + ':' + pin);
    if (!correct) {
      state.failures++; let outcome = 'failure';
      if (state.failures >= 5) {
        state.lockouts++;
        const delay = Math.min(24 * 60 * 60 * 1000, 15 * 60 * 1000 * Math.pow(2, Math.min(6, state.lockouts - 1)));
        state.lockedUntil = now + delay; state.failures = 0; state.windowStart = now; outcome = 'locked_' + Math.round(delay / 60000) + 'm';
      }
      props.setProperty(key, JSON.stringify(state)); viewPinAttemptLog_(deviceId, outcome); throw new Error(generic);
    }
    props.setProperty(key, JSON.stringify({ failures: 0, lockouts: 0, lockedUntil: 0, windowStart: now }));
    viewPinAttemptLog_(deviceId, 'success'); return { ok: true, verified: true };
  } finally { lock.releaseLock(); }
}

/* ===================== QR and four-digit PIN pairing ===================== */
function pairPending_() {
  const props = PropertiesService.getScriptProperties();
  let pending = {};
  try { pending = JSON.parse(props.getProperty('PAIR_PENDING') || '{}'); } catch (e) { logRecoverableFailure_(e, 'pairPending_', 'parse_pending_pairings; reset to empty state'); pending = {}; }
  const now = Date.now();
  Object.keys(pending).forEach(id => { if (!pending[id] || Number(pending[id].expiresAt || 0) <= now) delete pending[id]; });
  return pending;
}
function savePairPending_(pending) { PropertiesService.getScriptProperties().setProperty('PAIR_PENDING', JSON.stringify(pending)); }
function pairStartLog_(deviceId, outcome) {
  Logger.log('PAIR_START device=' + sha256hex_(String(deviceId || '')).slice(0, 12) + ' result=' + outcome);
}
function pairStart_(p) {
  const deviceId = String(p.deviceId || ''), uid = verifyFirebaseUid_(p.idToken);
  if (!uid || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) { pairStartLog_(deviceId, 'unauthorized'); throw new Error('Phone pairing could not be started.'); }
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const props = PropertiesService.getScriptProperties(), now = Date.now();
    const starts = (function () { try { return JSON.parse(props.getProperty('PAIR_STARTS') || '[]'); } catch (e) { logRecoverableFailure_(e, 'pairStart_', 'parse_pair_start_rate_state; reset rate history'); return []; } })()
      .map(Number).filter(t => t > now - 10 * 60 * 1000);
    if (starts.length >= 20) { pairStartLog_(deviceId, 'rate_limited'); throw new Error('Pairing is temporarily rate-limited. Try again in a few minutes.'); }
    starts.push(now); props.setProperty('PAIR_STARTS', JSON.stringify(starts));

    const dev = getDoc_('/devices/' + deviceId);
    if (!dev || dev.deviceUid !== uid) { pairStartLog_(deviceId, 'device_rejected'); throw new Error('This phone is not eligible to start pairing.'); }
    const pending = pairPending_();
    // Re-starting on the same phone replaces its former pending code; other active phones count toward the cap.
    delete pending[deviceId];
    if (Object.keys(pending).length >= 5) { pairStartLog_(deviceId, 'pending_cap'); throw new Error('There are already five active pairing codes. Wait for one to expire.'); }

    let code = '', unique = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const digits = (Utilities.getUuid() + Utilities.getUuid()).replace(/[^0-9]/g, '');
      const candidate = (digits + '0000').slice(0, 4);
      const collision = Object.keys(pending).some(id => sha256hex_(pending[id].salt + ':' + candidate) === pending[id].hash);
      if (!collision) { code = candidate; unique = true; break; }
    }
    if (!unique) throw new Error('Could not generate a unique pairing code. Try again.');
    const salt = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    const expiresAt = now + 3 * 60 * 1000;
    pending[deviceId] = { phoneUid: uid, salt: salt, hash: sha256hex_(salt + ':' + code), expiresAt: expiresAt };
    savePairPending_(pending);
    pairStartLog_(deviceId, 'created');
    return { ok: true, code: code, expiresAt: expiresAt, maxSharedUsers: MAX_SHARED_USERS };
  } finally { lock.releaseLock(); }
}
function pairCancel_(p) {
  const deviceId = String(p.deviceId || ''), uid = verifyFirebaseUid_(p.idToken);
  if (!uid || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) throw new Error('Pairing cancellation could not be verified.');
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const dev = getDoc_('/devices/' + deviceId);
    if (!dev || dev.deviceUid !== uid) throw new Error('Pairing cancellation could not be verified.');
    const pending = pairPending_(); delete pending[deviceId]; safeRunOrThrow_('QR pairing cancellation was verified, but clearing the pending QR/PIN record failed', function () { return savePairPending_(pending); });
    pairStartLog_(deviceId, 'cancelled');
    return { ok: true, cancelled: true };
  } finally { lock.releaseLock(); }
}
function recordPairEvent_(uid, deviceId, method, status) {
  if (!uid) return;
  const id = Utilities.getUuid().replace(/-/g, '').slice(0, 24);
  try {
    updateDoc_('/users/' + uid + '/pair_events/' + id, {
      method: String(method || 'PIN'), status: String(status || 'failed'),
      deviceId: String(deviceId || ''), timestamp: Date.now()
    });
  } catch (e) { logRecoverableFailure_(e, 'recordPairEvent_', 'write_pair_audit_event; uid_hash=' + sha256hex_(uid).slice(0, 10)); }
}
function grantPairAccess_(user, deviceId, dev, method, now) {
  // Registered owners already have fleet-wide access; redeeming a code must not claim the device.
  if (user.allowed === true) {
    safeRunOrThrow_('grantPairAccess_: clear legacy pairing fields for registered owner', function () { return updateDoc_('/devices/' + deviceId, {}, ['pair', 'ownerEmail']); });
    return { registeredOwner: true, sharedUids: Array.isArray(dev.sharedUids) ? dev.sharedUids : [] };
  }
  const sharedUids = Array.isArray(dev.sharedUids) ? dev.sharedUids.slice() : [];
  if (sharedUids.indexOf(user.uid) < 0 && sharedUids.length >= MAX_SHARED_USERS) {
    throw new Error('This phone already has the maximum of ' + MAX_SHARED_USERS + ' people paired. Ask the owner to remove someone first.');
  }
  if (sharedUids.indexOf(user.uid) < 0) sharedUids.push(user.uid);
  safeRunOrThrow_('grantPairAccess_: atomically write this device sharedUids and shares/' + user.uid, function () { return commit_([
    updateWrite_('/devices/' + deviceId, { sharedUids: sharedUids }, ['pair', 'ownerEmail']),
    updateWrite_('/devices/' + deviceId + '/shares/' + user.uid, {
      email: user.email, pairedAt: now, method: method
    })
  ]); });
  return { registeredOwner: false, sharedUids: sharedUids };
}

function qrPair_(user, deviceId, code) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId) || code.length < 8) throw new Error('Bad QR code.');
  const dev = getDoc_('/devices/' + deviceId);
  if (!dev) throw new Error('Phone not found. Open the app and show the QR again.');
  const pair = dev.pair;
  if (!pair || !pair.hash || pair.expiresAt < Date.now()) throw new Error('This QR code expired. Open "Pair with website" in the app for a new one.');
  if ((pair.attempts || 0) >= 5) throw new Error('Too many wrong attempts. Show a new QR in the app.');
  if (pair.hash !== sha256hex_(code)) {
    updateDoc_('/devices/' + deviceId, { pair: { hash: pair.hash, expiresAt: pair.expiresAt, attempts: (pair.attempts || 0) + 1 } });
    throw new Error('Wrong code.');
  }
  const now = Date.now();
  grantPairAccess_(user, deviceId, dev, 'QR', now);
  // A successful QR redemption invalidates any outstanding PIN for this same device.
  const pending = pairPending_(); delete pending[deviceId]; safeRunOrThrow_('QR pairing access was granted, but clearing the pending QR/PIN record failed', function () { return savePairPending_(pending); });
  if (!user.allowed) {
    try { mail_(user, user.email, 'Shared phone access granted', 'You now have access to ' + (dev.name || 'Phone') + ' in Activity Tracker.'); } catch (e) { logRecoverableFailure_(e, 'pair_', 'send_optional_access_granted_email; pairing remains successful'); }
  }
  return { name: dev.name || 'Phone', model: dev.model || '', deviceId: deviceId, registeredOwner: user.allowed === true };
}
function pair_(user, p) {
  const deviceId = String(p.deviceId || ''), code = String(p.code || '').trim().toUpperCase();
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const result = qrPair_(user, deviceId, code);
    recordPairEvent_(user.uid, deviceId, 'QR', 'success');
    return result;
  } catch (err) {
    recordPairEvent_(user.uid, /^[A-Za-z0-9_-]{8,64}$/.test(deviceId) ? deviceId : '', 'QR', 'failed');
    throw err;
  } finally { lock.releaseLock(); }
}
function pairPinStateKey_(uid) { return 'PAIR_PIN_STATE_' + sha256hex_(uid).slice(0, 24); }
function pairByPin_(user, p) {
  const code = String(p.code || '').trim();
  const generic = 'Pairing code is invalid, expired, or temporarily locked.';
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const props = PropertiesService.getScriptProperties(), now = Date.now(), key = pairPinStateKey_(user.uid);
    let state = {};
    try { state = JSON.parse(props.getProperty(key) || '{}'); } catch (e) { logRecoverableFailure_(e, 'pairByPin_', 'parse_pair_pin_lockout_state; reset to empty state'); state = {}; }
    state.failures = Number(state.failures || 0); state.lockouts = Number(state.lockouts || 0); state.lockedUntil = Number(state.lockedUntil || 0);
    if (state.lockedUntil > now) {
      recordPairEvent_(user.uid, '', 'PIN', 'locked');
      throw new Error(generic);
    }
    let pending = pairPending_(), matchedId = '';
    if (/^[0-9]{4}$/.test(code)) {
      Object.keys(pending).some(id => {
        const rec = pending[id];
        if (sha256hex_(rec.salt + ':' + code) === rec.hash) { matchedId = id; return true; }
        return false;
      });
    }
    const dev = matchedId ? getDoc_('/devices/' + matchedId) : null;
    if (!matchedId || !dev || dev.deviceUid !== pending[matchedId].phoneUid) {
      state.failures++;
      let eventStatus = 'failed';
      if (state.failures >= 5) {
        state.lockouts++;
        const delay = Math.min(24 * 60 * 60 * 1000, 15 * 60 * 1000 * Math.pow(2, Math.min(6, state.lockouts - 1)));
        state.lockedUntil = now + delay; state.failures = 0;
        eventStatus = 'locked';
      }
      props.setProperty(key, JSON.stringify(state));
      recordPairEvent_(user.uid, '', 'PIN', eventStatus);
      throw new Error(generic);
    }
    grantPairAccess_(user, matchedId, dev, 'PIN', now);
    delete pending[matchedId]; safeRunOrThrow_('PIN pairing access was granted, but clearing the pending PIN record failed', function () { return savePairPending_(pending); });
    safeRunOrThrow_('PIN pairing access was granted, but resetting PIN lockout state failed', function () { return props.setProperty(key, JSON.stringify({ failures: 0, lockouts: 0, lockedUntil: 0 })); });
    recordPairEvent_(user.uid, matchedId, 'PIN', 'success');
    if (!user.allowed) {
      try { mail_(user, user.email, 'Shared phone access granted', 'You now have access to ' + (dev.name || 'Phone') + ' in Activity Tracker.'); } catch (e) { logRecoverableFailure_(e, 'pair_', 'send_optional_access_granted_email; pairing remains successful'); }
    }
    return { name: dev.name || 'Phone', model: dev.model || '', deviceId: matchedId, registeredOwner: user.allowed === true };
  } finally { lock.releaseLock(); }
}

/* ===================== remote commands ===================== */
function command_(user, p) {
  const deviceId = String(p.deviceId || ''), type = String(p.type || '');
  const dev = accessibleDevice_(user, deviceId);
  if (CMD_TYPES.indexOf(type) < 0) throw new Error('unknown command');
  if (isFrozen_(dev)) throw new Error('This phone is frozen' + (dev.frozenUntil ? ' until ' + new Date(dev.frozenUntil).toISOString() : '') + '. Resume it in the app.');
  const recent = query_('/devices/' + deviceId, 'commands', [['createdAt', 'GREATER_THAN', Date.now() - 60000]], null, null, RATE_PER_MIN + 1, true);
  if (recent.length >= RATE_PER_MIN) throw new Error('Rate limit: max ' + RATE_PER_MIN + ' commands per minute.');

  let params = (p.params && typeof p.params === 'object') ? p.params : {};
  if (type === 'open_app' && !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(String(params.package || ''))) throw new Error('bad package name');
  if (type === 'set_volume') {
    if (params.channel && ['media', 'ring', 'alarm', 'notification', 'call'].indexOf(String(params.channel)) < 0) throw new Error('bad volume channel');
    if (params.level !== undefined && (!Number.isInteger(Number(params.level)) || Number(params.level) < 0 || Number(params.level) > 100)) throw new Error('volume level must be 0–100');
    if (params.ringerMode && ['normal', 'vibrate', 'silent'].indexOf(String(params.ringerMode)) < 0) throw new Error('bad ringer mode');
    if (!params.channel && !params.ringerMode) throw new Error('missing volume target');
  }
  if (type === 'lost_mode') {
    if (typeof params.on !== 'boolean') throw new Error('lost mode requires on: true/false');
    params.message = String(params.message || '').slice(0, 240);
  }
  if (type === 'photos_list') {
    if (!/^[A-Za-z0-9_-]{16,48}$/.test(String(params.batchId || ''))) throw new Error('bad photo batch id');
    if (params.cursorTime !== undefined && (!Number.isSafeInteger(Number(params.cursorTime)) || Number(params.cursorTime) < 0)) throw new Error('bad photo cursor time');
    if (params.cursorId !== undefined && (!Number.isSafeInteger(Number(params.cursorId)) || Number(params.cursorId) < 0)) throw new Error('bad photo cursor id');
    params = { batchId: String(params.batchId), cursorTime: Number(params.cursorTime || 0), cursorId: Number(params.cursorId || 0) };
  }
  if (type === 'photos_full') {
    if (!/^[A-Za-z0-9_-]{16,48}$/.test(String(params.fullId || '')) || !/^\d{1,20}$/.test(String(params.assetId || ''))) throw new Error('bad full-photo reference');
    params = { fullId: String(params.fullId), assetId: String(params.assetId) };
  }

  const id = Utilities.getUuid().replace(/-/g, '').slice(0, 20), now = Date.now(), expiresAt = now + 10 * 60 * 1000;
  const command = {
    id: id, type: type, params: JSON.stringify(params), status: 'queued',
    createdAt: now, expiresAt: expiresAt, ackAt: 0, pushedAt: 0,
    receivedAt: 0, runningAt: 0, completedAt: 0,
    errorCode: '', errorMessage: '', result: '', requestedBy: user.email, by: user.email
  };
  updateDoc_('/devices/' + deviceId + '/commands/' + id, command);
  // Write the pushed stage BEFORE emitting FCM. The phone may execute immediately after
  // FCM delivery; writing 'pushed' afterward could otherwise overwrite its 'done' ack.
  updateDoc_('/devices/' + deviceId + '/commands/' + id, { status: 'pushed', pushedAt: Date.now() });
  const pushed = push_(dev, deviceId, {
    type: 'command', id: id, cmd: type, params: JSON.stringify(params),
    createdAt: String(now), expiresAt: String(expiresAt)
  }, 600);
  if (!pushed) {
    safeRunOrThrow_('command_: FCM did not accept the command, but recording its queued state failed', function () {
      return updateDoc_('/devices/' + deviceId + '/commands/' + id, { status: 'queued', pushedAt: 0, result: 'FCM unavailable; phone will pick this up on its next sync.' });
    });
  } else if (type === 'sync_now' && Number.isSafeInteger(Number(params.powerModeRev)) && Number(params.powerModeRev) > 0) {
    // Persist the FCM acceptance timestamp separately from saved/applied power policy revisions.
    // This marker is written by Apps Script after FCM accepts the wake; it is not proof of phone application.
    try { updateDoc_('/devices/' + deviceId, { powerModeDelivery: { rev: Number(params.powerModeRev), at: Date.now() } }); }
    catch (deliveryMarkerError) { logRecoverableFailure_(deliveryMarkerError, 'command_', 'record FCM acceptance time for power-mode revision; command remains pushed'); }
  }
  return { id: id, pushed: pushed, createdAt: now, expiresAt: expiresAt };
}

/** "The dashboard is open": wake the phone; LiveService reads the owner's selected Live interval (at most every 45 s per phone). */
function heartbeat_(user, p) {
  const deviceId = String(p.deviceId || ''), dev = accessibleDevice_(user, deviceId);
  if (isFrozen_(dev)) return { frozen: true, kicked: false };
  if (Date.now() - (dev.lastKick || 0) < 45000) return { frozen: false, kicked: false };
  const now = Date.now();
  const pushed = push_(dev, deviceId, { type: 'live_mode', ttl: '90' }, 60);
  if (pushed) safeRunOrThrow_('heartbeat_: live push was accepted, but recording the device wake timestamp failed', function () { return updateDoc_('/devices/' + deviceId, { lastKick: now, dashboardLiveUntil: now + 90000 }); });
  return { frozen: false, kicked: pushed };
}

/* ===================== owner-managed geofences / places ===================== */
function safeDocId_(s, maxLen) {
  const v = String(s || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen || 48);
  if (!v) throw new Error('A valid name is required.');
  return v;
}
function setGeofence_(user, p) {
  const id = String(p.deviceId || ''), dev = accessibleDevice_(user, id);
  const name = String(p.name || '').trim().slice(0, 60), key = safeDocId_(p.id || name, 48);
  const lat = Number(p.lat), lng = Number(p.lng), radius = Number(p.radius);
  if (!name || !isFinite(lat) || lat < -90 || lat > 90 || !isFinite(lng) || lng < -180 || lng > 180 || !isFinite(radius) || radius <= 0) throw new Error('Provide a name, valid coordinates, and a positive radius in metres.');
  updateDoc_('/devices/' + id + '/geofences/' + key, { name: name, lat: lat, lng: lng, radius: radius, enabled: p.enabled !== false, updatedAt: Date.now(), createdBy: user.email });
  return { id: key, name: name };
}
function deleteGeofence_(user, p) {
  const id = String(p.deviceId || ''), key = safeDocId_(p.id, 48);
  accessibleDevice_(user, id);
  fetchJson_(base_() + '/devices/' + id + '/geofences/' + key, { method: 'delete' });
  return { deleted: true };
}
function renamePlace_(user, p) {
  const id = String(p.deviceId || ''), placeId = safeDocId_(p.placeId, 64), label = String(p.label || '').trim().slice(0, 60);
  accessibleDevice_(user, id);
  if (!label) throw new Error('Place name cannot be empty.');
  updateDoc_('/devices/' + id + '/places/' + placeId, { label: label, renamedAt: Date.now() });
  return { placeId: placeId, label: label };
}

function revokeShare_(user, p) {
  if (user.allowed !== true) throw new Error('Only a registered owner can remove shared access.');
  const deviceId = String(p.deviceId || ''), sharedUid = String(p.uid || '');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sharedUid)) throw new Error('Invalid shared-user ID.');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const dev = accessibleDevice_(user, deviceId);
    const current = Array.isArray(dev.sharedUids) ? dev.sharedUids : [];
    const next = current.filter(uid => uid !== sharedUid);
    // Access revocation and the visible access-list row are changed in one Firestore commit.
    commit_([
      updateWrite_('/devices/' + deviceId, { sharedUids: next }),
      { delete: docName_('/devices/' + deviceId + '/shares/' + sharedUid) }
    ]);
    return { revoked: true, uid: sharedUid, remaining: next.length };
  } finally { lock.releaseLock(); }
}

/* ===================== short-lived coordinate-only sharing ===================== */
function shareSecret_() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('SHARE_HMAC_SECRET');
  if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid(); props.setProperty('SHARE_HMAC_SECRET', secret); }
  return secret;
}
function signShareNonce_(nonce) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(nonce, shareSecret_())).replace(/=+$/, '');
}
function createShare_(user, p) {
  const deviceId = String(p.deviceId || ''), dev = accessibleDevice_(user, deviceId);
  const hours = Number(p.hours);
  if ([1, 6, 24].indexOf(hours) < 0) throw new Error('Share duration must be 1, 6, or 24 hours.');
  const nonce = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  const expiresAt = Date.now() + hours * 3600000;
  const tokenId = sha256hex_(nonce);
  safeRunOrThrow_('createShare_: write the shareTokens record', function () { return updateDoc_('/shareTokens/' + tokenId, { deviceId: deviceId, expiresAt: expiresAt, revoked: false, createdAt: Date.now(), createdBy: user.uid }); });
  const shares = Array.isArray(dev.activeShares) ? dev.activeShares.slice() : [];
  shares.push({ tokenId: tokenId, createdAt: Date.now(), expiresAt: expiresAt, revoked: false });
  try { updateDoc_('/devices/' + deviceId, { activeShares: shares.slice(-20) }); }
  catch (err) { throw stepError_('createShare_: token record was created, but updating devices/' + deviceId + '.activeShares failed', err); }
  return { token: nonce + '.' + signShareNonce_(nonce), tokenId: tokenId, expiresAt: expiresAt, deviceName: dev.name || 'Phone' };
}
function revokeLocationShare_(user, p) {
  const deviceId = String(p.deviceId || ''), tokenId = String(p.tokenId || '');
  const dev = accessibleDevice_(user, deviceId);
  if (!/^[a-f0-9]{64}$/.test(tokenId)) throw new Error('Invalid share token reference.');
  const row = getDoc_('/shareTokens/' + tokenId);
  if (!row || row.deviceId !== deviceId) throw new Error('Share link not found.');
  safeRunOrThrow_('revokeLocationShare_: revoke the shareTokens record', function () { return updateDoc_('/shareTokens/' + tokenId, { revoked: true, revokedAt: Date.now() }); });
  try { updateDoc_('/devices/' + deviceId, { activeShares: (dev.activeShares || []).map(x => x.tokenId === tokenId ? Object.assign({}, x, { revoked: true, revokedAt: Date.now() }) : x) }); }
  catch (err) { throw stepError_('revokeLocationShare_: token was revoked, but updating devices/' + deviceId + '.activeShares failed', err); }
  return { revoked: true };
}
function shareLocation_(p) {
  const parts = String(p.shareToken || '').split('.');
  if (parts.length !== 2 || !/^[a-f0-9]{40,64}$/.test(parts[0]) || signShareNonce_(parts[0]) !== parts[1]) throw new Error('Invalid share link.');
  const tokenId = sha256hex_(parts[0]), row = getDoc_('/shareTokens/' + tokenId);
  if (!row || row.revoked === true || Number(row.expiresAt || 0) <= Date.now()) throw new Error('This share link has expired or was revoked.');
  const dev = getDoc_('/devices/' + row.deviceId), pos = dev && dev.lastKnownLocation;
  if (!pos || !isFinite(Number(pos.lat)) || !isFinite(Number(pos.lng))) throw new Error('No location has been reported yet.');
  // Return only the permitted position fields; never return device name, owner, battery, or activity details.
  return { ok: true, lat: Number(pos.lat), lng: Number(pos.lng), timestamp: Number(pos.ts || 0), expiresAt: Number(row.expiresAt) };
}

/* ===================== narrow phone-originated immediate alerts ===================== */
function verifyFirebaseUid_(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100) return null;
  const r = safeRunOrThrow_('Verify phone Firebase UID with Identity Toolkit', function () { return UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(cfg_().apiKey),
    { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: idToken }) }); });
  if (r.getResponseCode() !== 200) return null;
  const j = JSON.parse(r.getContentText());
  return j.users && j.users.length ? j.users[0].localId : null;
}
function phoneAlert_(p) {
  const uid = verifyFirebaseUid_(p.idToken), deviceId = String(p.deviceId || ''), type = String(p.type || '');
  if (!uid || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) throw new Error('unauthorized phone');
  const allowed = ['low_battery', 'lost_battery_15', 'lost_battery_5', 'lost_battery_2', 'geofence_enter', 'geofence_leave', 'left_behind', 'sim_change', 'airplane_mode'];
  if (allowed.indexOf(type) < 0) throw new Error('unsupported alert type');
  const dev = getDoc_('/devices/' + deviceId);
  if (!dev || dev.deviceUid !== uid) throw new Error('phone is not registered');
  if (notificationsMuted_(dev)) return { ok: true, muted: true };   // master Notifications switch is OFF on the phone
  const now = Date.now(), state = Object.assign({}, dev.phoneAlertAt || {});
  if (state[type] && now - Number(state[type]) < 30000) return { ok: true, duplicate: true };
  const message = String(p.message || type).slice(0, 500), recipients = alertRecipientsForDevice_(dev);
  const battery = p.batteryPct === undefined ? '' : '\nBattery: ' + Number(p.batteryPct) + '%';
  const coord = isFinite(Number(p.lat)) && isFinite(Number(p.lng)) ? '\nCoordinates: ' + Number(p.lat) + ', ' + Number(p.lng) : '';
  // The fleet has no single ownerUid. Send to opted-in registered owners (BCC), falling back
  // to the legacy owner only when no registered owner profile exists yet.
  const emailSent = recipients.length ? sendAlertEmail_(recipients, 'Phone Activity: ' + (dev.name || 'Phone') + ' — ' + type.replace(/_/g, ' '), message + battery + coord) : false;
  state[type] = now;
  safeRunOrThrow_('phoneAlert_: update device alert de-duplication timestamp', function () { return updateDoc_('/devices/' + deviceId, { phoneAlertAt: state, lastPhoneAlertAt: now }); });
  safeRunOrThrow_('phoneAlert_: de-duplication timestamp was written, but writing the phone_alerts history record failed', function () { return updateDoc_('/devices/' + deviceId + '/phone_alerts/' + now, { type: type, message: message, timestamp: now, batteryPct: p.batteryPct === undefined ? null : Number(p.batteryPct), lat: p.lat === undefined ? null : Number(p.lat), lng: p.lng === undefined ? null : Number(p.lng) }); });
  if (type === 'low_battery') safeRunOrThrow_('phoneAlert_: alert timestamp and history were written, but updating low-battery alert state failed', function () { return updateDoc_('/devices/' + deviceId, { alertState: Object.assign({}, dev.alertState || {}, { low: true }) }); });
  return { ok: true, emailed: emailSent };
}


/** Compare old Watchlist keys (identity only) and new package-prefixed keys consistently. */
function watchConversationIdentity_(packageName, conversationKey) {
  const pkg = String(packageName || '').trim().toLowerCase();
  let key = String(conversationKey || '').trim();
  const prefix = pkg + '|';
  if (key.toLowerCase().indexOf(prefix) === 0) key = key.slice(prefix.length);
  return key.trim().toLowerCase().replace(/\s+/g, ' ');
}

function watchAlert_(p) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Watch-alert delivery is busy; phone will retry on its next sync.');
  try {
    const uid = verifyFirebaseUid_(p.idToken), deviceId = String(p.deviceId || ''), ruleId = String(p.ruleId || '');
    if (!uid || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId) || !/^[A-Za-z0-9_-]{8,64}$/.test(ruleId)) throw new Error('unauthorized phone or rule');
    const dev = getDoc_('/devices/' + deviceId);
    if (!dev || dev.deviceUid !== uid) throw new Error('phone is not registered');
    const rule = getDoc_('/devices/' + deviceId + '/watchRules/' + ruleId);
    if (!rule || rule.muted === true || rule.emailEnabled !== true) return { ok: true, skipped: 'rule_email_disabled' };
    if (String(rule.packageName || '') !== String(p.packageName || '') ||
        !(rule.allApp === true || (watchConversationIdentity_(rule.packageName, rule.conversationKey) !== '' &&
          watchConversationIdentity_(rule.packageName, rule.conversationKey) === watchConversationIdentity_(p.packageName, p.conversationKey)))) {
      return { ok: true, skipped: 'rule_mismatch' };
    }
    const recipients = alertRecipientsForDevice_(dev);
    if (!recipients.length) return { ok: true, skipped: 'owner_email_disabled_or_missing' };

    const now = Date.now(), cache = CacheService.getScriptCache(), props = PropertiesService.getScriptProperties();
    const notificationKey = String(p.notificationKey || p.notificationId || p.qid || (p.packageName + '|' + p.conversationKey + '|' + Math.floor(now / 10000))).slice(0, 240);
    const seenKey = 'watch_seen_' + sha256hex_(deviceId + '|' + ruleId + '|' + notificationKey);
    if (cache.get(seenKey)) return { ok: true, duplicate: true };

    const day = Utilities.formatDate(new Date(now), 'UTC', 'yyyyMMdd');
    const dailyKey = 'watch_daily_' + sha256hex_(deviceId);
    const dailyState = watchDailyState_(props, dailyKey, day);
    const sent = dailyState.count;
    if (sent >= 30) return { ok: true, skipped: 'daily_rate_limit' };

    const app = String(p.appLabel || p.packageName || 'App').slice(0, 100);
    const conversation = String(p.displayName || 'Conversation').slice(0, 120);
    const snippet = rule.includeText === true ? String(p.snippet || '').slice(0, 160) : '';
    const event = { app: app, conversation: conversation, sender: String(p.sender || '').slice(0, 120), snippet: snippet, at: now };
    const rateKey = 'watch_last_sent_' + sha256hex_(deviceId + '|' + ruleId);
    const digestKey = 'watch_digest_' + sha256hex_(deviceId + '|' + ruleId);
    const lastSent = Number(props.getProperty(rateKey) || 0);
    const pendingRaw = props.getProperty(digestKey);

    // One immediate e-mail is allowed per rule per 120 seconds. Further notification
    // activity is batched into a bounded digest; no notification body is retained unless
    // the rule's explicit Include preview switch is enabled.
    if ((lastSent && now - lastSent < 120000) || pendingRaw) {
      let digest = [];
      try { digest = pendingRaw ? JSON.parse(pendingRaw) : []; } catch (e) { digest = []; }
      if (!Array.isArray(digest)) digest = [];
      if (digest.length < 10) digest.push(event);
      props.setProperty(digestKey.replace('watch_digest_', 'watch_digest_meta_'), JSON.stringify({ deviceId: deviceId, ruleId: ruleId }));
      props.setProperty(digestKey, JSON.stringify(digest));
      cache.put(seenKey, '1', 21600);
      return { ok: true, queuedDigest: true, rateLimitSeconds: 120 };
    }

    const body = watchAlertBody_(dev, [event], false);
    // Claim the event before the external e-mail call. If the HTTP response is lost after
    // Gmail accepts it, a phone retry cannot create a duplicate message.
    cache.put(seenKey, 'sending', 21600);
    const emailed = sendAlertEmail_(recipients, 'Watchlist alert: ' + app + ' — ' + conversation, body);
    if (!emailed) {
      cache.remove(seenKey);
      throw new Error('Watch-alert e-mail delivery failed; phone will retry this notification.');
    }
    props.setProperty(rateKey, String(now));
    props.setProperty(dailyKey, JSON.stringify({ day: day, count: sent + 1 }));
    cache.put(seenKey, 'sent', 21600);
    return { ok: true, emailed: true, rateLimitSeconds: 120 };
  } finally { lock.releaseLock(); }
}

function watchDailyState_(props, key, day) {
  try {
    const value = JSON.parse(props.getProperty(key) || '{}');
    return value && value.day === day ? { day: day, count: Math.max(0, Number(value.count) || 0) } : { day: day, count: 0 };
  } catch (e) {
    // Upgrade a legacy numeric counter without carrying yesterday's value into today.
    return { day: day, count: 0 };
  }
}

function watchAlertBody_(dev, events, digest) {
  const phone = String(dev && dev.name || 'Phone').slice(0, 80);
  const lines = ['Watched conversation notification activity.', 'Phone: ' + phone];
  (events || []).slice(0, 20).forEach((e, i) => {
    lines.push((digest ? '\n' + (i + 1) + '. ' : '') + 'App: ' + String(e.app || 'App').slice(0, 100));
    lines.push('Conversation: ' + String(e.conversation || 'Conversation').slice(0, 120));
    if (e.sender) lines.push('Sender: ' + String(e.sender).slice(0, 120));
    if (e.snippet) lines.push('Notification preview: ' + String(e.snippet).slice(0, 160));
    lines.push('Time: ' + new Date(Number(e.at) || Date.now()).toISOString());
  });
  if (digest) lines.push('\nFurther matching activity was grouped into this digest.');
  return lines.join('\n');
}

/** Run once from Apps Script to authorize and install the one-minute watch digest trigger. */
function setupWatchDigestTrigger_() {
  const triggers = ScriptApp.getProjectTriggers();
  if (!triggers.some(t => t.getHandlerFunction() === 'flushWatchDigests_')) {
    ScriptApp.newTrigger('flushWatchDigests_').timeBased().everyMinutes(1).create();
  }
  return { ok: true, installed: true };
}

/** Delivers bounded digests, re-checking the rule and the global owner e-mail switch at send time. */
function flushWatchDigests_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, skipped: 'busy' };
  let sentCount = 0;
  try {
    const props = PropertiesService.getScriptProperties(), all = props.getProperties(), now = Date.now();
    Object.keys(all).filter(k => k.indexOf('watch_digest_') === 0 && k.indexOf('watch_digest_meta_') !== 0).forEach(digestKey => {
      try {
      let events;
      try { events = JSON.parse(all[digestKey] || '[]'); } catch (e) { events = []; }
      if (!Array.isArray(events) || !events.length) { props.deleteProperty(digestKey); return; }
      // Digest key is a one-way hash; recover its device/rule routing from the persisted
      // envelope written by watchAlert_ in the digest metadata below when available.
      const metaKey = digestKey.replace('watch_digest_', 'watch_digest_meta_');
      let meta;
      try { meta = JSON.parse(props.getProperty(metaKey) || '{}'); } catch (e) { meta = {}; }
      if (!meta.deviceId || !meta.ruleId) return;
      const dev = getDoc_('/devices/' + meta.deviceId);
      const rule = getDoc_('/devices/' + meta.deviceId + '/watchRules/' + meta.ruleId);
      if (!dev || !rule || rule.muted === true || rule.emailEnabled !== true) {
        props.deleteProperty(digestKey); props.deleteProperty(metaKey); return;
      }
      if (rule.includeText !== true) events = events.map(e => Object.assign({}, e, { snippet: '' }));
      const recipients = alertRecipientsForDevice_(dev);
      if (!recipients.length) { props.deleteProperty(digestKey); props.deleteProperty(metaKey); return; }
      const day = Utilities.formatDate(new Date(now), 'UTC', 'yyyyMMdd');
      const dailyKey = 'watch_daily_' + sha256hex_(meta.deviceId);
      const dailyState = watchDailyState_(props, dailyKey, day);
      const dailySent = dailyState.count;
      if (dailySent >= 30) { props.deleteProperty(digestKey); props.deleteProperty(metaKey); return; }
      const rateKey = 'watch_last_sent_' + sha256hex_(meta.deviceId + '|' + meta.ruleId);
      const lastSent = Number(props.getProperty(rateKey) || 0);
      if (lastSent && now - lastSent < 120000) return;
      const first = events[0] || {};
      const subject = 'Watchlist digest: ' + String(first.app || 'App') + ' — ' + String(first.conversation || 'Conversation');
      if (sendAlertEmail_(recipients, subject, watchAlertBody_(dev, events, true))) {
        props.setProperty(rateKey, String(now));
        props.setProperty(dailyKey, JSON.stringify({ day: day, count: dailySent + 1 }));
        props.deleteProperty(digestKey); props.deleteProperty(metaKey);
        sentCount++;
      }
      } catch (e) { Logger.log('flushWatchDigests_ failed for digest ' + digestKey + ': ' + String(e && e.stack || e)); }
    });
    return { ok: true, sent: sentCount };
  } finally { lock.releaseLock(); }
}

/* ===================== schema migration on sign-in ===================== */
function migrateDevice_(deviceId, dev) {
  let v = Number(dev.schemaVersion) || 0;
  if (v > SCHEMA_VERSION) return v;                        // phone is newer than this script: leave it alone
  while (v < SCHEMA_VERSION) {
    v++;
    if (MIGRATIONS[v]) MIGRATIONS[v](deviceId, dev);
    updateDoc_('/devices/' + deviceId, { schemaVersion: v, migratedAt: Date.now() });
  }
  return v;
}
function bootstrap_(user) {
  updateDoc_('/meta/schema', { version: SCHEMA_VERSION, updatedAt: Date.now() });
  const isRegisteredOwner = user.allowed === true;
  const ownerDoc = isRegisteredOwner ? (getDoc_('/users/' + user.uid) || {}) : {};
  const ownerTimeZone = validTimeZone_(ownerDoc.timeZone || Session.getScriptTimeZone());
  let devs = [];
  if (isRegisteredOwner) {
    const ownerUpdate = { email: user.email, ownerAllowed: true, schemaVersion: SCHEMA_VERSION, timeZone: ownerTimeZone, updatedAt: Date.now() };
    updateDoc_('/users/' + user.uid, ownerUpdate);
    // A registered owner has fleet-wide visibility; migrate every device, not only legacy ownerUid matches.
    devs = query_('', 'devices', []);
    devs.forEach(d => {
      const deviceId = d._name.split('/').pop();
      migrateDevice_(deviceId, d);
      const cadence = collectionCadenceDefaults_(d);
      if (d.collectionLiveSeconds !== cadence.collectionLiveSeconds ||
          d.collectionIdleMinutes !== cadence.collectionIdleMinutes ||
          d.collectionFrequencyMinutes !== cadence.collectionFrequencyMinutes) {
        updateDoc_('/devices/' + deviceId, cadence);
      }
      if (d.collectionTimeZone !== ownerTimeZone) updateDoc_('/devices/' + deviceId, { collectionTimeZone: ownerTimeZone });
    });
  }
  return { schemaVersion: SCHEMA_VERSION, devices: devs.length, scriptTimeZone: Session.getScriptTimeZone(),
    ownerTimeZone: ownerTimeZone, registeredOwner: isRegisteredOwner, ownerAllowed: isRegisteredOwner,
    maxSharedUsers: MAX_SHARED_USERS };
}

/* ===================== e-mail (sent from the Gmail account that owns this script) ===================== */
function alertAddress_(uid, fallback) {
  if (!uid) return fallback || null;
  const u = getDoc_('/users/' + uid);
  if (u && u.alertsEnabled === false) return null;
  return (u && u.alertEmail) || (u && u.email) || fallback || null;
}
/** True when the phone's master Notifications switch is OFF. A missing field means ON (older phones). */
function notificationsMuted_(dev) { return !!dev && dev.notificationsEnabled === false; }
function alertRecipientsForDevice_(dev, ownerRows) {
  const owners = Array.isArray(ownerRows) ? ownerRows : query_('', 'users', [['ownerAllowed', 'EQUAL', true]], null, null, 500);
  if (owners.length) {
    const addresses = owners.map(u => alertAddress_(u._name.split('/').pop(), null)).filter(Boolean);
    return Array.from(new Set(addresses.map(x => String(x).trim()).filter(Boolean)));
  }
  const legacy = alertAddress_(dev && dev.ownerUid, null);
  return legacy ? [legacy] : [];
}
function sendAlertEmail_(recipients, subject, body) {
  const unique = Array.from(new Set((recipients || []).map(x => String(x || '').trim()).filter(Boolean)));
  if (!unique.length) return false;
  const options = { to: unique[0], subject: subject, body: body };
  if (unique.length > 1) options.bcc = unique.slice(1).join(',');
  return sendEmailSafe_('Send alert email', options);
}
function mail_(user, to, subject, body) {
  const addr = alertAddress_(user.uid, to);
  if (addr) return sendEmailSafe_('Send ' + subject + ' email', addr, 'Phone Activity: ' + subject, body);
  return false;
}
function testAlert_(user) {
  const addr = alertAddress_(user.uid, user.email);
  if (!addr) throw new Error('Alerts are switched off or no address is set.');
  const sent = sendEmailSafe_('Send test alert email', addr, 'Phone Activity: test alert', 'Alerts are working.');
  return sent ? { to: addr } : { to: addr, sent: false }; 
}

/* ===================== scheduled jobs (created by setup()) ===================== */
/** Hourly: battery/device averages from raw samples (last 3 hours, safe to repeat). */
function rollupHourlyImpl_() {
  const H = 3600000, nowH = Math.floor(Date.now() / H) * H, from = nowH - 3 * H;
  forEachItemSafe_(query_('', 'devices', []), 'rollupHourlyImpl_', function (d) { return 'device_hash=' + sha256hex_(String(d._name || '')).slice(0, 10); }, function (d) {
    if (!d.lastSeen || d.lastSeen < from) return;          // nothing new: skip (saves reads)
    const id = d._name.split('/').pop();
    const rows = query_('/devices/' + id, 'samples', [['timestamp', 'GREATER_THAN_OR_EQUAL', from]], 'timestamp', 'ASCENDING', 3000);
    const b = {};
    rows.forEach(r => { const h = Math.floor(r.timestamp / H) * H; (b[h] = b[h] || []).push(r); });
    const writes = Object.keys(b).map(h => {
      const rs = b[h], last = rs[rs.length - 1], avg = k => rs.reduce((t, r) => t + (Number(r[k]) || 0), 0) / rs.length;
      const batt = rs.map(r => Number(r.batteryPct) || 0);
      const doc = { timestamp: Number(h), date: last.date, n: rs.length, batteryPct: Math.round(avg('batteryPct')), batteryMin: Math.min.apply(null, batt),
        batteryMax: Math.max.apply(null, batt), charging: last.charging, currentMa: Math.round(avg('currentMa')), tempC: Math.round(avg('tempC') * 10) / 10,
        freeStorageMB: last.freeStorageMB, totalStorageMB: last.totalStorageMB, network: last.network };
      const f = {}; Object.keys(doc).forEach(k => { f[k] = toFs_(doc[k]); });
      return { update: { name: docName_('/devices/' + id + '/rollup_hour/' + h), fields: f } };
    });
    if (writes.length) commit_(writes);
  });
}

function rollupHourly() { return runGuardedJob_('rollupHourly', function () { return rollupHourlyImpl_(); }); }


/** Every 15 min: low-battery and "phone silent" e-mails (one mail per event, re-armed when it clears). */
function checkAlertsImpl_() {
  const ownerRows = query_('', 'users', [['ownerAllowed', 'EQUAL', true]], null, null, 500);
  forEachItemSafe_(query_('', 'devices', []), 'checkAlertsImpl_', function (d) { return 'device_hash=' + sha256hex_(String(d._name || '')).slice(0, 10); }, function (d) {
    if (notificationsMuted_(d)) return;   // master Notifications switch is OFF on this phone
    const id = d._name.split('/').pop();
    const a = Object.assign({ lowBattery: 15, offlineMin: 120, leftBehindMinutes: 120 }, d.alerts || {}), st = Object.assign({}, d.alertState || {}), next = Object.assign({}, st);
    const recipients = alertRecipientsForDevice_(d, ownerRows);
    if (!recipients.length) return;
    const name = d.name || 'Phone', last = d.last || {}, mails = [];
    if (a.lowBattery > 0 && last.timestamp) {
      if (!last.charging && last.batteryPct <= a.lowBattery && !st.low) { mails.push([name + ': battery low (' + last.batteryPct + '%)', name + ' is at ' + last.batteryPct + '% and not charging.']); next.low = true; }
      if ((last.charging || last.batteryPct > a.lowBattery + 5) && st.low) next.low = false;
    }
    const frozen = d.state === 'frozen' && (!d.frozenUntil || d.frozenUntil > Date.now());
    const silent = (Date.now() - (d.lastSeen || 0)) / 60000;
    if (a.offlineMin > 0 && d.lastSeen && !frozen) {
      if (silent > a.offlineMin && !st.offline) { mails.push([name + ': no data for ' + Math.round(silent) + ' min', name + ' has not reported since ' + new Date(d.lastSeen).toISOString() + '. It may be off, offline, or the phone\'s battery saver stopped the app.']); next.offline = true; }
      if (silent <= a.offlineMin && st.offline) next.offline = false;
    }
    mails.forEach(m => { try { sendAlertEmail_(recipients, 'Phone Activity: ' + m[0], m[1]); } catch (e) { logRecoverableFailure_(e, 'checkAlertsImpl_', 'send_alert_email'); } });
    if (JSON.stringify(next) !== JSON.stringify(st)) updateDoc_('/devices/' + id, { alertState: next });
  });
  try { checkUsageLimits_(); } catch (err) { logRecoverableFailure_(err, 'checkAlertsImpl_', 'evaluate_usage_limits'); }
}

function checkAlerts() { return runGuardedJob_('checkAlerts', function () { return checkAlertsImpl_(); }); }


/**
 * Evaluate usage limits from daily rollups. This deliberately exits before reading rollups if either master
 * alert e-mailing or the Usage limits switch is OFF. The script property is a per-rule de-duplication ledger.
 */
function checkUsageLimitsImpl_() {
  const users = query_('', 'users', [['ownerAllowed', 'EQUAL', true]], null, null, 500);
  const props = PropertiesService.getScriptProperties();
  let quota = mailQuota_('checkUsageLimits scheduled email run'), sentThisRun = 0;
  forEachItemSafe_(users, 'checkUsageLimitsImpl_', function (u) { return 'owner_uid_hash=' + sha256hex_(String(u._name || '')).slice(0, 10); }, function (u) {
    if (u.alertsEnabled === false || u.usageLimitsEnabled !== true || quota < 1 || sentThisRun >= 80) return;
    const to = alertAddress_(u._name.split('/').pop(), null);
    if (!to) return;
    const uid = u._name.split('/').pop();
    const tz = validTimeZone_(u.timeZone);
    const day = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
    const rules = Array.isArray(u.usageLimitRules) ? u.usageLimitRules.slice(0, 30) : [];
    const appRuleCount = rules.filter(function (r) { return r && r.type === 'app'; }).length;
    if (appRuleCount > 20) { Logger.log('Skipped owner ' + uid + ': more than 20 app usage rules.'); return; }
    const devices = {};
    forEachItemSafe_(rules, 'checkUsageLimitsImpl_', function (rule) { return 'rule_id_hash=' + sha256hex_(String(rule && rule.id || 'unknown')).slice(0, 10); }, function (rule) {
      if (!rule || rule.enabled !== true || !['screenTime', 'app'].includes(String(rule.type))) return;
      if (rule.type === 'app' && (!rule.appPackage || String(rule.appPackage).length > 200)) return;
      const deviceId = String(rule.deviceId || '');
      const limit = Number(rule.limitMinutes);
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId) || !isFinite(limit) || limit < 10 || limit > 1440) return;
      const ruleId = String(rule.id || '');
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(ruleId)) return;
      const propKey = 'USAGE_LIMIT_SENT_' + sha256hex_(uid + ':' + ruleId).slice(0, 40);
      if (props.getProperty(propKey) === day) return;
      const dev = getDoc_('/devices/' + deviceId);
      if (!dev) return; // Registered owners may apply usage rules to any device in their fleet.
      if (notificationsMuted_(dev)) return; // master Notifications switch is OFF on that phone
      if (!devices[deviceId]) {
        const screens = query_('/devices/' + deviceId, 'screen', [['date', 'EQUAL', day]], null, null, 5);
        const usage = query_('/devices/' + deviceId, 'usage', [['date', 'EQUAL', day]], null, null, 500);
        devices[deviceId] = {
          name: dev.name || 'Phone',
          screenMinutes: screens.reduce(function (t, row) { return t + (Number(row.screenSec) || 0) / 60; }, 0),
          appMinutes: usage.reduce(function (m, row) { const k = String(row.package || ''); m[k] = (m[k] || 0) + (Number(row.usageSec) || 0) / 60; return m; }, {})
        };
      }
      const current = rule.type === 'screenTime' ? devices[deviceId].screenMinutes : (devices[deviceId].appMinutes[String(rule.appPackage || '')] || 0);
      if (current + 0.001 < limit) return;
      if (quota < 1 || sentThisRun >= 80) return;
      const label = rule.type === 'screenTime' ? 'Daily screen time' : String(rule.appName || rule.appPackage || 'App usage');
      const subject = 'Usage limit reached: ' + devices[deviceId].name + ' — ' + label;
      const body = 'Your usage limit was reached.\n\nPhone: ' + devices[deviceId].name + '\nRule: ' + label + '\nLimit: ' + limit + ' minutes\nToday: ' + Math.round(current) + ' minutes\nDate: ' + day + '\n\nYou can change this in Dashboard → Settings → Usage limits.';
      try {
        const emailSent = sendEmailSafe_('Send usage-limit email', to, 'Phone Activity: ' + subject, body);
        if (!emailSent) return;
        props.setProperty(propKey, day); quota--; sentThisRun++;
        Logger.log('Usage-limit email sent for rule ' + ruleId + ' on device ' + deviceId + '.');
      } catch (err) { logRecoverableFailure_(err, 'checkUsageLimitsImpl_', 'send_usage_limit_email; rule=' + String(ruleId || '').slice(0, 80)); }
    });
  });
}

function checkUsageLimits_() { return runGuardedJob_('checkUsageLimits_', function () { return checkUsageLimitsImpl_(); }); }


function testUsageLimitEmail_(user) {
  const owner = getDoc_('/users/' + user.uid) || {};
  const registeredOwner = user.allowed === true || owner.ownerAllowed === true;
  if (registeredOwner && owner.alertsEnabled === false) throw new Error('The master Send alert e-mails switch is off.');
  if (registeredOwner && owner.usageLimitsEnabled !== true) throw new Error('Turn on Usage limits before sending its test email.');
  // Shared accounts may request a delivery test too, but do not own account-wide limit rules.
  const to = registeredOwner ? alertAddress_(user.uid, null) : String(user.email || '');
  if (!to) throw new Error('No alert e-mail address is configured.');
  if (mailQuota_('testUsageLimitEmail') < 1) throw new Error('Daily e-mail quota is exhausted.');
  const sent = sendEmailSafe_('Send usage-limit test email', to, 'Phone Activity: usage-limit test', 'Usage-limit test e-mail. No usage data was evaluated.');
  return sent ? { to: to } : { to: to, sent: false }; 
}

function validTimeZone_(tz) {
  const candidate = String(tz || Session.getScriptTimeZone());
  try { Utilities.formatDate(new Date(), candidate, 'yyyy-MM-dd'); return candidate; }
  catch (e) { logRecoverableFailure_(e, 'tz_', 'read_user_timezone; use script timezone'); return Session.getScriptTimeZone(); }
}
function dateShift_(day, delta) {
  const p = String(day).split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + delta));
  return d.toISOString().slice(0, 10);
}
function mondayOf_(day) {
  const p = String(day).split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  return dateShift_(day, -((d.getUTCDay() + 6) % 7));
}
function pctChangeText_(now, before) {
  if (!(before > 0)) return 'no previous-week baseline';
  const pct = ((now - before) / before) * 100;
  return (pct >= 0 ? '+' : '') + pct.toFixed(1) + '% vs previous week';
}
function buildWeeklySummary_(user, testOnly) {
  const owner = getDoc_('/users/' + user.uid) || {};
  const registeredOwner = user.allowed === true || owner.ownerAllowed === true;
  if (registeredOwner && owner.alertsEnabled === false) throw new Error('The master Send alert e-mails switch is off.');
  if (registeredOwner && owner.weeklySummaryEnabled !== true) throw new Error('Turn on Weekly summary before sending a test summary.');
  if (!registeredOwner && !testOnly) throw new Error('Scheduled weekly summaries are configured by registered owners.');
  // Shared users may request an on-demand summary of their shared device, but cannot configure scheduling.
  const to = registeredOwner ? alertAddress_(user.uid, null) : String(user.email || '');
  if (!to) throw new Error('No alert e-mail address is configured.');
  const tz = validTimeZone_(owner.timeZone), todayLocal = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  // Report the previous seven completed local days and compare them with the seven days before that.
  const thisEnd = dateShift_(todayLocal, -1), thisStart = dateShift_(todayLocal, -7);
  const prevEnd = dateShift_(thisStart, -1), prevStart = dateShift_(thisStart, -7);
  const weekKey = mondayOf_(todayLocal);
  const devs = owner.ownerAllowed === true
    ? query_('', 'devices', [], null, null, 500)
    : query_('', 'devices', [['sharedUids', 'ARRAY_CONTAINS', user.uid]], null, null, 100);
  const sections = [];
  forEachItemSafe_(devs, 'buildWeeklySummary_', function (dev) { return 'device_hash=' + sha256hex_(String(dev._name || '')).slice(0, 10); }, function (dev) {
    const id = dev._name.split('/').pop(), base = '/devices/' + id;
    const screen = query_(base, 'screen', [['date', 'GREATER_THAN_OR_EQUAL', prevStart]], null, null, 100);
    const usage = query_(base, 'usage', [['date', 'GREATER_THAN_OR_EQUAL', prevStart]], null, null, 1000);
    const hourly = query_(base, 'usage_hourly', [['date', 'GREATER_THAN_OR_EQUAL', thisStart]], null, null, 1000);
    const activity = query_(base, 'activity_daily', [['date', 'GREATER_THAN_OR_EQUAL', thisStart]], null, null, 20);
    const places = query_(base, 'places', [], null, null, 100);
    const curScreen = screen.filter(x => x.date >= thisStart && x.date <= thisEnd);
    const oldScreen = screen.filter(x => x.date >= prevStart && x.date <= prevEnd);
    const totals = rows => ({ seconds: rows.reduce((t, x) => t + (Number(x.screenSec) || 0), 0), unlocks: rows.reduce((t, x) => t + (Number(x.unlocks) || 0), 0) });
    const cur = totals(curScreen), old = totals(oldScreen);
    const appTotals = {};
    usage.filter(x => x.date >= thisStart && x.date <= thisEnd).forEach(x => { const k = String(x.appName || x.package || 'App'); appTotals[k] = (appTotals[k] || 0) + (Number(x.usageSec) || 0); });
    const topApps = Object.keys(appTotals).sort((a, b) => appTotals[b] - appTotals[a]).slice(0, 5);
    const byHour = {};
    hourly.filter(x => x.date >= thisStart && x.date <= thisEnd).forEach(x => { const h = Number(x.hour); if (h >= 0 && h <= 23) byHour[h] = (byHour[h] || 0) + (Number(x.usageSec) || 0); });
    const topHours = Object.keys(byHour).sort((a, b) => byHour[b] - byHour[a]).slice(0, 3).map(h => String(h).padStart(2, '0') + ':00 (' + Math.round(byHour[h] / 60) + ' min)');
    const currentActivity = activity.filter(x => x.date >= thisStart && x.date <= thisEnd);
    const steps = currentActivity.reduce((t, x) => t + (Number(x.steps) || 0), 0);
    const distance = currentActivity.reduce((t, x) => t + (Number(x.distanceMeters) || 0), 0);
    const placeText = places.map(x => String(x.label || 'Unnamed place') + ' — ' + Math.round(Number(x.totalMinutes) || 0) + ' min dwell').slice(0, 30);
    const name = dev.name || 'Phone';
    sections.push('PHONE: ' + name + '\n' +
      'Screen time: ' + Math.round(cur.seconds / 60) + ' min total; ' + Math.round(cur.seconds / 60 / 7) + ' min/day average (' + pctChangeText_(cur.seconds, old.seconds) + ').\n' +
      'Unlocks: ' + cur.unlocks + ' total; ' + (cur.unlocks / 7).toFixed(1) + '/day average (' + pctChangeText_(cur.unlocks, old.unlocks) + ').\n' +
      'Top apps: ' + (topApps.length ? topApps.map(k => k + ' — ' + Math.round(appTotals[k] / 60) + ' min').join('; ') : 'no app usage data') + '\n' +
      'Most-used hours: ' + (topHours.join('; ') || 'no hourly data') + '\n' +
      'Steps: ' + (currentActivity.length ? steps.toLocaleString() : 'not available') + '; distance: ' + (currentActivity.length ? (distance / 1000).toFixed(2) + ' km' : 'not available') + '\n' +
      'Places: ' + (placeText.join('; ') || 'no places recorded'));
  });
  const subject = 'Weekly phone activity summary';
  const footer = registeredOwner
    ? 'You can turn this off in Dashboard → Settings → Weekly summary'
    : 'This is an on-demand summary of devices currently shared with this Google account.';
  const body = 'Your weekly phone activity summary (' + thisStart + ' to ' + thisEnd + ', ' + tz + ').\n\n' +
    (sections.join('\n\n------------------------------\n\n') || 'No shared phones were found.') +
    '\n\n' + footer;
  return { to: to, subject: subject, body: body, weekKey: weekKey };
}
function testWeeklySummary_(user) {
  const q = buildWeeklySummary_(user, true);
  if (mailQuota_('testWeeklySummary') < 1) throw new Error('Daily e-mail quota is exhausted.');
  const sent = sendEmailSafe_('Send weekly-summary test email', q.to, 'Phone Activity: test weekly summary', q.body);
  return sent ? { to: q.to } : { to: q.to, sent: false }; 
}
/** Hourly trigger: send at the owner's selected local weekday/hour, once per week. */
function sendWeeklySummariesImpl_() {
  const users = query_('', 'users', [['ownerAllowed', 'EQUAL', true]], null, null, 500);
  let quota = mailQuota_('sendWeeklySummaries scheduled run'), sent = 0;
  users.forEach(function (u) {
    if (u.alertsEnabled === false || u.weeklySummaryEnabled !== true || quota < 1 || sent >= 80) return;
    const uid = u._name.split('/').pop(), tz = validTimeZone_(u.timeZone);
    const now = new Date(), weekday = Number(Utilities.formatDate(now, tz, 'u')) % 7, hour = Number(Utilities.formatDate(now, tz, 'H'));
    if (weekday !== Number(u.weeklySummaryDay === undefined ? 1 : u.weeklySummaryDay) || hour !== Number(u.weeklySummaryHour === undefined ? 9 : u.weeklySummaryHour)) return;
    const localDay = Utilities.formatDate(now, tz, 'yyyy-MM-dd'), weekKey = mondayOf_(localDay);
    if (String(u.weeklySummaryLastSentKey || '') === weekKey) return;
    const to = alertAddress_(uid, null); if (!to) return;
    try {
      const summary = buildWeeklySummary_({ uid: uid }, false);
      const emailSent = sendEmailSafe_('Send scheduled weekly summary email', to, 'Phone Activity: ' + summary.subject, summary.body);
      if (!emailSent) return;
      updateDoc_('/users/' + uid, { weeklySummaryLastSentKey: weekKey, weeklySummaryLastSentAt: Date.now() });
      quota--; sent++;
      Logger.log('Weekly summary sent to owner ' + uid + ' for ' + weekKey + '.');
    } catch (err) { logRecoverableFailure_(err, 'sendWeeklySummariesImpl_', 'send_weekly_summary; owner_uid_hash=' + sha256hex_(uid).slice(0, 10)); }
  });
}

function sendWeeklySummaries() { return runGuardedJob_('sendWeeklySummaries', function () { return sendWeeklySummariesImpl_(); }); }


/**
 * Page notification history in stable timestamp/document-name order. Standard notification
 * history keeps its existing 30-day retention; documents marked conversationCaptured are
 * retained for 90 days for the Watchlist Conversation view. This reuses the existing
 * `notifications` subcollection and does not create a parallel collection.
 */
function queryNotificationRetentionPage_(deviceId, cutoff, cursor) {
  const structuredQuery = {
    from: [{ collectionId: 'notifications' }],
    where: { fieldFilter: { field: { fieldPath: 'timestamp' }, op: 'LESS_THAN', value: toFs_(cutoff) } },
    orderBy: [
      { field: { fieldPath: 'timestamp' }, direction: 'ASCENDING' },
      { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }
    ],
    limit: 400
  };
  if (cursor) {
    structuredQuery.startAt = {
      before: false,
      values: [toFs_(Number(cursor.timestamp)), { referenceValue: cursor._name }]
    };
  }
  const response = fetchJson_(base_() + '/devices/' + deviceId + ':runQuery', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ structuredQuery: structuredQuery })
  }) || [];
  return response.filter(x => x.document).map(x => Object.assign(
    { _name: x.document.name }, fields_(x.document.fields)
  ));
}

function pruneNotificationHistory_(deviceId, now, maintenanceStartedAt) {
  const cutoff30 = now - KEEP_DAYS * 86400000;
  const cutoff90 = now - 90 * 86400000;
  const started = Number(maintenanceStartedAt) || Date.now();
  let cursor = null, deleted = 0;
  // Keep the same bounded runtime profile as the existing 30-day cleanup. A later daily run
  // resumes from the beginning and continues safely if more than six pages are outstanding.
  for (let round = 0; round < 6 && Date.now() - started < 4.5 * 60000; round++) {
    const page = queryNotificationRetentionPage_(deviceId, cutoff30, cursor);
    if (!page.length) break;
    const remove = page.filter(row => {
      const timestamp = Number(row.timestamp || 0);
      return row.conversationCaptured !== true || timestamp < cutoff90;
    });
    if (remove.length) {
      commit_(remove.map(row => ({ delete: row._name })));
      deleted += remove.length;
    }
    const last = page[page.length - 1];
    cursor = { timestamp: Number(last.timestamp), _name: last._name };
    if (page.length < 400) break;
  }
  return deleted;
}

/** Nightly: delete old raw data, run schema migrations. */
function dailyMaintenanceImpl_() {
  const t0 = Date.now(), day = 86400000;
  const del = (id, coll, field, cutoff) => {
    for (let round = 0; round < 6 && Date.now() - t0 < 4.5 * 60000; round++) {
      const old = query_('/devices/' + id, coll, [[field, 'LESS_THAN', cutoff]], null, null, 400, true);
      if (!old.length) return;
      commit_(old.map(x => ({ delete: x._name })));
      if (old.length < 400) return;
    }
  };
  forEachItemSafe_(query_('', 'devices', []), 'dailyMaintenanceImpl_', function (d) { return 'device_hash=' + sha256hex_(String(d._name || '')).slice(0, 10); }, function (d) {
    const id = d._name.split('/').pop();
    migrateDevice_(id, d);
    del(id, 'samples', 'timestamp', t0 - KEEP_RAW_HOURS * 3600000);
    pruneNotificationHistory_(id, t0, t0);
    del(id, 'commands', 'createdAt', t0 - KEEP_DAYS * day);
    del(id, 'phone_alerts', 'timestamp', t0 - KEEP_DAYS * day);
  });
  // Expired share tokens are private under /shareTokens and are also checked on every public request.
  try {
    const oldShares = query_('', 'shareTokens', [['expiresAt', 'LESS_THAN', t0]], null, null, 400, true);
    forEachItemSafe_(oldShares, 'dailyMaintenanceImpl_', function (x) { return 'share_token_hash=' + sha256hex_(String(x._name || '')).slice(0, 10); }, function (x) {
      safeRunOrThrow_('delete expired shareTokens record', function () { return fetchJson_(base_() + '/shareTokens/' + x._name.split('/').pop(), { method: 'delete' }); });
    });
  } catch (e) { logRecoverableFailure_(e, 'dailyMaintenanceImpl_', 'cleanup_expired_share_tokens'); }
}

function dailyMaintenance() { return runGuardedJob_('dailyMaintenance', function () { return dailyMaintenanceImpl_(); }); }



/** 15-minute safety cleanup for temporary photo relay docs; Firestore TTL is also enabled on expiresAt. */
function cleanupPhotoRelaysImpl_() {
  const t0 = Date.now(), expiry = new Date(t0);
  forEachItemSafe_(query_('', 'devices', [], null, null, 500, true), 'cleanupPhotoRelaysImpl_', function (d) { return 'device_hash=' + sha256hex_(String(d._name || '')).slice(0, 10); }, function (d) {
    const id = d._name.split('/').pop();
    ['photo_previews', 'photo_full', 'pinResetRequests'].forEach(coll => {
      if (Date.now() - t0 > 4.5 * 60000) return;
      try {
        const old = query_('/devices/' + id, coll, [['expiresAt', 'LESS_THAN', expiry]], null, null, 400, true);
        if (old.length) commit_(old.map(x => ({ delete: x._name })));
      } catch (e) { logRecoverableFailure_(e, 'cleanupPhotoRelaysImpl_', 'cleanup_photo_relay; collection=' + coll + '; device_hash=' + sha256hex_(id).slice(0, 10)); }
    });
  });
}

function cleanupPhotoRelays() { return runGuardedJob_('cleanupPhotoRelays', function () { return cleanupPhotoRelaysImpl_(); }); }





