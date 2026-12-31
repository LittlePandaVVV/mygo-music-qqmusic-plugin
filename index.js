import { qqSignIn } from './auth-qq.js';
import { wechatSignIn, wechatDeviceComm, refreshSession } from './auth-wechat.js';
import { decodeQR } from './qr.js';
import { wechatRandom, wechatCookieFetch } from './wechat-host.js';
import { decodeQRC as rawDecodeQRC, parseQRC, attachLyricTranslations, decodeBase64UTF8, decodeEntities } from './qrc.js';
import {
  MOBILE_UA,
  rememberTrackRaw,
  knownTrack,
  getLoudness,
  getCachedLyrics,
  setCachedLyrics,
  clearMediaCaches as clearRawMediaCaches,
  validStreamDomain,
  selectStreamDomain,
  inspectHiResFLAC,
} from './media-cache.js';
import {
  createBrowse,
  recommendedPlaylists,
  upgradeCover,
  cleanDescription,
  cleanShelfTitle,
  formatCount,
  formatPlayCount,
  prioritizeDailyPicks,
  dedupeShelfCovers,
  hash33,
} from './browse.js';

export {
  parseQRC,
  createBrowse,
  recommendedPlaylists,
  upgradeCover,
  cleanDescription,
  formatCount,
  formatPlayCount,
  prioritizeDailyPicks,
  dedupeShelfCovers,
  selectStreamDomain,
  cleanShelfTitle,
};

