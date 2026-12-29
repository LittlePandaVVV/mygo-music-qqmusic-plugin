// Track metadata LRU registry, lyrics LRU cache, CDN domain selection and
// Hi-Res FLAC stream header inspection, ported from Lilt's internal/qqmusic.

export const MOBILE_UA = 'QQMusic 14090008(android 10)';
export const PREFERRED_STREAM_DOMAIN = 'http://sjy6.stream.qqmusic.qq.com/';
export const FALLBACK_STREAM_DOMAIN = 'http://dl.stream.qqmusic.qq.com/';

const TRACK_CACHE_LIMIT = 2000;
const LYRICS_CACHE_LIMIT = 64;
const CDN_CACHE_TTL_MS = 15 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2500;
const LOUDNESS_STORAGE_KEY = 'qqmusic.loudness.v1';
const LOUDNESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOUDNESS_MAX_ENTRIES = 1000;

class LRUCache {
  constructor(limit) {
    this.limit = limit;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.limit) this.map.delete(this.map.keys().next().value);
    this.map.set(key, value);
  }
  clear() {
    this.map.clear();
  }
}

const trackCache = new LRUCache(TRACK_CACHE_LIMIT);
const lyricsCache = new LRUCache(LYRICS_CACHE_LIMIT);
let cdnCache = { mode: '', domain: '', expiresAt: 0 };

// Persistent 30-day ReplayGain loudness cache (mirrors Lilt's internal/qqmusic/loudness.go).
const loudnessMap = new Map();
let loudnessLoaded = false;

function readStorage(key) {
  try {
    return typeof host !== 'undefined' && host?.storage?.get ? host.storage.get(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof host !== 'undefined' && host?.storage?.set) host.storage.set(key, value);
  } catch {
    // Storage persistence is best-effort.
  }
}

function ensureLoudnessLoaded(nowMs = Date.now()) {
  if (loudnessLoaded) return;
  loudnessLoaded = true;
  const saved = readStorage(LOUDNESS_STORAGE_KEY);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
  for (const [mid, entry] of Object.entries(saved)) {
    if (!mid || !Array.isArray(entry) || entry.length < 3) continue;
    const gain = Number(entry[0]);
    const peak = Number(entry[1]);
    const atMs = Number(entry[2]) * 1000;
    if (!Number.isFinite(gain) || !Number.isFinite(peak) || peak < 0 || !Number.isFinite(atMs)) continue;
    if (nowMs - atMs >= LOUDNESS_TTL_MS) continue;
    loudnessMap.set(mid, { gain, peak, atMs });
  }
}

function persistLoudness(nowMs = Date.now()) {
  for (const [mid, entry] of loudnessMap) {
    if (nowMs - entry.atMs >= LOUDNESS_TTL_MS || entry.peak < 0) loudnessMap.delete(mid);
  }
  if (loudnessMap.size > LOUDNESS_MAX_ENTRIES) {
    const ordered = [...loudnessMap.entries()].sort((a, b) => a[1].atMs - b[1].atMs);
    const excess = loudnessMap.size - LOUDNESS_MAX_ENTRIES;
    for (let i = 0; i < excess; i++) loudnessMap.delete(ordered[i][0]);
  }
  const out = {};
  for (const [mid, entry] of loudnessMap) {
    out[mid] = [entry.gain, entry.peak, Math.floor(entry.atMs / 1000)];
  }
  writeStorage(LOUDNESS_STORAGE_KEY, out);
}

export function getLoudness(mid, nowMs = Date.now()) {
  if (!mid) return null;
  ensureLoudnessLoaded(nowMs);
  const entry = loudnessMap.get(mid);
  if (!entry) return null;
  if (nowMs - entry.atMs >= LOUDNESS_TTL_MS || entry.peak < 0) {
    loudnessMap.delete(mid);
    return null;
  }
  return { gain: entry.gain, peak: entry.peak };
}

export function rememberLoudness(mid, gain, peak, nowMs = Date.now()) {
  if (!mid || gain == null || gain === '' || peak == null || peak === '') return;
  const g = Number(gain);
  const p = Number(peak);
  if (!Number.isFinite(g) || !Number.isFinite(p) || p < 0) return;
  ensureLoudnessLoaded(nowMs);
  const prev = loudnessMap.get(mid);
  const changed = !prev || prev.gain !== g || prev.peak !== p || (nowMs - prev.atMs) > 24 * 60 * 60 * 1000;
  loudnessMap.set(mid, { gain: g, peak: p, atMs: nowMs });
  if (changed) persistLoudness(nowMs);
}

function toOptionalSize(value) {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function rememberTrackRaw(raw, { fromDetail = false } = {}) {
  if (!raw || typeof raw !== 'object') return;
  const t = raw.musicData || raw.songInfo || raw.track_info || raw;
  const mid = String(t.mid || t.songmid || t.songMid || '').trim();
  if (!mid) return;
  const prev = trackCache.get(mid) || {};
  const songIdRaw = Number(t.id ?? t.songid ?? t.songId);
  const songId = Number.isSafeInteger(songIdRaw) && songIdRaw > 0 ? songIdRaw : prev.songId;
  const file = t.file && typeof t.file === 'object' ? t.file : null;
  const mediaMid = String(file?.media_mid || t.strMediaMid || t.media_mid || '').trim() || prev.mediaMid || '';
  const size128 = toOptionalSize(file?.size_128mp3 ?? t.size128) ?? prev.size128;
  const size320 = toOptionalSize(file?.size_320mp3 ?? t.size320) ?? prev.size320;
  const sizeFlac = toOptionalSize(file?.size_flac ?? t.sizeflac) ?? prev.sizeFlac;
  const sizeHires = toOptionalSize(file?.size_hires ?? t.sizehires) ?? prev.sizeHires;
  const vol = t.volume && typeof t.volume === 'object' ? t.volume : null;
  const rawGain = vol && vol.gain != null && vol.gain !== '' ? Number(vol.gain) : NaN;
  const rawPeak = vol && vol.peak != null && vol.peak !== '' ? Number(vol.peak) : NaN;
  const hasRawVol = Boolean(Number.isFinite(rawGain) && Number.isFinite(rawPeak) && rawPeak >= 0 && (fromDetail || rawPeak > 0 || rawGain !== 0));
  let gain = prev.gain;
  let peak = prev.peak;
  let hasLoudness = Boolean(prev.hasLoudness);
  if (hasRawVol) {
    gain = rawGain;
    peak = rawPeak;
    hasLoudness = true;
    rememberLoudness(mid, gain, peak);
  } else if (fromDetail) {
    // A valid detail response with no volume field means QQ has no measurement (0 dB);
    // cache unity gain so subsequent plays do not repeat the detail query.
    gain = 0;
    peak = 0;
    hasLoudness = true;
    rememberLoudness(mid, 0, 0);
  } else if (!hasLoudness) {
    const stored = getLoudness(mid);
    if (stored) {
      gain = stored.gain;
      peak = stored.peak;
      hasLoudness = true;
    }
  }
  const hasAnySize = size128 !== undefined || size320 !== undefined || sizeFlac !== undefined || sizeHires !== undefined;
  const hasFileMeta = Boolean(prev.hasFileMeta || (file && mediaMid && hasAnySize));
  trackCache.set(mid, { mid, songId, mediaMid, size128, size320, sizeFlac, sizeHires, gain, peak, hasLoudness, hasFileMeta });
}

export function knownTrack(mid) {
  const cached = trackCache.get(mid);
  if (cached) {
    if (!cached.hasLoudness) {
      const stored = getLoudness(mid);
      if (stored) {
        cached.gain = stored.gain;
        cached.peak = stored.peak;
        cached.hasLoudness = true;
      }
    }
    return cached;
  }
  return null;
}

export function getCachedLyrics(mid) {
  return lyricsCache.get(mid) || null;
}

export function setCachedLyrics(mid, value) {
  if (mid && value) lyricsCache.set(mid, value);
}

export function clearMediaCaches() {
  trackCache.clear();
  lyricsCache.clear();
  cdnCache = { mode: '', domain: '', expiresAt: 0 };
  loudnessMap.clear();
  loudnessLoaded = false;
}

export function validStreamDomain(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let url;
  try { url = new URL(raw); } catch { return false; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return host === 'qqmusic.qq.com' || host.endsWith('.qqmusic.qq.com') || host.endsWith('.qq.com');
}

function isWebSocketStyleHost(raw) {
  return /^https?:\/\/ws/i.test(raw);
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = PROBE_TIMEOUT_MS) {
  if (typeof AbortController !== 'function') return fetchImpl(url, init);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function probeStreamDomain(domain, purl, fetchImpl = globalThis.fetch) {
  if (!validStreamDomain(domain) || typeof purl !== 'string' || !purl) return false;
  let target;
  try {
    target = new URL(purl, domain).href;
  } catch {
    return false;
  }
  if (!validStreamDomain(target)) return false;
  try {
    const res = await fetchWithTimeout(fetchImpl, target, {
      method: 'GET',
      headers: { Range: 'bytes=0-0', 'User-Agent': MOBILE_UA },
    });
    if (res && res.body && typeof res.body.cancel === 'function') {
      try { await res.body.cancel(); } catch { /* ignore */ }
    }
    return Boolean(res && (res.status === 200 || res.status === 206));
  } catch {
    return false;
  }
}

export async function selectStreamDomain({ sip = [], guid, purl, mode = '', rpc, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const normalizedMode = String(mode || '').trim().toLowerCase();
  const cleanSip = Array.isArray(sip) ? sip.filter(validStreamDomain) : [];
  const preferredSip = cleanSip.find(url => !isWebSocketStyleHost(url));

  // Direct sjy6 preference if requested.
  if (normalizedMode === 'sjy6') {
    if (await probeStreamDomain(PREFERRED_STREAM_DOMAIN, purl, fetchImpl)) return PREFERRED_STREAM_DOMAIN;
  }

  // Dispatch mode: prefer ISP-local CDN from GetCdnDispatch, cached for 15 minutes.
  if (normalizedMode === 'dispatch') {
    if (cdnCache.mode === 'dispatch' && cdnCache.domain && cdnCache.expiresAt > now()) {
      return cdnCache.domain;
    }
    const dispatched = await dispatchStreamDomain({ guid, purl, rpc, fetchImpl });
    if (dispatched) {
      cdnCache = { mode: 'dispatch', domain: dispatched, expiresAt: now() + CDN_CACHE_TTL_MS };
      return dispatched;
    }
  }

  // Default auto mode: use non-ws SIP directly when available (fast path, zero extra RTT).
  if (preferredSip) return preferredSip;

  // When SIP is empty or only contains ws hosts, use cached probed domain or probe sjy6 -> GetCdnDispatch.
  if (cdnCache.mode === 'auto' && cdnCache.domain && cdnCache.expiresAt > now()) {
    return cdnCache.domain;
  }

  if (await probeStreamDomain(PREFERRED_STREAM_DOMAIN, purl, fetchImpl)) {
    cdnCache = { mode: 'auto', domain: PREFERRED_STREAM_DOMAIN, expiresAt: now() + CDN_CACHE_TTL_MS };
    return PREFERRED_STREAM_DOMAIN;
  }

  const dispatched = await dispatchStreamDomain({ guid, purl, rpc, fetchImpl });
  if (dispatched) {
    cdnCache = { mode: 'auto', domain: dispatched, expiresAt: now() + CDN_CACHE_TTL_MS };
    return dispatched;
  }

  if (cleanSip.length) return cleanSip[0];
  return FALLBACK_STREAM_DOMAIN;
}

async function dispatchStreamDomain({ guid, purl, rpc, fetchImpl }) {
  if (typeof rpc !== 'function') return '';
  try {
    const data = await rpc('music.audioCdnDispatch.cdnDispatch', 'GetCdnDispatch', {
      guid, uid: '0', use_new_domain: 1, use_ipv6: 1,
    });
    const candidates = (data?.sip || []).filter(validStreamDomain);
    // Prefer non-ws candidates first.
    candidates.sort((a, b) => Number(isWebSocketStyleHost(a)) - Number(isWebSocketStyleHost(b)));
    for (const candidate of candidates) {
      if (await probeStreamDomain(candidate, purl, fetchImpl)) return candidate;
    }
  } catch {
    // Dispatch failure falls through to fallback domain.
  }
  return '';
}

// Parse FLAC STREAMINFO header from the first 64 KiB of a Hi-Res stream,
// verifying it is genuine >= 24-bit >= 44.1 kHz FLAC (matching Lilt inspectFLACStream).
export function parseFLACStreamInfo(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 42) return null;
  let offset = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    if ((bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 0x80) return null;
    let id3Len = 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]);
    if (bytes[3] === 4 && (bytes[5] & 0x10)) id3Len += 10;
    offset = id3Len;
  }
  if (offset + 42 > bytes.length) return null;
  if (bytes[offset] !== 0x66 || bytes[offset + 1] !== 0x4c || bytes[offset + 2] !== 0x61 || bytes[offset + 3] !== 0x43) {
    return null;
  }
  const blockType = bytes[offset + 4] & 0x7f;
  const blockLen = (bytes[offset + 5] << 16) | (bytes[offset + 6] << 8) | bytes[offset + 7];
  if (blockType !== 0 || blockLen !== 34) return null;
  const infoStart = offset + 8;
  // STREAMINFO bytes 10..13 contain 20-bit sampleRate, 3-bit channels-1, 5-bit bitsPerSample-1.
  const b10 = bytes[infoStart + 10];
  const b11 = bytes[infoStart + 11];
  const b12 = bytes[infoStart + 12];
  const b13 = bytes[infoStart + 13];
  const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >>> 4);
  const channels = ((b12 >>> 1) & 7) + 1;
  const bitsPerSample = (((b12 & 1) << 4) | (b13 >>> 4)) + 1;
  return { sampleRate, channels, bitsPerSample };
}