const API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const WEB_UA = 'Mozilla/5.0';
const baseHeaders = { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' };
const pageSize = 20;
const searchPages = new Map();
const suggestCache = new Map();
const suggestInFlight = new Map();
const stationSeen = new Map();
const qrcMemo = new Map();
const QRC_MEMO_LIMIT = 32;
const SUGGEST_TTL_MS = 30 * 1000;
const SUGGEST_CACHE_LIMIT = 64;

const qqAuthStorageKey = 'qqmusic.auth.v1';
const qqProfileStorageKey = 'qqmusic.profile.v1';
const qqRecentStorageKey = 'qqmusic.recent.v1';
const AUTH_FETCH_TIMEOUT_MS = 10 * 1000;
const ACCOUNT_RETRY_DELAY_MS = 250;
const RECENT_TRACK_LIMIT = 50;
const trackSnapshotCache = new Map();
const TRACK_SNAPSHOT_LIMIT = 200;
let lastAccountProfile = null;
let refreshInFlight = null;
// Circuit breaker for Hi-Res RS01 probing: after 2 consecutive failures on tracks that
// report size_hires > 0 (e.g. non-SVIP accounts), skip RS01 for 30 minutes to avoid extra RTT.
let hiresFailures = 0;
let hiresCooldownUntil = 0;
const HIRES_FAILURE_THRESHOLD = 2;
const HIRES_COOLDOWN_MS = 30 * 60 * 1000;

export function decodeQRC(input) {
  if (input === '') return '';
  if (typeof input === 'string' && qrcMemo.has(input)) {
    const hit = qrcMemo.get(input);
    qrcMemo.delete(input);
    qrcMemo.set(input, hit);
    return hit;
  }
  const decoded = rawDecodeQRC(input);
  if (typeof input === 'string' && input.length > 0) {
    if (qrcMemo.size >= QRC_MEMO_LIMIT) qrcMemo.delete(qrcMemo.keys().next().value);
    qrcMemo.set(input, decoded);
  }
  return decoded;
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function readSetting(key) {
  return typeof host?.setting === 'function' ? String(host.setting(key) || '').trim() : '';
}

function translate(text) {
  return typeof host?.t === 'function' ? host.t(text) : text;
}

function isCredentialRejection(error) {
  return Boolean(error && !error.isBootstrapError && error.qqGlobalCode === 0 && [1000, 104400, 104401].includes(error.qqCode));
}

function canRefreshSession(session) {
  return Boolean(
    session &&
    (session.loginType === 1 || session.loginType === 2) &&
    (session.refresh_key || session.refresh_token),
  );
}

function isLocallyExpired(session) {
  if (!session) return false;
  const created = Number(session.musickeyCreateTime);
  const expires = Number(session.keyExpiresIn);
  if (!Number.isFinite(created) || created <= 0 || !Number.isFinite(expires) || expires <= 0) return false;
  const lead = Math.min(3600, Math.max(Math.min(60, Math.floor(expires / 2)), Math.floor(expires / 10)));
  return Date.now() / 1000 >= created + expires - lead;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = AUTH_FETCH_TIMEOUT_MS) {
  if (options?.signal || typeof AbortController !== 'function' || !timeoutMs) {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getDeviceRandomBytes() {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    return n => globalThis.crypto.getRandomValues(new Uint8Array(n));
  }
  return wechatRandom((url, opts) => fetchWithTimeout(url, opts), text => host.crypto.md5(text));
}

function qqAuthError(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

function qqSession(value) {
  if (!value || typeof value !== 'object') return null;
  const id = typeof value.musicid === 'string' ? value.musicid : '';
  const key = typeof value.musickey === 'string' ? value.musickey : '';
  if (!/^[0-9]+$/.test(id) || !/[1-9]/.test(id) || !key || /[;\s]/.test(key) || ![1, 2].includes(value.loginType)) return null;
  return { ...value, musicid: id, musickey: key, loginType: value.loginType };
}

function qqReadSession() {
  return qqSession(host.storage.get(qqAuthStorageKey));
}

function qqAuthContext(session = qqReadSession()) {
  session = qqSession(session);
  if (!session) return null;
  return {
    comm: {
      ...(session.device
        ? wechatDeviceComm(session.device)
        : { ct: 11, cv: 14090008, v: 14090008, chid: '10003505', tmeAppID: 'qqmusic' }),
      qq: session.musicid,
      authst: session.musickey,
      tmeLoginType: session.loginType,
    },
    cookie: `uin=${session.musicid}; qqmusic_uin=${session.musicid}; qm_keyst=${session.musickey}; qqmusic_key=${session.musickey}`,
  };
}

export { qqReadSession, qqAuthContext, qqAuthRpc };

async function refreshStoredSession(prior) {
  if (!canRefreshSession(prior)) return null;
  const latest = qqReadSession();
  if (!latest || latest.musicid !== prior.musicid) return null;
  // Another request already refreshed this account's session while ours was in flight.
  if (latest.musickey !== prior.musickey) return latest;
  if (refreshInFlight && refreshInFlight.musicid === prior.musicid && refreshInFlight.musickey === prior.musickey) {
    return refreshInFlight.promise;
  }
  const entry = { musicid: prior.musicid, musickey: prior.musickey, promise: null };
  entry.promise = (async () => {
    const next = await refreshSession(prior, (url, opts) => fetchWithTimeout(url, opts), {
      getRandomBytes: getDeviceRandomBytes,
      allowDeviceRebootstrap: true,
    });
    const current = qqReadSession();
    // Do not overwrite if the user signed out, switched accounts, or another refresh already landed.
    if (current && current.musicid === prior.musicid && current.musickey === prior.musickey) {
      host.storage.set(qqAuthStorageKey, next);
      return next;
    }
    return current && current.musicid === prior.musicid ? current : null;
  })().finally(() => {
    if (refreshInFlight === entry) refreshInFlight = null;
  });
  refreshInFlight = entry;
  return entry.promise;
}

async function activeStoredSession() {
  const s = qqReadSession();
  if (!s) return null;
  if (isLocallyExpired(s) && canRefreshSession(s)) {
    try {
      const refreshed = await refreshStoredSession(s);
      if (refreshed) return refreshed;
    } catch {
      // Let the caller attempt or surface the auth error naturally.
    }
  }
  return s;
}

async function rpcRaw(module, method, param, comm, extraHeaders = {}, extraReq = null, onExtra = null, timeoutMs = 0) {
  const reqHeaders = {
    ...baseHeaders,
    'User-Agent': extraHeaders['User-Agent'] || WEB_UA,
    ...extraHeaders,
  };
  if (reqHeaders.Cookie === undefined || reqHeaders.Cookie === '') delete reqHeaders.Cookie;
  const payload = { comm, req_0: { module, method, param } };
  if (extraReq) payload.req_1 = extraReq;
  const response = await fetchWithTimeout(API, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(payload),
  }, timeoutMs);
  if (!response.ok) throw qqAuthError(`QQ Music HTTP ${response.status}`);
  const body = await response.json();
  if (!body || typeof body.code !== 'number' || !body.req_0 || typeof body.req_0.code !== 'number') {
    throw qqAuthError('QQ Music returned a malformed response');
  }
  if (extraReq && typeof onExtra === 'function' && body.req_1 && body.req_1.code === 0 && body.req_1.data && typeof body.req_1.data === 'object') {
    try { onExtra(body.req_1.data); } catch { /* Optional piggyback data is best-effort. */ }
  }
  const code = body.req_0.code || body.req_0.subcode || 0;
  if (body.code !== 0 || code !== 0) {
    const error = qqAuthError(`QQ Music ${method}: ${body.code}/${code}`);
    error.qqGlobalCode = body.code;
    error.qqCode = code;
    throw error;
  }
  if (body.req_0.data == null || typeof body.req_0.data !== 'object') {
    throw qqAuthError(`QQ Music ${method}: missing data`);
  }
  return body.req_0.data;
}

async function rpcBatch(requests, comm, extraHeaders = {}) {
  if (!Array.isArray(requests) || !requests.length) return [];
  const reqHeaders = {
    ...baseHeaders,
    'User-Agent': extraHeaders['User-Agent'] || WEB_UA,
    ...extraHeaders,
  };
  if (reqHeaders.Cookie === undefined || reqHeaders.Cookie === '') delete reqHeaders.Cookie;
  const payload = { comm };
  for (let i = 0; i < requests.length; i++) {
    payload[`req_${i}`] = requests[i];
  }
  const response = await fetch(API, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw qqAuthError(`QQ Music HTTP ${response.status}`);
  const body = await response.json();
  if (!body || typeof body.code !== 'number') {
    throw qqAuthError('QQ Music returned a malformed batch response');
  }
  if (body.code !== 0) {
    const error = qqAuthError(`QQ Music batch: ${body.code}`);
    error.qqGlobalCode = body.code;
    throw error;
  }
  const out = [];
  for (let i = 0; i < requests.length; i++) {
    const item = body[`req_${i}`];
    if (!item || typeof item.code !== 'number') {
      out.push({ code: -1, data: null });
    } else {
      out.push({ code: item.code || item.subcode || 0, data: item.data ?? null });
    }
  }
  return out;
}

function commWithSession(comm, session, auth) {
  if (!comm) return auth?.comm || { ct: 24, cv: 0 };
  if (!session) return comm;
  const updated = { ...comm };
  if ('authst' in updated) updated.authst = session.musickey;
  if ('qq' in updated) updated.qq = session.musicid;
  if ('tmeLoginType' in updated) updated.tmeLoginType = session.loginType;
  if ('uin' in updated && updated.uin !== '0' && updated.uin !== 0) updated.uin = session.musicid;
  return updated;
}

async function rpc(module, method, param, comm, extraReq = null, onExtra = null) {
  const useAuth = module !== 'music.globalComment.CommentRead';
  const session = useAuth ? await activeStoredSession() : null;
  const send = s => {
    const auth = s ? qqAuthContext(s) : null;
    const effectiveComm = commWithSession(comm, s, auth);
    const reqHeaders = auth
      ? { 'User-Agent': MOBILE_UA, Cookie: auth.cookie }
      : { 'User-Agent': WEB_UA };
    return rpcRaw(module, method, param, effectiveComm, reqHeaders, extraReq, onExtra);
  };
  try {
    return await send(session);
  } catch (error) {
    if (useAuth && session && isCredentialRejection(error) && canRefreshSession(session)) {
      try {
        const refreshed = await refreshStoredSession(session);
        if (refreshed) return await send(refreshed);
      } catch { /* Throw original error below. */ }
    }
    throw error;
  }
}

// Explicit sessions let signIn validate before persistence.
async function qqAuthRpc(module, method, param, explicitSession, { allowRefresh, timeoutMs } = {}) {
  const usingStored = explicitSession === undefined;
  let session = usingStored ? await activeStoredSession() : explicitSession;
  const stored = usingStored ? session : qqReadSession();
  const sameStoredAccount = Boolean(stored && session && stored.musicid === session.musicid);
  if (!usingStored && allowRefresh !== false && sameStoredAccount) {
    // Reuse an already-refreshed stored session for the same account across multi-RPC operations.
    if (stored.musickey !== session.musickey) {
      session = stored;
    } else if (isLocallyExpired(stored) && canRefreshSession(stored)) {
      try {
        const refreshed = await refreshStoredSession(stored);
        if (refreshed) session = refreshed;
      } catch { /* Let the caller attempt or surface the auth error naturally. */ }
    }
  }
  const canRetryStored = allowRefresh ?? Boolean(usingStored || sameStoredAccount);
  const send = s => {
    const auth = qqAuthContext(s);
    if (!auth) throw qqAuthError('Sign in to QQ Music', 'signIn');
    return rpcRaw(module, method, param, auth.comm, { 'User-Agent': MOBILE_UA, Cookie: auth.cookie }, null, null, timeoutMs);
  };
  try {
    return await send(session);
  } catch (error) {
    if (canRetryStored && session && isCredentialRejection(error) && canRefreshSession(session)) {
      try {
        const refreshed = await refreshStoredSession(session);
        if (refreshed) return await send(refreshed);
      } catch { /* Throw original error below. */ }
    }
    throw error;
  }
}

async function cgi(path, params) {
  const session = await activeStoredSession();
  const send = async s => {
    const auth = s ? qqAuthContext(s) : null;
    const resolved = { ...params };
    if (s) {
      if ('g_tk' in resolved || 'g_tk_new_20200303' in resolved) {
        const token = String(hash33(s.musickey, 5381));
        if ('g_tk' in resolved) resolved.g_tk = token;
        if ('g_tk_new_20200303' in resolved) resolved.g_tk_new_20200303 = token;
      }
    }
    const query = Object.entries({ ...resolved, format: 'json', outCharset: 'utf-8' })
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const response = await fetch(`https://c.y.qq.com${path}?${query}`, {
      headers: {
        Referer: 'https://y.qq.com/',
        'User-Agent': auth ? MOBILE_UA : WEB_UA,
        ...(auth ? { Cookie: auth.cookie } : {}),
      },
    });
    if (!response.ok) throw new Error(`QQ Music HTTP ${response.status}`);
    const text = (await response.text()).trim();
    const jsonp = /^\w+\(([\s\S]*)\);?\s*$/.exec(text);
    const body = JSON.parse(jsonp ? jsonp[1] : text);
    const code = Number(body.code || 0);
    const subcode = Number(body.subcode || 0);
    if (code !== 0 || subcode !== 0) {
      const err = new Error(`QQ Music: ${code || subcode}`);
      err.qqGlobalCode = 0;
      err.qqCode = code || subcode;
      throw err;
    }
    return body;
  };
  try {
    return await send(session);
  } catch (error) {
    if (session && isCredentialRejection(error) && canRefreshSession(session)) {
      try {
        const refreshed = await refreshStoredSession(session);
        if (refreshed) return await send(refreshed);
      } catch { /* Throw original error below. */ }
    }
    throw error;
  }
}

function artistCover(mid) {
  return mid ? `https://y.gtimg.cn/music/photo_new/T001R800x800M000${mid}.jpg?max_age=2592000` : '';
}

function albumCover(mid) {
  return mid ? `https://y.gtimg.cn/music/photo_new/T002R800x800M000${mid}.jpg?max_age=2592000` : '';
}

function artistOf(a = {}) {
  const obj = a && typeof a === 'object' ? a : {};
  const mid = obj.mid || obj.singermid || obj.singer_mid || obj.singerMid || obj.singerMID || '';
  const pic = obj.singerPic || obj.singer_pic || obj.pic || '';
  return {
    id: String(mid),
    name: obj.name || obj.singername || obj.singer_name || obj.singerName || '',
    imageUrl: pic ? upgradeCover(pic) : artistCover(mid),
  };
}

function albumOf(a = {}) {
  const obj = a && typeof a === 'object' ? a : {};
  const mid = obj.mid || obj.albummid || obj.album_mid || obj.albumMid || obj.albumMID || '';
  const picMid = obj.pmid || obj.photo?.pic_mid || mid;
  const pic = obj.albumPic || obj.picurl || obj.picUrl || obj.albumPicUrl || '';
  const singers = obj.singer || obj.singer_list || obj.singers;
  const artists = Array.isArray(singers) ? singers.filter(Boolean).map(artistOf) : [];
  if (!artists.length && (obj.singerName || obj.singername || obj.singer_name)) {
    artists.push({
      id: String(obj.singermid || obj.singerMid || obj.singer_mid || ''),
      name: obj.singerName || obj.singername || obj.singer_name,
      imageUrl: artistCover(obj.singermid || obj.singerMid || obj.singer_mid || ''),
    });
  }
  return {
    id: String(mid),
    name: obj.name || obj.title || obj.albumname || obj.album_name || obj.albumName || '',
    imageUrl: pic ? upgradeCover(pic) : albumCover(picMid),
    artists,
    released: releaseDate(obj.publicTime || obj.aDate || obj.time_public || obj.release_time || obj.publishDate || obj.pubtime),
  };
}

// Saved albums give the release date as Unix seconds at midnight in China; the app wants a string.
function releaseDate(value) {
  if (typeof value !== 'number') return value || '';
  return value ? new Date((value + 8 * 3600) * 1000).toISOString().slice(0, 10) : '';
}

function isUnavailableTrack(t) {
  const pay = t.pay && typeof t.pay === 'object' ? t.pay : null;
  const action = t.action && typeof t.action === 'object' ? t.action : null;
  if (!pay || !action || action.switch == null) return false;
  const sw = Number(action.switch);
  if (!Number.isFinite(sw) || sw <= 0) return false;
  const payPlay = Number(pay.pay_play ?? pay.payplay) === 1;
  const payDown = Number(pay.pay_down ?? pay.paydownload) === 1;
  // Bit positions 1, 2, 3, 17 (play_lq, play_hq, play_sq, play_5_1) and 14 (try).
  const low = Math.trunc(sw % 4294967296);
  const actionPlay = (low & ((1 << 1) | (1 << 2) | (1 << 3) | (1 << 17))) !== 0;
  const actionTry = (low & (1 << 14)) !== 0;
  return !actionPlay && !actionTry && !payPlay && !payDown;
}

function trackOf(raw) {
  rememberTrackRaw(raw);
  const t = raw.musicData || raw.songInfo || raw.track_info || raw;
  const mid = t.mid || t.songmid || t.songMid || '';
  const rawAlbum = t.album || { albummid: t.albummid || t.album_mid, albumname: t.albumname || t.album_name, pmid: t.pmid };
  const album = albumOf(rawAlbum);
  // QQ stores single recording artwork in vs[1] separately from the album MID.
  if (Array.isArray(t.vs) && t.vs[1]) {
    album.imageUrl = `https://y.gtimg.cn/music/photo_new/T062R800x800M000${t.vs[1]}.jpg?max_age=2592000`;
  } else if (!album.imageUrl && (rawAlbum?.pmid || t.pmid)) {
    album.imageUrl = albumCover(rawAlbum?.pmid || t.pmid);
  }
  const track = {
    id: String(mid),
    name: t.title || t.name || t.songname || t.songName || '',
    artists: (t.singer || t.singers || []).map(artistOf),
    album,
    duration: (Number(t.interval) || 0) * 1000,
    url: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
  };
  if (isUnavailableTrack(t)) track.unavailable = true;
  if (track.id && track.name) {
    if (trackSnapshotCache.has(track.id)) trackSnapshotCache.delete(track.id);
    else if (trackSnapshotCache.size >= TRACK_SNAPSHOT_LIMIT) {
      trackSnapshotCache.delete(trackSnapshotCache.keys().next().value);
    }
    trackSnapshotCache.set(track.id, track);
  }
  return track;
}

async function fillSearchCovers(tracks) {
  const missing = [];
  for (const tr of tracks) {
    if (tr.album.imageUrl) continue;
    const cached = knownTrack(tr.id);
    if (cached?.songId) missing.push({ track: tr, songId: cached.songId });
  }
  if (!missing.length) return;
  try {
    const ids = missing.map(m => m.songId);
    const data = await rpc('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', { ids, types: ids.map(() => 0) }, { ct: 24, cv: 0 });
    const byMid = new Map();
    for (const raw of Array.isArray(data.tracks) ? data.tracks : []) {
      const parsed = trackOf(raw);
      if (parsed.id && parsed.album.imageUrl) byMid.set(parsed.id, parsed.album.imageUrl);
    }
    for (const item of missing) {
      const pic = byMid.get(item.track.id);
      if (pic) item.track.album.imageUrl = pic;
    }
  } catch {
    // Cover backfill is best-effort.
  }
}

async function searchLegacyFallback(query, kind, page) {
  const map = { tracks: ['0', 'song', trackOf], albums: ['8', 'album', albumOf], artists: ['9', 'singer', artistOf] };
  const spec = map[kind];
  if (!spec) throw new Error('Unsupported legacy search kind');
  const body = await cgi('/soso/fcgi-bin/client_search_cp', {
    p: String(page), n: String(pageSize), w: query, t: spec[0], cr: '1', new_json: '1',
  });
  const section = body?.data?.[spec[1]];
  if (!section || !Array.isArray(section.list)) throw new Error('QQ Music: malformed legacy search response');
  const found = section.list.map(spec[2]).filter(item => item.id);
  const total = Number(section.totalnum) || 0;
  return { found, more: found.length > 0 && page * pageSize < total };
}

export async function search({ query, kind, offset = 0 }) {
  if (kind === 'playlists') return qqBrowse.searchPlaylists({ query, offset });
  const kinds = { tracks: [0, 'song', trackOf], artists: [1, 'singer', artistOf], albums: [2, 'album', albumOf] };
  const spec = kinds[kind];
  if (!spec) fail('unsupported', 'This search type is not supported');
  query = query.trim();
  if (!query) return { [kind]: [], more: false };
  const key = `${kind}\0${query}`;
  if (!offset) searchPages.set(key, new Map());
  const pages = searchPages.get(key);
  const page = pages?.get(offset) || Math.floor(offset / pageSize) + 1;
  const session = await activeStoredSession();
  const comm = { ct: 11, cv: 0, uin: session?.musicid || '0', format: 'json' };
  if (session) Object.assign(comm, { qq: session.musicid, authst: session.musickey, tmeLoginType: session.loginType });

  try {
    const data = await rpc('music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
      query, search_type: spec[0], num_per_page: pageSize, page_num: page,
    }, comm);
    if (data.code) throw new Error(`QQ Music search: ${data.code}`);
    const list = data.body?.[spec[1]]?.list;
    if (!Array.isArray(list) || !data.meta) throw new Error('QQ Music: malformed search response');
    if (!list.length && Number(data.meta.is_filter) < 0) throw new Error('QQ Music search was filtered; try again later');
    const found = list.map(spec[2]).filter(item => item.id);
    if (kind === 'tracks' && found.length) await fillSearchCovers(found);
    const more = found.length > 0 && page * pageSize < Number(data.meta.sum || 0);
    if (more && pages) pages.set(offset + found.length, page + 1);
    return { [kind]: found, more };
  } catch (primaryErr) {
    // Only fall back to legacy CGI when QQ filtered the desktop search (is_filter < 0).
    if (!/filtered/i.test(primaryErr?.message || '')) throw primaryErr;
    try {
      const fallback = await searchLegacyFallback(query, kind, page);
      if (kind === 'tracks' && fallback.found.length) await fillSearchCovers(fallback.found);
      if (fallback.more && pages) pages.set(offset + fallback.found.length, page + 1);
      return { [kind]: fallback.found, more: fallback.more };
    } catch {
      throw primaryErr;
    }
  }
}

export async function suggest({ query }) {
  query = query.trim();
  if (!query) return [];
  const now = Date.now();
  const cached = suggestCache.get(query);
  if (cached && cached.expiresAt > now) {
    suggestCache.delete(query);
    suggestCache.set(query, cached);
    return [...cached.items];
  }
  if (cached) suggestCache.delete(query);
  if (suggestInFlight.has(query)) {
    return [...(await suggestInFlight.get(query))];
  }
  const pending = (async () => {
    const result = await cgi('/splcloud/fcgi-bin/smartbox_new.fcg', { key: query, inCharset: 'utf-8', platform: 'yqq', needNewCode: '0' });
    if (!result.data) throw new Error('QQ Music: malformed search suggestions');
    const groups = ['song', 'singer', 'album'].map(key => result.data[key]).filter(Boolean).sort((a, b) => (a.order || 0) - (b.order || 0));
    const items = [...new Set(groups.flatMap(group => (group.itemlist || []).map(item => item?.name).filter(Boolean)))];
    if (suggestCache.size >= SUGGEST_CACHE_LIMIT) {
      suggestCache.delete(suggestCache.keys().next().value);
    }
    suggestCache.set(query, { items, expiresAt: Date.now() + SUGGEST_TTL_MS });
    return items;
  })();
  suggestInFlight.set(query, pending);
  try {
    return [...(await pending)];
  } finally {
    if (suggestInFlight.get(query) === pending) suggestInFlight.delete(query);
  }
}

export async function stream({ id, quality = 'standard' }) {
  const session = await activeStoredSession();

  let meta = knownTrack(id);
  const needsDetail =
    !meta ||
    !meta.mediaMid ||
    (session && quality === 'high' && meta.size320 === undefined && !meta.hasFileMeta) ||
    (session && quality === 'lossless' && meta.sizeFlac === undefined && !meta.hasFileMeta);

  if (needsDetail) {
    const detail = await rpc('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_type: 0, song_mid: id, song_id: '0' });
    const t = detail.track_info;
    if (!t || (t.mid || t.songmid) !== id) fail('unavailable', 'Song details are unavailable');
    rememberTrackRaw(t, { fromDetail: true });
    meta = knownTrack(id) || {
      mid: id,
      mediaMid: t.file?.media_mid || t.strMediaMid || t.media_mid || id,
      size128: t.file?.size_128mp3,
      size320: t.file?.size_320mp3,
      sizeFlac: t.file?.size_flac,
      sizeHires: t.file?.size_hires,
      gain: t.volume?.gain,
      peak: t.volume?.peak,
      hasLoudness: true,
    };
  }

  const media = meta.mediaMid || id;
  const guid = String(Math.floor(Math.random() * 9000000000) + 1000000000);
  const qualities = [{ prefix: 'M500', type: 'mp3', quality: 'standard', size: meta.size128 }];
  if (session && (quality === 'high' || quality === 'lossless') && meta.size320 !== 0) {
    qualities.unshift({ prefix: 'M800', type: 'mp3', quality: 'high', size: meta.size320 });
  }
  if (session && quality === 'lossless') {
    if (meta.sizeFlac !== 0) {
      qualities.unshift({ prefix: 'F000', type: 'flac', quality: 'lossless', size: meta.sizeFlac });
    }
    // Automatically try 24-bit Hi-Res FLAC when Lossless is selected and the track reports a Hi-Res master,
    // unless recent consecutive RS01 failures put Hi-Res probing into cooldown (e.g. non-SVIP account).
    if (Number(meta.sizeHires) > 0 && Date.now() >= hiresCooldownUntil) {
      qualities.unshift({ prefix: 'RS01', type: 'flac', quality: 'lossless', hires: true, size: meta.sizeHires });
    }
  }

  // Piggyback get_song_detail_yqq as req_1 on the first Vkey request whenever loudness is uncached:
  // zero extra HTTP round-trips, and enables MyGo Music's built-in "Even Out Loudness" on play #1.
  let loudnessPiggybacked = Boolean(meta.hasLoudness || getLoudness(id));
  const recordHiresMiss = () => {
    hiresFailures++;
    if (hiresFailures >= HIRES_FAILURE_THRESHOLD) {
      hiresCooldownUntil = Date.now() + HIRES_COOLDOWN_MS;
    }
  };

  for (const q of qualities) {
    const param = {
      filename: [`${q.prefix}${id}${media}.${q.type}`],
      guid,
      songmid: [id],
      songtype: [0],
      uin: session?.musicid || '0',
    };
    const useCgiVkey = !session || q.hires;
    if (useCgiVkey) {
      param.loginflag = 1;
      param.platform = '20';
    } else {
      param.ctx = 0;
    }

    const extraReq = !loudnessPiggybacked
      ? { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_type: 0, song_mid: id, song_id: 0 } }
      : null;
    loudnessPiggybacked = true;
    const onExtra = extraReq
      ? extraData => {
          const t = extraData?.track_info;
          if (t && (t.mid || t.songmid) === id) {
            rememberTrackRaw(t, { fromDetail: true });
            meta = knownTrack(id) || meta;
          }
        }
      : null;

    let data;
    try {
      data = await rpc(
        useCgiVkey ? 'vkey.GetVkeyServer' : 'music.vkey.GetVkey',
        useCgiVkey ? 'CgiGetVkey' : 'UrlGetVkey',
        param,
        undefined,
        extraReq,
        onExtra,
      );
    } catch (err) {
      // Hi-Res protocol rejection falls back gracefully to F000 FLAC.
      if (q.hires && (err.qqCode || err.qqGlobalCode)) {
        recordHiresMiss();
        continue;
      }
      throw err;
    }

    const entry = (data.midurlinfo || []).find(item => (!item.songmid || item.songmid === id) && item.purl);
    if (!entry) {
      if (q.hires) recordHiresMiss();
      continue;
    }

    let streamURL = '';
    if (/^https?:\/\//i.test(entry.purl)) {
      if (q.hires || !validStreamDomain(entry.purl)) {
        if (q.hires) recordHiresMiss();
        continue;
      }
      streamURL = entry.purl;
    } else {
      if (q.hires) {
        const cleanPath = entry.purl.split('?')[0];
        const baseName = cleanPath.slice(cleanPath.lastIndexOf('/') + 1);
        if (!baseName.startsWith('RS01')) {
          recordHiresMiss();
          continue;
        }
      }
      const base = await selectStreamDomain({
        sip: data.sip,
        guid,
        purl: entry.purl,
        rpc,
        fetchImpl: fetch,
      });
      try {
        streamURL = new URL(entry.purl, base).href;
      } catch {
        if (q.hires) recordHiresMiss();
        continue;
      }
      if (!validStreamDomain(streamURL)) {
        if (q.hires) recordHiresMiss();
        continue;
      }
    }

    let size = Number(q.size) || 0;
    if (q.hires) {
      const inspected = await inspectHiResFLAC(streamURL, fetch);
      if (!inspected) {
        recordHiresMiss();
        continue;
      }
      hiresFailures = 0;
      hiresCooldownUntil = 0;
      if (inspected.size > 0) size = inspected.size;
    }

    const storedLoudness = getLoudness(id);
    const gain = Number(meta.gain ?? storedLoudness?.gain) || 0;
    const peak = Number(meta.peak ?? storedLoudness?.peak) || 0;

    return {
      url: streamURL,
      type: q.type,
      quality: q.quality,
      size,
      gain,
      peak,
      headers: { 'User-Agent': MOBILE_UA },
    };
  }
  fail('unavailable', 'QQ Music did not provide a playable stream');
}

async function lyricTranslation(id) {
  try {
    const comm = { ct: 11, cv: '1003006', v: '1003006', tmeAppID: 'qqmusiclight', nettype: 'NETWORK_WIFI', udid: '0', uid: '0' };
    const result = await rpcRaw(
      'music.musichallSong.PlayLyricInfo',
      'GetPlayLyricInfo',
      { songMID: id, songName: '', singerName: '', albumName: '', interval: 0, crypt: 0, ct: 19, cv: 2111, lrc_t: 0, qrc: 0, qrc_t: 0, roma: 0, roma_t: 0, trans: 1, trans_t: 0, type: 0 },
      comm,
      { Cookie: 'tmeLoginType=-1', 'User-Agent': 'okhttp/3.14.9' },
    );
    const candidate = decodeBase64UTF8(result.trans);
    return /\[\d{1,3}:\d{2}/.test(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

export async function lyrics({ id }) {
  const cached = getCachedLyrics(id);
  if (cached) return cached;
  const cacheAndReturn = value => {
    if (value && ((Array.isArray(value.lines) && value.lines.length) || value.lrc)) {
      setCachedLyrics(id, value);
    }
    return value;
  };
  try {
    const session = await activeStoredSession();
    const data = session
      ? await rpc('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { songMID: id, crypt: 1, ct: 24, cv: 0, lver: 0, qrc: 1, trans: 1, roma: 0 })
      : await rpcRaw('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { songMID: id, crypt: 1, ct: 24, cv: 0, lver: 0, qrc: 1, trans: 1, roma: 0 }, { ct: 24, cv: 0, uin: '0', format: 'json' }, { 'User-Agent': WEB_UA });
    const original = decodeQRC(data.lyric || '');
    const lines = parseQRC(original);
    if (lines.length) {
      let translation = '';
      try { translation = decodeQRC(data.trans || ''); } catch { /* Some songs have no encrypted translation. */ }
      if (!translation || !/\[\d{1,3}:\d{2}/.test(translation)) translation = await lyricTranslation(id);
      if (translation) attachLyricTranslations(lines, translation);
      return cacheAndReturn({ lines, translation: translation ? decodeEntities(translation) : '' });
    }
    if (/\[\d{1,3}:\d{2}/.test(original)) {
      let translation = '';
      try { translation = decodeQRC(data.trans || ''); } catch { /* ignore */ }
      if (!translation || !/\[\d{1,3}:\d{2}/.test(translation)) translation = await lyricTranslation(id);
      return cacheAndReturn({ lrc: decodeEntities(original), translation: translation ? decodeEntities(translation) : '' });
    }
  } catch {
    /* QQ may not have QRC for this song; fall back to ordinary lyrics. */
  }
  const data = await cgi('/lyric/fcgi-bin/fcg_query_lyric_new.fcg', { songmid: id });
  let translation = '';
  try { translation = decodeBase64UTF8(data.trans); } catch { /* ignore malformed optional translation */ }
  if (!translation || !/\[\d{1,3}:\d{2}/.test(translation)) translation = await lyricTranslation(id);
  return cacheAndReturn({ lrc: decodeEntities(decodeBase64UTF8(data.lyric)), translation: translation ? decodeEntities(translation) : '' });
}

export async function album({ id }) {
  const body = await cgi('/v8/fcg-bin/fcg_v8_album_info_cp.fcg', { albummid: id });
  const data = body.data;
  if (!data) fail('unavailable', 'Album not found');
  const tracks = (data.list || data.songlist || []).map(trackOf).filter(t => t.id);
  const result = albumOf(data);
  if (!result.id) result.id = id;
  if (!result.artists.length && tracks.length) result.artists = tracks[0].artists;
  const session = await activeStoredSession();
  if (session) {
    try {
      const numeric = Number(session.musicid);
      const owner = Number.isSafeInteger(numeric) ? numeric : session.musicid;
      const status = await qqAuthRpc('music.musicasset.AlbumFavRead', 'IsAlbumFan', { uin: owner, v_albumMid: [id] }, session);
      if (typeof status.m_fan?.[id] === 'boolean') result.saved = status.m_fan[id];
    } catch { /* Optional favorite state probe. */ }
  }
  return { album: result, tracks };
}

export async function artist({ id }) {
  const [data, list] = await Promise.all([
    rpc('music.web_singer_info_svr', 'get_singer_detail_info', { sort: 5, singermid: id, sin: 0, num: 50 }),
    rpc('music.musichallAlbum.AlbumListServer', 'GetAlbumList', { sort: 5, singermid: id, begin: 0, num: 50 }, { ct: 24, cv: 0 }),
  ]);
  const result = artistOf(data.singer_info || {});
  if (!result.id) result.id = id;
  const albums = (list.albumList || list.albumlist || []).map(albumOf).filter(a => a.id);
  return { artist: result, tracks: (data.songlist || []).map(trackOf).filter(t => t.id), albums };
}

function pickStationBatch(key, all) {
  let seen = stationSeen.get(key);
  if (!seen) {
    seen = new Set();
    stationSeen.set(key, seen);
  }
  let pool = all.filter(t => !seen.has(t.id));
  if (pool.length < 5) {
    seen.clear();
    pool = all;
  }
  // Fisher-Yates shuffle a shallow copy for fresh endless playback.
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = tmp;
  }
  const batch = shuffled.slice(0, 15);
  for (const tr of batch) seen.add(tr.id);
  return batch;
}

export async function stations() {
  const [radioGroups, featured] = await Promise.all([
    qqBrowse.officialRadioGroups().catch(() => []),
    qqBrowse.featuredPlaylists(2).catch(() => []),
  ]);

  let guessStation = null;
  const officialOthers = [];
  const seenRadioId = new Set();
  for (const group of radioGroups) {
    for (const st of group.stations || []) {
      if (st.radioId === 99) {
        if (!guessStation) guessStation = st;
        continue;
      }
      if (seenRadioId.has(st.radioId)) continue;
      seenRadioId.add(st.radioId);
      const desc = group.title
        ? (st.listenText ? `${group.title} · ${st.listenText}` : group.title)
        : (st.description || translate('Endless curated tracks for this style'));
      officialOthers.push({
        id: st.id,
        name: st.name,
        description: desc,
        imageUrl: st.imageUrl || '',
      });
    }
  }

  if (officialOthers.length || guessStation) {
    const fallbackCover = guessStation?.imageUrl
      || featured[0]?.imageUrl
      || officialOthers[0]?.imageUrl
      || '';
    const list = [{
      id: 'personal-fm',
      name: translate('Guess You Like'),
      description: translate('Endless music picked for your taste'),
      imageUrl: guessStation?.imageUrl || fallbackCover,
    }];
    for (const st of officialOthers) {
      list.push({
        ...st,
        imageUrl: st.imageUrl || fallbackCover,
      });
    }
    return list;
  }

  // Fallback to curated music genre tabs if GetRadiolist is unreachable, skipping non-radio playlist tabs.
  const tabs = await qqBrowse.squareTabsWithCovers().catch(() => []);
  const musicTabs = tabs.filter(tab => ![3317, 3903, 9527].includes(tab.id));
  const chosenTabs = musicTabs.length ? musicTabs : tabs;
  const used = new Set(chosenTabs.map(t => t.imageUrl).filter(Boolean));
  const fmCover = featured.map(p => p.imageUrl).find(u => u && !used.has(u))
    || featured[0]?.imageUrl
    || chosenTabs[0]?.imageUrl
    || '';
  const list = [{
    id: 'personal-fm',
    name: translate('Guess You Like'),
    description: translate('Endless music picked for your taste'),
    imageUrl: fmCover,
  }];
  for (const tab of chosenTabs) {
    list.push({
      id: `cat:${tab.id}:${tab.ai ? 1 : 0}`,
      name: tab.name,
      description: translate('Endless curated tracks for this style'),
      imageUrl: tab.imageUrl || fmCover,
    });
  }
  return list;
}

export async function stationNext({ id }) {
  const key = String(id || '');
  if (key === 'personal-fm') {
    if (!qqReadSession()) fail('signIn', 'Sign in to QQ Music');
    const data = await rpc('music.radioProxy.MbTrackRadioSvr', 'get_radio_track', { id: 99, firstplay: 1, num: 15 });
    if (!Array.isArray(data.tracks)) throw new Error('QQ Music: malformed radio response');
    return data.tracks.map(trackOf).filter(track => track.id);
  }
  if (key.startsWith('radio:')) {
    const rid = Number(key.slice(6));
    if (!Number.isSafeInteger(rid) || rid <= 0 || rid === 101) fail('unavailable', 'Unknown station');
    if (rid === 99) return stationNext({ id: 'personal-fm' });
    let tracks = [];
    try {
      const data = await rpc('music.radioProxy.MbTrackRadioSvr', 'get_radio_track', { id: rid, firstplay: 1, num: 15 });
      if (Array.isArray(data.tracks)) {
        tracks = data.tracks.map(trackOf).filter(track => track.id && !track.unavailable);
      }
    } catch { /* Fall back to public CGI radio list below. */ }
    if (tracks.length < 5) {
      try {
        const body = await cgi('/v8/fcg-bin/fcg_v8_radiosonglist.fcg', { labelid: String(rid) });
        const rawList = Array.isArray(body?.data) ? body.data : [];
        const cgiTracks = rawList.map(trackOf).filter(track => track.id && !track.unavailable);
        if (cgiTracks.length) {
          const seenIds = new Set(tracks.map(tr => tr.id));
          for (const tr of cgiTracks) {
            if (!seenIds.has(tr.id)) {
              seenIds.add(tr.id);
              tracks.push(tr);
            }
          }
        }
      } catch { /* Keep whatever MbTrackRadioSvr returned. */ }
    }
    if (!tracks.length) fail('unavailable', 'Station tracks are unavailable');
    return pickStationBatch(key, tracks);
  }
  if (key.startsWith('cat:')) {
    const [, rawId, rawAi] = key.split(':');
    const catId = Number(rawId);
    const ai = rawAi === '1';
    if (!Number.isSafeInteger(catId) || catId <= 0) fail('unavailable', 'Unknown station');
    const all = (await qqBrowse.categoryPlayTracks(catId, ai)).filter(t => !t.unavailable);
    if (!all.length) fail('unavailable', 'Station tracks are unavailable');
    return pickStationBatch(key, all);
  }
  fail('unavailable', 'Unknown station');
}

function saveCachedProfile(profile) {
  if (!profile?.id) return;
  lastAccountProfile = profile;
  try {
    host.storage.set(qqProfileStorageKey, profile);
  } catch { /* Profile cache persistence is best-effort. */ }
}

function cachedProfileFor(session) {
  if (!session) return null;
  if (lastAccountProfile && lastAccountProfile.id === session.musicid) return lastAccountProfile;
  try {
    const saved = host.storage.get(qqProfileStorageKey);
    if (saved && saved.id === session.musicid && typeof saved.name === 'string' && saved.name) {
      const profile = {
        id: session.musicid,
        name: saved.name,
        imageUrl: upgradeCover(saved.imageUrl || ''),
        page: 'me',
      };
      lastAccountProfile = profile;
      return profile;
    }
  } catch { /* ignore */ }
  return {
    id: session.musicid,
    name: session.nick || session.musicid,
    imageUrl: upgradeCover(session.logo || ''),
    page: 'me',
  };
}

function clearStoredSessionIfMatching(rejected) {
  const current = qqReadSession();
  // Only remove storage if the user did not sign in with a newer/different session mid-flight.
  if (current && current.musicid === rejected.musicid && current.musickey === rejected.musickey) {
    host.storage.remove(qqAuthStorageKey);
    try { host.storage.remove(qqProfileStorageKey); } catch { /* ignore */ }
    lastAccountProfile = null;
    clearMediaCaches();
  }
}

async function qqAccountFor(session, { persistProfile = true } = {}) {
  const data = await qqAuthRpc('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, session, {
    allowRefresh: false,
    timeoutMs: AUTH_FETCH_TIMEOUT_MS,
  });
  if (!data.info || typeof data.info !== 'object') throw qqAuthError('QQ Music returned no account information');
  const info = data.info;
  const profile = {
    id: session.musicid,
    name: info.nick || info.nickname || session.musicid,
    imageUrl: upgradeCover(info.headurl || info.logo || info.avatarUrl || info.avatar || ''),
    page: 'me',
  };
  if (persistProfile) {
    const current = qqReadSession();
    if (current && current.musicid === session.musicid) saveCachedProfile(profile);
  }
  return profile;
}

async function qqAccountWithTransientRetry(session) {
  try {
    return await qqAccountFor(session);
  } catch (error) {
    if (isCredentialRejection(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, ACCOUNT_RETRY_DELAY_MS));
    const latest = qqReadSession();
    if (!latest || latest.musicid !== session.musicid) throw error;
    return qqAccountFor(latest);
  }
}

export async function qqFinishSignIn(value) {
  const session = qqSession(value);
  if (!session) throw qqAuthError('QQ Music login returned an invalid credential');
  const profile = await qqAccountFor(session, { persistProfile: false });
  const prev = qqReadSession();
  host.storage.set(qqAuthStorageKey, session);
  saveCachedProfile(profile);
  if (!prev || prev.musicid !== session.musicid) clearMediaCaches();
  return profile;
}

export async function signIn() {
  const method = readSetting('loginMethod').toLowerCase();
  if (method && method !== 'qq' && method !== 'wechat' && method !== '微信') {
    throw qqAuthError('Login method must be QQ or WeChat');
  }
  const deps = {
    fetch,
    decodeQR,
    prompt: value => host.signInPrompt(value),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
  if (method === 'wechat' || method === '微信') {
    deps.randomBytes = await wechatRandom(fetch, text => host.crypto.md5(text));
    deps.fetch = wechatCookieFetch(fetch);
    return qqFinishSignIn(await wechatSignIn(deps));
  }
  return qqFinishSignIn(await qqSignIn(deps));
}

export async function account() {
  const initial = qqReadSession();
  if (!initial) return null;

  // Proactively renew locally expired QQ or WeChat sessions (coordinated via refreshInFlight
  // with concurrent startup Home/Playlists calls) before probing GetLoginUserInfo.
  let active = initial;
  let alreadyRefreshed = false;
  if (isLocallyExpired(initial) && canRefreshSession(initial)) {
    try {
      const refreshed = await refreshStoredSession(initial);
      if (!refreshed) return null;
      active = refreshed;
      alreadyRefreshed = true;
    } catch (refreshError) {
      if (isCredentialRejection(refreshError)) {
        // Refresh was rejected, but still verify the existing musickey once against
        // GetLoginUserInfo in case of local clock skew before clearing storage.
        alreadyRefreshed = true;
      } else {
        // Transient refresh failure (offline, 5xx, timeout, bootstrap error): keep stored
        // credentials and return cached local profile so MyGo Music does not drop into a
        // permanent signed-out state on startup.
        const current = qqReadSession();
        return current ? cachedProfileFor(current) : null;
      }
    }
  }

  try {
    return await qqAccountWithTransientRetry(active);
  } catch (error) {
    if (isCredentialRejection(error)) {
      let rejected = active;
      if (!alreadyRefreshed && canRefreshSession(active)) {
        try {
          const refreshed = await refreshStoredSession(active);
          if (!refreshed) return null;
          rejected = refreshed;
          return await qqAccountWithTransientRetry(refreshed);
        } catch (refreshError) {
          if (!isCredentialRejection(refreshError)) {
            const current = qqReadSession();
            return current ? cachedProfileFor(current) : null;
          }
        }
      }
      clearStoredSessionIfMatching(rejected);
      return null;
    }
    // Transient GetLoginUserInfo failure on an unrevoked stored session: preserve the
    // session and fall back to the cached profile so startup network blips never force re-login.
    const current = qqReadSession();
    return current ? cachedProfileFor(current) : null;
  }
}

export function clearMediaCaches() {
  clearRawMediaCaches();
  qqBrowse.clearCaches();
  suggestCache.clear();
  suggestInFlight.clear();
  stationSeen.clear();
  searchPages.clear();
  qrcMemo.clear();
  trackSnapshotCache.clear();
  hiresFailures = 0;
  hiresCooldownUntil = 0;
}

export function signOut() {
  host.storage.remove(qqAuthStorageKey);
  try { host.storage.remove(qqProfileStorageKey); } catch { /* ignore */ }
  try { host.storage.remove(qqRecentStorageKey); } catch { /* ignore */ }
  lastAccountProfile = null;
  clearMediaCaches();
}

function readLocalRecent(owner) {
  if (!owner) return [];
  try {
    const saved = host.storage.get(qqRecentStorageKey);
    if (saved && saved.owner === owner && Array.isArray(saved.tracks)) {
      return saved.tracks.filter(tr => tr && tr.id);
    }
  } catch { /* ignore */ }
  return [];
}

function recordLocalRecent(owner, track) {
  if (!owner || !track?.id) return;
  try {
    const existing = readLocalRecent(owner).filter(tr => tr.id !== track.id);
    const next = [track, ...existing].slice(0, RECENT_TRACK_LIMIT);
    host.storage.set(qqRecentStorageKey, { owner, tracks: next });
  } catch { /* ignore */ }
}

const hostStorageProxy = {
  get: key => (typeof host !== 'undefined' && typeof host?.storage?.get === 'function' ? host.storage.get(key) : undefined),
  set: (key, value) => (typeof host !== 'undefined' && typeof host?.storage?.set === 'function' ? host.storage.set(key, value) : undefined),
  remove: key => (typeof host !== 'undefined' && typeof host?.storage?.remove === 'function' ? host.storage.remove(key) : undefined),
};

const hostLanguage = () => (typeof host !== 'undefined' && typeof host?.language === 'function' ? host.language() : 'en');

const qqBrowse = createBrowse({
  rpc,
  rpcRaw,
  rpcBatch,
  cgi,
  trackOf,
  albumOf,
  artistOf,
  searchTracks: async query => (await search({ query, kind: 'tracks', offset: 0 })).tracks || [],
  getOwnedPlaylists: async () => (await qqLibrary.ownedPlaylists()).filter(p => p.mine),
  getSavedPlaylists: async () => qqLibrary.savedPlaylists(),
  getRecentTracks: async () => recent(),
  qqReadSession,
  activeSession: activeStoredSession,
  refreshSession: refreshStoredSession,
  knownTrack,
  storage: hostStorageProxy,
  enableHotComments: true,
  t: translate,
  language: hostLanguage,
});

export async function home() {
  const session = await activeStoredSession();
  if (!session) {
    const page = await qqBrowse.home();
    page.sections = page.sections.map((sec, idx) => ({
      ...sec,
      playlists: Array.isArray(sec.playlists) ? sec.playlists.slice(0, idx === 0 ? 30 : 12) : sec.playlists,
    }));
    return page;
  }

  const lang = hostLanguage();
  const comm = { ct: 20, cv: 13020008, qq: session.musicid, authst: session.musickey, tmeLoginType: session.loginType };
  const [dailyRaw, recCardsRes, songShelvesRes] = await Promise.all([
    qqBrowse.dailySongs().catch(err => {
      console.warn(`QQ Music daily songs: ${err.message}`);
      return [];
    }),
    rpc('music.recommend.RecommendFeed', 'get_recommend_feed', { direction: 0, page: 1, s_num: 0, v_cache: [] }, comm)
      .then(feed => {
        if (feed.retcode !== 0 || !Array.isArray(feed.v_shelf)) throw new Error('QQ Music: malformed personal recommendations');
        return feed.v_shelf.flatMap(shelf => shelf.v_niche || []).flatMap(niche => niche.v_card || []);
      })
      .catch(err => {
        console.warn(`QQ Music recommendations: ${err.message}`);
        return [];
      }),
    qqBrowse.recommendedSongShelves().catch(err => {
      console.warn(`QQ Music song shelves: ${err.message}`);
      return [];
    }),
  ]);

  const dailyRes = prioritizeDailyPicks(dailyRaw);

  // Exclude "每日30首" (subtype 510) from Recommended Playlists when the Daily Picks hero card is shown,
  // preventing the exact same 30 songs from appearing twice at the top of Home.
  const recPlaylistsRes = recommendedPlaylists(recCardsRes, { excludeDaily: dailyRes.length > 0, lang }).slice(0, 10);

  const sections = [];
  if (dailyRes.length) {
    sections.push({
      title: translate('Daily Picks'),
      pageTitle: translate('Daily Song Picks'),
      subtitle: translate('Picked for your taste'),
      tracks: dailyRes,
    });
  }
  const pushRecommendedPlaylists = () => {
    if (recPlaylistsRes.length) {
      sections.push({
        title: translate('Recommended for You'),
        playlists: recPlaylistsRes,
        morePage: 'square',
      });
    }
  };
  // When Daily Picks is empty, place Recommended for You first so song shelves stay at s >= 1
  // (MyGo Music renders Home sections[0] with tracks as the Daily Picks hero card instead of track rows).
  if (!dailyRes.length) pushRecommendedPlaylists();
  // Render top 3 personalized song shelves as native track-row sections (6 tracks each + See All).
  if (songShelvesRes.length) {
    for (const shelf of songShelvesRes.slice(0, 3)) {
      sections.push({
        title: shelf.title,
        tracks: shelf.tracks.slice(0, 6),
        morePage: `shelf:${shelf.key}`,
      });
    }
  }
  if (dailyRes.length) pushRecommendedPlaylists();
  if (!sections.length) {
    const fallback = await qqBrowse.featuredPlaylists(30).catch(() => []);
    sections.push({
      title: translate('Featured Playlists'),
      playlists: fallback.slice(0, 30),
      morePage: 'square',
    });
  }
  return { title: translate('QQ Music'), sections };
}

export async function browse(args) {
  return qqBrowse.browse(args, lastAccountProfile || cachedProfileFor(qqReadSession()));
}

export const comments = qqBrowse.comments;
export const likeComment = qqBrowse.likeComment;

function randomDigits(len = 18) {
  let out = String(Math.floor(Math.random() * 9) + 1);
  while (out.length < len) out += String(Math.floor(Math.random() * 10));
  return out;
}

const playHistoryGuid = randomDigits(18);

export async function recent() {
  const session = await activeStoredSession();
  if (!session) return [];
  const owner = session.musicid;
  const localTracks = readLocalRecent(owner);
  let cloudTracks = [];
  const fetchCloud = s => rpcRaw(
    'music.musicasset.PlayRecentlyRead',
    'GetPlayRecentlyInfo',
    { requestCnt: RECENT_TRACK_LIMIT, type: 2, updateTime: 0, lastTime: 0 },
    { format: 'json', ct: 20, cv: 2276, platform: 'wk_v17', uin: s.musicid, guid: playHistoryGuid },
    { 'User-Agent': MOBILE_UA, Cookie: `uin=o${s.musicid}; qm_keyst=${s.musickey}; qqmusic_key=${s.musickey}` },
  );
  try {
    let data;
    try {
      data = await fetchCloud(session);
    } catch (error) {
      if (isCredentialRejection(error) && canRefreshSession(session)) {
        const refreshed = await refreshStoredSession(session).catch(() => null);
        if (refreshed) data = await fetchCloud(refreshed);
        else throw error;
      } else {
        throw error;
      }
    }
    const rawList = Array.isArray(data?.songList)
      ? data.songList
      : (Array.isArray(data?.data?.songList) ? data.data.songList : []);
    cloudTracks = rawList
      .map(entry => {
        if (entry && typeof entry === 'object') {
          if (entry.track && typeof entry.track === 'object') return trackOf(entry.track);
          if (entry.songInfo && typeof entry.songInfo === 'object') return trackOf(entry.songInfo);
          if (entry.song && typeof entry.song === 'object') return trackOf(entry.song);
        }
        return trackOf(entry);
      })
      .filter(tr => tr.id);
  } catch {
    // Cloud PlayRecentlyRead may be restricted on some accounts; fall back smoothly to local history.
  }

  const merged = [];
  const seen = new Set();
  for (const tr of [...cloudTracks, ...localTracks]) {
    if (tr?.id && !seen.has(tr.id)) {
      seen.add(tr.id);
      merged.push(tr);
      if (merged.length >= RECENT_TRACK_LIMIT) break;
    }
  }
  return merged;
}

export async function played({ id }) {
  let session = await activeStoredSession();
  if (!session || !id) return;
  let snapshot = trackSnapshotCache.get(id) || null;
  let songId = knownTrack(id)?.songId;
  if (!songId) {
    let detail;
    try {
      detail = await rpc('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_type: 0, song_mid: id, song_id: '0' });
    } catch {
      if (snapshot) recordLocalRecent(session.musicid, snapshot);
      return;
    }
    const t = detail.track_info;
    if (!t || (t.mid || t.songmid) !== id) return;
    snapshot = trackOf(t);
    songId = Number(t.id ?? t.songid ?? t.songId);
    const latest = qqReadSession();
    if (!latest || latest.musicid !== session.musicid) return;
    session = latest;
  }
  if (snapshot) recordLocalRecent(session.musicid, snapshot);
  if (!Number.isSafeInteger(songId) || songId <= 0) return;
  const ts = Math.floor(Date.now() / 1000);
  const sendReport = async (module, method, param) => {
    const invoke = s => rpcRaw(
      module,
      method,
      param,
      { format: 'json', ct: 20, cv: 2276, platform: 'wk_v17', uin: s.musicid, guid: playHistoryGuid },
      { 'User-Agent': MOBILE_UA, Cookie: `uin=o${s.musicid}; qm_keyst=${s.musickey}; qqmusic_key=${s.musickey}` },
    );
    try {
      return await invoke(session);
    } catch (error) {
      if (isCredentialRejection(error) && canRefreshSession(session)) {
        const refreshed = await refreshStoredSession(session).catch(() => null);
        if (refreshed) return invoke(refreshed);
      }
      return null;
    }
  };
  await Promise.all([
    sendReport('music.musicasset.PlayRecentlyWrite', 'ReportPlayRecentlyInfo', {
      data: [{ id: String(songId), lastTime: ts, listenCnt: 1, type: 2 }],
    }).catch(() => null),
    sendReport('music.richFlag.listening', 'ListeningMusicReport', { songId, songType: 0 }).catch(() => null),
  ]);
}

// Authenticated RPC and CGI must send the Cookie for the supplied session.
export function createLibrary({
  qqAuthRpc,
  qqReadSession,
  qqAuthCgi,
  cgi,
  trackOf,
  dissInfoPlaylist,
  fetch: fetchProfile = globalThis.fetch,
}) {
  async function account(optional = false) {
    const s = await qqReadSession();
    if (!s || !/^\d+$/.test(String(s.musicid || '')) || !s.musickey || !s.loginType) {
      if (optional) return null;
      const error = new Error('QQ Music login required');
      error.code = 'signIn';
      throw error;
    }
    return s;
  }
  const call = (s, module, method, param) => qqAuthRpc(module, method, param, s);
  function idNumber(value, what) {
    const n = Number(value);
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid ${what}`);
    return n;
  }
  function mid(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(value)) throw new Error('Invalid song MID');
    return value;
  }
  function array(value, name) {
    if (!Array.isArray(value)) throw new Error(`QQ Music missing ${name}`);
    return value;
  }
  function checked(data) {
    if (!data || ['code', 'subcode'].some(k => data[k] != null && Number(data[k]) !== 0)) throw new Error('QQ Music rejected request');
    return data;
  }
  const hasMore = p => p.hasmore === true || Number(p.hasmore) === 1;
  // QQ no longer returns dirType in GetPlaylistByUin; a missing value means an ordinary playlist.
  const editable = p => Number(p.dirId) > 0 && Number(p.dirId) < 200 && Number(p.dirType ?? 0) === 0;
  const isLikedDir = p => Number(p.dirId) === 201;
  const asPlaylist = (p, mine = false, fixed = false) => {
    const owner = p.host_nick || p.nickname || p.nick || p.creator?.nick || p.creator?.nickname || p.creator?.name || '';
    return {
      id: String(p.tid || p.dissid || p.id || ''),
      name: p.dirName || p.title || p.dissname || p.name || '',
      imageUrl: upgradeCover(p.bigpicUrl || p.picUrl || p.picurl || p.coverUrl || p.logo || p.albumPicUrl || ''),
      description: cleanDescription(p.desc || ''),
      ...(owner ? { owner } : {}),
      trackCount: Number(p.total_song_num ?? p.songNum ?? p.songnum ?? p.song_cnt ?? 0) || 0,
      mine,
      ...(fixed ? { fixed: true } : {}),
    };
  };
  const owned = async s => array((await call(s, 'music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: s.musicid })).v_playlist, 'playlists');
  async function encrypted(s) {
    if (typeof s.encryptUin === 'string' && s.encryptUin) return s.encryptUin;
    const query = new URLSearchParams({ ct: '20', cv: '4747474', cid: '205360838', userid: s.musicid, format: 'json' });
    const response = await fetchProfile(`https://c6.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?${query}`, {
      headers: { Referer: 'https://y.qq.com/', 'User-Agent': WEB_UA },
    });
    if (!response.ok) throw new Error(`QQ Music profile HTTP ${response.status}`);
    const body = await response.json();
    if (!body || body.code !== 0 || body.subcode || typeof body.data?.creator?.encrypt_uin !== 'string' || !body.data.creator.encrypt_uin) {
      throw new Error('QQ Music profile missing encryptUin');
    }
    return body.data.creator.encrypt_uin;
  }
  async function ordinary(s, id) {
    const n = idNumber(id, 'playlist ID');
    const matches = (await owned(s)).filter(p => String(p.tid) === String(n));
    const p = matches[0];
    if (matches.length !== 1 || !Number.isInteger(Number(p.dirId)) || !editable(p) || (p.uin && String(p.uin) !== String(s.musicid))) {
      throw new Error('Only owned ordinary playlists can be edited');
    }
    return { id: n, dir: Number(p.dirId), entry: p };
  }
  async function write(s, module, method, param) {
    const data = await call(s, module, method, param);
    if (!data || data.retCode !== 0 || !data.result || typeof data.result !== 'object') throw new Error(`QQ Music did not confirm ${method}`);
    return data.result;
  }
  function confirm(result, p) {
    if (Number(result.tid) !== p.id || Number(result.dirId) !== p.dir) throw new Error('QQ Music returned inconsistent playlist identity');
  }
  async function songID(s, id) {
    mid(id);
    const cached = knownTrack(id);
    if (cached?.songId) return cached.songId;
    const data = await call(s, 'music.pf_song_detail_svr', 'get_song_detail_yqq', { song_type: 0, song_mid: id, song_id: '0' });
    const t = data?.track_info;
    if (!t || (t.mid || t.songmid) !== id) throw new Error('QQ Music song identity mismatch');
    rememberTrackRaw(t);
    return idNumber(t.id || t.songid, 'song ID');
  }
  async function status(s, ids) {
    if (!Array.isArray(ids)) throw new Error('Invalid song IDs');
    ids.forEach(mid);
    if (!ids.length) return {};
    const data = await call(s, 'music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: ids });
    const result = {};
    for (const id of ids) {
      if (typeof data?.m_fan?.[id] !== 'boolean') throw new Error('QQ Music missing liked status');
      result[id] = data.m_fan[id];
    }
    return result;
  }
  // Songs uploaded from local files have no MID and cannot be streamed.
  const playable = items => array(items, 'song list').map(trackOf).filter(track => track.id);
  async function allSongs(s, disstid, dirid, euin, start = 0) {
    const size = 1000;
    const fetchPage = async begin => checked(await call(s, 'music.srfDissInfo.DissInfo', 'CgiGetDiss', {
      disstid, dirid, tag: true, song_begin: begin, song_num: size, userinfo: true, orderlist: true, ...(euin ? { enc_host_uin: euin } : {}),
    }));

    const result = [];
    const seen = new Set();
    const appendPage = page => {
      const tracks = playable(page.songlist);
      for (const track of tracks) {
        if (!seen.has(track.id)) {
          seen.add(track.id);
          result.push(track);
        }
      }
      return page.songlist.length;
    };

    const first = await fetchPage(start);
    const firstRawCount = appendPage(first);
    if (!hasMore(first)) return { first, tracks: result };
    if (!firstRawCount) throw new Error('QQ Music song list incomplete');

    let nextBegin = start + size;
    const total = Number(first.total_song_num) || 0;
    let stepByRaw = false;

    // Concurrent 4-worker prefetch for large playlists (matching Lilt's playlist_paging.go).
    if (firstRawCount >= size && total > start + size) {
      const maxRemaining = Math.min(Math.ceil((total - start) / size) - 1, 99);
      const offsets = [];
      for (let i = 1; i <= maxRemaining; i++) offsets.push(start + i * size);
      const pages = new Array(offsets.length);
      let cursor = 0;
      let stopAt = offsets.length;
      const worker = async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= stopAt) return;
          try {
            const page = await fetchPage(offsets[idx]);
            pages[idx] = { page };
            const rawLen = Array.isArray(page.songlist) ? page.songlist.length : 0;
            if (!hasMore(page) || rawLen < size) stopAt = Math.min(stopAt, idx + 1);
          } catch (err) {
            pages[idx] = { err };
            stopAt = Math.min(stopAt, idx + 1);
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, offsets.length) }, worker));
      for (let i = 0; i < stopAt; i++) {
        const entry = pages[i];
        if (!entry) break;
        if (entry.err) throw entry.err;
        const rawLen = appendPage(entry.page);
        if (!hasMore(entry.page)) return { first, tracks: result };
        if (!rawLen) throw new Error('QQ Music song list incomplete');
        nextBegin = offsets[i] + rawLen;
        if (rawLen < size) {
          stepByRaw = true;
          break;
        }
      }
    }

    for (let begin = nextBegin, fetched = 0; begin < start + 100000 && fetched < 100; fetched++) {
      const page = await fetchPage(begin);
      const rawLen = appendPage(page);
      if (!hasMore(page)) return { first, tracks: result };
      if (!rawLen) break;
      if (firstRawCount >= size && rawLen < size) stepByRaw = true;
      begin += stepByRaw ? rawLen : size;
    }
    throw new Error('QQ Music song list incomplete');
  }
  function validName(name) {
    if (typeof name !== 'string' || !name.trim() || [...name].length > 20 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
      throw new Error('Invalid playlist name');
    }
  }
  function mapOwnedPlaylists(rawOwned) {
    // Place Liked Songs (dirId 201) at the top of My Playlists as a fixed playlist (matching Lilt).
    const likedLists = [];
    const otherOwn = [];
    for (const p of rawOwned) {
      if (isLikedDir(p)) {
        const mapped = asPlaylist(p, true, true);
        if (mapped.id) likedLists.push(mapped);
      } else {
        const mapped = asPlaylist(p, editable(p), false);
        if (mapped.id) otherOwn.push(mapped);
      }
    }
    return [...likedLists, ...otherOwn];
  }
  async function ownedPlaylists() {
    const s = await account(true);
    if (!s) return [];
    return mapOwnedPlaylists(await owned(s));
  }
  async function savedPlaylists() {
    const s = await account(true);
    if (!s) return [];
    const euin = await encrypted(s);
    const saved = [];
    const seen = new Set();
    for (let offset = 0; offset < 10000;) {
      const page = await call(s, 'music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset, size: 100 });
      const items = array(page.v_list, 'favorite playlists');
      let fresh = 0;
      for (const item of items) {
        const p = asPlaylist(item);
        if (p.id && !seen.has(p.id)) { seen.add(p.id); saved.push({ ...p, saved: true }); fresh++; }
      }
      if (!hasMore(page)) return saved;
      if (!items.length || !fresh) throw new Error('QQ Music favorite playlists incomplete');
      offset += items.length;
    }
    throw new Error('QQ Music favorite playlists incomplete');
  }
  async function playlists() {
    const s = await account(true);
    if (!s) return [];
    const euin = await encrypted(s);
    const own = mapOwnedPlaylists(await owned(s));
    const saved = [];
    const seen = new Set();
    for (let offset = 0; offset < 10000;) {
      const page = await call(s, 'music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset, size: 100 });
      const items = array(page.v_list, 'favorite playlists');
      let fresh = 0;
      for (const item of items) {
        const p = asPlaylist(item);
        if (p.id && !seen.has(p.id)) { seen.add(p.id); saved.push({ ...p, saved: true }); fresh++; }
      }
      if (!hasMore(page)) return [...own, ...saved];
      if (!items.length || !fresh) throw new Error('QQ Music favorite playlists incomplete');
      offset += items.length;
    }
    throw new Error('QQ Music favorite playlists incomplete');
  }
  async function liked({ offset = 0 } = {}) {
    const s = await account();
    const euin = await encrypted(s);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset');
    return { tracks: (await allSongs(s, 0, 201, euin, offset)).tracks, more: false };
  }
  async function playlist({ id }) {
    const pid = idNumber(id, 'playlist ID');
    const s = await account();
    const entry = (await owned(s)).find(p => String(p.tid) === String(pid));
    const likedDir = Boolean(entry && isLikedDir(entry));
    let result;
    try {
      const euin = await encrypted(s);
      let loaded;
      try {
        loaded = await allSongs(s, pid, 0, euin);
      } catch (err) {
        if (!likedDir) throw err;
        loaded = await allSongs(s, 0, 201, euin);
      }
      const { first, tracks } = loaded;
      result = {
        ...asPlaylist(
          {
            ...(entry || {}),
            ...(first.dirinfo || {}),
            tid: pid,
            ...(first.total_song_num != null ? { total_song_num: first.total_song_num } : {}),
          },
          likedDir || (!!entry && editable(entry)),
          likedDir,
        ),
        tracks,
      };
    } catch (error) {
      if (entry) throw error;
      if (typeof dissInfoPlaylist === 'function') {
        try {
          result = await dissInfoPlaylist(String(pid));
        } catch { /* Fall through to legacy public CGI. */ }
      }
      if (!result) {
        const body = await cgi('/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg', {
          disstid: pid, type: 1, json: 1, utf8: 1, onlysong: 0, new_format: 1,
        });
        const info = array(body.cdlist, 'playlist')[0];
        if (!info) throw new Error('QQ Music playlist unavailable');
        result = { ...asPlaylist({ ...info, tid: pid }), tracks: playable(info.songlist) };
      }
    }
    if (!entry) {
      try {
        const fav = await call(s, 'music.musicasset.PlaylistFavRead', 'IsPlaylistFan', { v_tid: [pid] });
        if (typeof fav?.m_fan?.[String(pid)] === 'boolean') result.saved = fav.m_fan[String(pid)];
      } catch { /* Optional favorite state probe. */ }
    }
    return result;
  }
  async function savePlaylist({ id, on }) {
    const s = await account();
    const pid = idNumber(id, 'playlist ID');
    if (typeof on !== 'boolean') throw new Error('Invalid playlist saved state');
    const method = on ? 'FavPlaylist' : 'CancelFavPlaylist';
    const data = await call(s, 'music.musicasset.PlaylistFavWrite', method, { uin: s.musicid, v_playlistId: [pid] });
    if (!data || data.result !== 0 || !Array.isArray(data.v_failedPlaylistId) || data.v_failedPlaylistId.length) {
      throw new Error('QQ Music did not confirm playlist favorite change');
    }
  }
  async function isLiked({ ids }) {
    if (!Array.isArray(ids)) throw new Error('Invalid song IDs');
    const s = await account(true);
    if (!s) return Object.fromEntries(ids.map(id => [id, false]));
    return status(s, ids);
  }
  async function like({ id, on }) {
    const s = await account();
    mid(id);
    if (typeof on !== 'boolean') throw new Error('Invalid liked state');
    if ((await status(s, [id]))[id] === on) return;
    const numeric = await songID(s, id);
    await write(s, 'music.musicasset.PlaylistDetailWrite', on ? 'AddSonglist' : 'DelSonglist', {
      dirId: 201, v_songInfo: [{ songId: numeric, songType: 0 }],
    });
    if ((await status(s, [id]))[id] !== on) throw new Error('QQ Music did not confirm liked state');
  }
  async function createPlaylist({ name }) {
    const s = await account();
    validName(name);
    const result = await write(s, 'music.musicasset.PlaylistBaseWrite', 'AddPlaylist', { dirName: name });
    const p = await ordinary(s, idNumber(result.tid, 'playlist ID'));
    if (p.dir !== Number(result.dirId)) throw new Error('QQ Music returned inconsistent new playlist');
    return asPlaylist(p.entry, true);
  }
  async function renamePlaylist({ id, name }) {
    const s = await account();
    validName(name);
    const p = await ordinary(s, id);
    const read = async () => {
      const data = checked(await call(s, 'music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
        dirid: p.dir, optype: 3, tag: 1, userinfo: 0, pic_dpi: 300,
      }));
      const info = data.dirinfo;
      if (!info || Number(info.dirid) !== p.dir || ['title', 'desc', 'picurl', 'picurl2'].some(k => typeof info[k] !== 'string') || !Array.isArray(info.tag) || info.tag.length > 3 || ![1, 2].includes(Number(info.dir_show)) || info.picurl2) {
        throw new Error('QQ Music playlist settings incomplete');
      }
      return info;
    };
    const before = await read();
    const tags = before.tag.map(t => idNumber(t.id, 'tag ID'));
    const result = await write(s, 'music.musicasset.PlaylistBaseWrite', 'EditPlaylist', {
      dirId: p.dir, mask: 95, dirNewName: name, dirNewDesc: before.desc,
      dirNewPicUrl: before.picurl, dirNewPicUrl2: '', dirNewtaglist: tags.join(','), dirShow: Number(before.dir_show),
    });
    confirm(result, p);
    const after = await read();
    if (after.title !== name || after.desc !== before.desc || after.picurl !== before.picurl || Number(after.dir_show) !== Number(before.dir_show)) {
      throw new Error('QQ Music did not confirm playlist settings');
    }
  }
  async function deletePlaylist({ id }) {
    const s = await account();
    const p = await ordinary(s, id);
    const result = await write(s, 'music.musicasset.PlaylistBaseWrite', 'DelPlaylist', { dirId: p.dir });
    confirm(result, p);
    if (Number(result.updateTime) !== 0 || (await owned(s)).some(x => String(x.tid) === String(p.id) || Number(x.dirId) === p.dir)) {
      throw new Error('QQ Music did not confirm playlist deletion');
    }
  }
  async function editSongs({ id, trackIds }, add) {
    const s = await account();
    if (!Array.isArray(trackIds) || !trackIds.length || trackIds.length > 100) throw new Error('Select 1-100 songs');
    trackIds.forEach(mid);
    const p = await ordinary(s, id);
    const songIds = await Promise.all(trackIds.map(song => songID(s, song)));
    const result = await write(s, 'music.musicasset.PlaylistDetailWrite', add ? 'AddSonglist' : 'DelSonglist', {
      dirId: p.dir, v_songInfo: songIds.map(songId => ({ songId, songType: 0 })),
    });
    confirm(result, p);
  }
  async function savedAlbums({ offset = 0 } = {}) {
    const s = await account();
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset');
    if (typeof qqAuthCgi !== 'function') throw new Error('Authenticated QQ Music CGI is required');
    const body = checked(await qqAuthCgi('/fav/fcgi-bin/fcg_get_profile_order_asset.fcg', {
      ct: 20, cid: 205360956, userid: s.musicid, reqtype: 2, sin: offset, ein: offset + 19,
    }, s));
    const data = body.data;
    if (!data || !Number.isSafeInteger(data.totalalbum) || data.totalalbum < 0) throw new Error('QQ Music missing saved album total');
    const entries = array(data.albumlist, 'saved albums');
    if (!entries.length && offset < data.totalalbum) throw new Error('QQ Music saved albums incomplete');
    const albums = entries.map(a => {
      if (!a || typeof a !== 'object') throw new Error('QQ Music invalid saved album');
      const id = a.albummid || a.album_mid || a.albumMid || a.albumMID || a.mid;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(id)) throw new Error('QQ Music missing album MID');
      const singers = a.singers || a.singer;
      const artists = Array.isArray(singers) ? singers.map(x => ({ id: String(x.mid || x.singermid || ''), name: x.name || x.singername || '' })) : [];
      if (!artists.length && (a.singerName || a.singername || a.singer_name)) {
        artists.push({ id: String(a.singermid || a.singerMid || a.singer_mid || ''), name: a.singerName || a.singername || a.singer_name });
      }
      return {
        id,
        name: a.albumname || a.album_name || a.albumName || a.name || a.title || '',
        imageUrl: upgradeCover(a.picurl || a.picUrl || a.albumPicUrl || albumCover(id)),
        artists,
        released: releaseDate(a.release_time || a.publishDate || a.pubtime),
      };
    });
    return { albums, more: offset + albums.length < data.totalalbum };
  }
  async function saveAlbum({ id, on }) {
    const s = await account();
    if (typeof id !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(id)) throw new Error('Invalid album MID');
    if (typeof on !== 'boolean') throw new Error('Invalid album saved state');
    const numericOwner = Number(s.musicid);
    if (!/[1-9]/.test(s.musicid)) throw new Error('Invalid account ID');
    const owner = Number.isSafeInteger(numericOwner) ? numericOwner : s.musicid;
    const read = async () => {
      const data = await call(s, 'music.musicasset.AlbumFavRead', 'IsAlbumFan', { uin: owner, v_albumMid: [id] });
      if (typeof data?.m_fan?.[id] !== 'boolean') throw new Error('QQ Music missing album saved status');
      return data.m_fan[id];
    };
    if (await read() === on) return;
    const data = await call(s, 'music.musicasset.AlbumFavWrite', on ? 'FavAlbum' : 'CancelFavAlbum', { uin: s.musicid, v_albumMid: [id] });
    if (!data || data.result !== 0 || !Array.isArray(data.v_failedAlbumId) || !Array.isArray(data.v_failedAlbumMid) || data.v_failedAlbumId.length || data.v_failedAlbumMid.length) {
      throw new Error('QQ Music did not confirm album change');
    }
    if (await read() !== on) throw new Error('QQ Music did not confirm album saved state');
  }
  return {
    ownedPlaylists,
    savedPlaylists,
    playlists,
    playlist,
    savePlaylist,
    liked,
    isLiked,
    like,
    savedAlbums,
    saveAlbum,
    createPlaylist,
    renamePlaylist,
    deletePlaylist,
    addToPlaylist: args => editSongs(args, true),
    removeFromPlaylist: args => editSongs(args, false),
  };
}

const qqLibrary = createLibrary({
  qqAuthRpc,
  qqReadSession: activeStoredSession,
  qqAuthCgi: cgi,
  cgi,
  trackOf,
  dissInfoPlaylist: qqBrowse.dissInfoPlaylist,
});

export const playlists = qqLibrary.playlists;
export const savePlaylist = qqLibrary.savePlaylist;
export const liked = qqLibrary.liked;
export const isLiked = qqLibrary.isLiked;
export const like = qqLibrary.like;
export const savedAlbums = qqLibrary.savedAlbums;
export const saveAlbum = qqLibrary.saveAlbum;
export const createPlaylist = qqLibrary.createPlaylist;
export const renamePlaylist = qqLibrary.renamePlaylist;
export const deletePlaylist = qqLibrary.deletePlaylist;
export const addToPlaylist = qqLibrary.addToPlaylist;
export const removeFromPlaylist = qqLibrary.removeFromPlaylist;

export async function playlist({ id }) {
  const key = String(id);
  if (key.startsWith('chart:') || key.startsWith('shelf:') || !qqReadSession()) return qqBrowse.playlist({ id });
  return qqLibrary.playlist({ id });
}