const HIRES_INSPECT_LIMIT = 65536;

async function cancelBody(res) {
  if (res && res.body && typeof res.body.cancel === 'function') {
    try { await res.body.cancel(); } catch { /* ignore */ }
  }
}

async function readPrefix(res, maxBytes = HIRES_INSPECT_LIMIT) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const remaining = maxBytes - total;
        chunks.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
        total += Math.min(chunk.byteLength, remaining);
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out;
  }
  // Fallback for hosts without ReadableStream: refuse unbounded full-file 200 OK reads.
  if (res.status === 200) {
    const contentLen = Number(res.headers?.get?.('content-length')) || 0;
    if (!contentLen || contentLen > maxBytes) {
      await cancelBody(res);
      return null;
    }
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  return buf.subarray(0, maxBytes);
}

export async function inspectHiResFLAC(url, fetchImpl = globalThis.fetch) {
  if (!validStreamDomain(url)) return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-65535', 'User-Agent': MOBILE_UA },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res || (res.status !== 200 && res.status !== 206)) {
      await cancelBody(res);
      return null;
    }
    let totalSize = 0;
    if (res.status === 200) {
      totalSize = Number(res.headers?.get?.('content-length')) || 0;
    } else {
      const range = res.headers?.get?.('content-range') || '';
      const slash = range.indexOf('/');
      if (slash > 0 && range.startsWith('bytes 0-')) {
        totalSize = Number(range.slice(slash + 1)) || 0;
      }
    }
    const buf = await readPrefix(res, HIRES_INSPECT_LIMIT);
    if (!buf) return null;
    const info = parseFLACStreamInfo(buf);
    if (!info || info.bitsPerSample < 24 || info.sampleRate < 44100) return null;
    return { info, size: totalSize };
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
