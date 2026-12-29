// Browse, discovery, playlist square, charts, purchased music and comments
// for QQ Music, adapted from Lilt's internal/qqmusic package.
import { decodeEntities } from './qrc.js';

export function upgradeCover(raw, size = 800) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let out = trimmed;
  if (/^http:\/\/(?:[^/]*\.)?(?:gtimg\.cn|qpic\.cn|qq\.com)(?:\/|$)/i.test(out)) {
    out = 'https://' + out.slice(7);
  }
  const target = `R${size}x${size}M000`;
  out = out.replace(/(T0(?:01|02|62))R(?:90x90|120x120|150x150|180x180|300x300|500x500)M000/g, `$1${target}`);
  // Chart covers (T003) only exist up to 500x500 on y.gtimg.cn (R800x800 returns 404).
  out = out.replace(/(T003)R(?:90x90|120x120|150x150|180x180|300x300)M000/g, '$1R500x500M000');
  if (out.includes('/300?')) out = out.replace('/300?', '/600?');
  else if (out.endsWith('/300')) out = out.slice(0, -4) + '/600';
  return out;
}

// Strip <br> / HTML tags and decode HTML entities in QQ Music playlist & chart descriptions.
export function cleanDescription(raw) {
  if (typeof raw !== 'string') return '';
  return decodeEntities(raw)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?\/?>/gi, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatCount(value, lang = 'en') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  const zh = String(lang || '').toLowerCase().startsWith('zh');
  if (zh) {
    if (n >= 100000000) return `${(n / 100000000).toFixed(1).replace(/\.0$/, '')}亿`;
    if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万`;
    return String(Math.round(n));
  }
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

export function formatPlayCount(value, lang = 'en') {
  const short = formatCount(value, lang);
  if (!short) return '';
  return String(lang || '').toLowerCase().startsWith('zh') ? `${short}次播放` : `${short} plays`;
}

// Gently keep up to 3 playable tracks with cover art at the top of Daily Picks so
// MyGo Music's vinyl hero card (dominant color, center label, 3-sleeve stack & 3 quick picks)
// never degrades on grayed-out or coverless entries, while pushing unavailable songs to the end.
export function prioritizeDailyPicks(tracks) {
  if (!Array.isArray(tracks) || tracks.length <= 1) return Array.isArray(tracks) ? [...tracks] : [];
  const playable = [];
  const unavailable = [];
  for (const tr of tracks) {
    if (tr?.unavailable) unavailable.push(tr);
    else playable.push(tr);
  }
  const head = [];
  const rest = [];
  for (const tr of playable) {
    if (head.length < 3 && tr?.album?.imageUrl) head.push(tr);
    else rest.push(tr);
  }
  return [...head, ...rest, ...unavailable];
}

// Choose distinct album covers across adjacent recommended song shelves when possible.
export function dedupeShelfCovers(shelves, fallbackCover = '') {
  const used = new Set();
  return (Array.isArray(shelves) ? shelves : []).map(shelf => {
    const tracks = Array.isArray(shelf?.tracks) ? shelf.tracks : [];
    const distinct = tracks.find(tr => tr?.album?.imageUrl && !used.has(tr.album.imageUrl))?.album?.imageUrl;
    const cover = distinct || tracks.find(tr => tr?.album?.imageUrl)?.album?.imageUrl || fallbackCover || '';
    if (cover) used.add(cover);
    return cover;
  });
}

export function hash33(text, hash = 5381) {
  for (let i = 0; i < text.length; i++) hash = (hash * 33 + text.charCodeAt(i)) >>> 0;
  return hash & 0x7fffffff;
}

function randomDigits(len = 18) {
  let out = String(Math.floor(Math.random() * 9) + 1);
  while (out.length < len) out += String(Math.floor(Math.random() * 10));
  return out;
}

const sharedCommentGuid = randomDigits(18);
const SHELF_STORAGE_KEY = 'qqmusic.shelves.v1';
const SHELF_STORAGE_TTL_MS = 24 * 60 * 60 * 1000;
const OFFICIAL_PLAYLIST_CAT_ID = 3317;

const NEW_SONG_TYPES = [
  { id: 5, name: 'Latest' },
  { id: 1, name: 'Mainland' },
  { id: 6, name: 'HK & Taiwan' },
  { id: 2, name: 'Western' },
  { id: 4, name: 'Korea' },
  { id: 3, name: 'Japan' },
];

const NEW_ALBUM_AREAS = [
  { id: 1, name: 'Mainland' },
  { id: 2, name: 'HK & Taiwan' },
  { id: 3, name: 'Western' },
  { id: 4, name: 'Korea' },
  { id: 5, name: 'Japan' },
];

const SINGER_AREAS = [
  { id: -100, name: 'All' },
  { id: 200, name: 'Mainland' },
  { id: 2, name: 'HK & Taiwan' },
  { id: 5, name: 'Western' },
  { id: 4, name: 'Japan' },
  { id: 3, name: 'Korea' },
];

// Feed cards with subtype 510 are the Daily 30 playlist; subtype 0 are ordinary recommended playlists.
// When the Home page already renders the Daily Picks hero card (dirid 202), pass excludeDaily: true
// so "每日30首" is not duplicated right underneath it (matching Lilt's internal/qqmusic/recommend.go).
export function recommendedPlaylists(cards, { excludeDaily = false, lang = '' } = {}) {
  const seen = new Set();
  return (Array.isArray(cards) ? cards : [])
    .filter(card => {
      if (!card || card.type !== 500 || card.jumptype !== 10014) return false;
      if (excludeDaily) {
        if (card.subtype !== 0) return false;
        if (String(card.title || '').trim() === '每日30首') return false;
      } else if (card.subtype !== 0 && card.subtype !== 510) {
        return false;
      }
      const id = String(card.id);
      if (!/^[1-9]\d*$/.test(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => (b.subtype === 510) - (a.subtype === 510))
    .map(card => {
      const textSub = cleanDescription(card.rcmdcontent || card.sub_title || card.subtitle || card.creator?.nick || card.creator?.name || '');
      const plays = Number(card.cnt) > 0 ? formatPlayCount(Number(card.cnt), lang) : '';
      const owner = textSub || plays;
      return {
        id: String(card.id),
        name: card.title || '',
        imageUrl: upgradeCover(card.cover || ''),
        ...(owner ? { owner } : {}),
      };
    });
}

// Strip noisy corner brackets QQ wraps around seed titles (matching Lilt's shelfCornerQuotes).
export function cleanShelfTitle(title) {
  return String(title || '').replace(/[\u2062「」｢｣]/g, '').trim();
}

export function createBrowse({
  rpc,
  rpcRaw,
  rpcBatch,
  cgi,
  trackOf,
  albumOf,
  artistOf,
  searchTracks,
  getOwnedPlaylists,
  getSavedPlaylists,
  getRecentTracks,
  qqReadSession = () => null,
  activeSession = null,
  refreshSession = null,
  knownTrack = () => null,
  storage = null,
  enableHotComments = false,
  t = value => value,
  language = () => (typeof host !== 'undefined' && typeof host?.language === 'function' ? host.language() : 'en'),
}) {
  const cursors = new Map();
  const searchPages = new Map();
  const shelfCache = new Map();
  let shelfCacheEpoch = 0;
  const categoryCoverCache = new Map();
  const categoryTracksCache = new Map();
  const newSongsCache = new Map();
  const newAlbumsCache = new Map();
  const singersCache = new Map();
  let squareTabsCache = { tabs: null, expiresAt: 0 };
  let hotSearchCache = { items: null, expiresAt: 0 };
  let radioListCache = { groups: null, expiresAt: 0 };
  const pc = { ct: 24, cv: 0 };
  const SHELF_CACHE_LIMIT = 64;
  const CATEGORY_COVER_TTL_MS = 30 * 60 * 1000;
  const CATEGORY_TRACKS_TTL_MS = 15 * 60 * 1000;
  const HOT_SEARCH_TTL_MS = 5 * 60 * 1000;
  const NEW_SONGS_TTL_MS = 10 * 60 * 1000;
  const NEW_ALBUMS_TTL_MS = 15 * 60 * 1000;
  const SINGERS_TTL_MS = 30 * 60 * 1000;
  const RADIO_LIST_TTL_MS = 30 * 60 * 1000;

  const currentLang = () => {
    try { return String(typeof language === 'function' ? language() : 'en') || 'en'; } catch { return 'en'; }
  };

  function clearCaches() {
    cursors.clear();
    searchPages.clear();
    shelfCache.clear();
    shelfCacheEpoch++;
    categoryCoverCache.clear();
    categoryTracksCache.clear();
    newSongsCache.clear();
    newAlbumsCache.clear();
    singersCache.clear();
    squareTabsCache = { tabs: null, expiresAt: 0 };
    hotSearchCache = { items: null, expiresAt: 0 };
    radioListCache = { groups: null, expiresAt: 0 };
    try { storage?.remove?.(SHELF_STORAGE_KEY); } catch { /* ignore */ }
  }

  const idOf = value => (value == null ? '' : String(value));
  const safeDecode = value => {
    try { return decodeURIComponent(value); } catch { return String(value || ''); }
  };
  const list = (value, name) => {
    if (!Array.isArray(value)) throw new Error(`QQ Music: missing ${name}`);
    return value;
  };
  const tracksOf = items => items.map(trackOf).filter(track => track.id);
  const mapAlbum = raw => {
    if (typeof albumOf === 'function') return albumOf(raw);
    const obj = raw && typeof raw === 'object' ? raw : {};
    const mid = idOf(obj.mid || obj.albummid || obj.album_mid || obj.albumMid || obj.albumMID);
    const picMid = idOf(obj.pmid || obj.photo?.pic_mid) || mid;
    return {
      id: mid,
      name: obj.name || obj.title || obj.albumname || '',
      imageUrl: picMid ? upgradeCover(`https://y.gtimg.cn/music/photo_new/T002R800x800M000${picMid}.jpg?max_age=2592000`) : '',
      artists: [],
      released: typeof obj.release_time === 'string' ? obj.release_time : (obj.publishDate || ''),
    };
  };
  const mapArtist = raw => {
    if (typeof artistOf === 'function') return artistOf(raw);
    const obj = raw && typeof raw === 'object' ? raw : {};
    const mid = idOf(obj.mid || obj.singermid || obj.singer_mid || obj.singerMid);
    const pic = obj.singer_pic || obj.singerPic || obj.pic || '';
    return {
      id: mid,
      name: obj.name || obj.singer_name || obj.singername || obj.singerName || '',
      imageUrl: pic ? upgradeCover(pic) : (mid ? `https://y.gtimg.cn/music/photo_new/T001R800x800M000${mid}.jpg?max_age=2592000` : ''),
    };
  };
  const unavailable = message => {
    const error = new Error(message);
    error.code = 'unavailable';
    throw error;
  };
  const needSignIn = () => {
    const error = new Error('Sign in to QQ Music');
    error.code = 'signIn';
    throw error;
  };

  function parseSquarePlaylist(entry) {
    const basic = entry?.basic || entry?.Playlist?.basic || entry || {};
    const cover = basic.cover && typeof basic.cover === 'object'
      ? (basic.cover.default_url || basic.cover.big_url || basic.cover.medium_url || basic.cover.small_url || '')
      : (basic.cover_url || basic.imgurl || basic.picurl || basic.logo || '');
    const creator = basic.creator?.nick || basic.creator?.nickname || basic.creator?.name || '';
    const plays = formatPlayCount(basic.play_cnt ?? basic.listen_num ?? basic.listennum, currentLang());
    return {
      id: idOf(basic.tid ?? basic.dissid ?? basic.id),
      name: basic.title || basic.dissname || basic.name || '',
      description: cleanDescription(basic.desc || basic.description || ''),
      trackCount: Number(basic.song_cnt ?? basic.song_num ?? basic.songnum) || 0,
      imageUrl: upgradeCover(cover),
      owner: creator || plays,
    };
  }

  function squareComm() {
    const s = qqReadSession();
    return {
      format: 'json',
      ct: 24,
      cv: 2276,
      platform: 'wk_v17',
      inCharset: 'utf-8',
      outCharset: 'utf-8',
      notice: 0,
      needNewCode: 1,
      uin: s?.musicid || '0',
    };
  }

  async function rpcSquare(module, method, param) {
    const comm = squareComm();
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await rpc(module, method, param, comm);
      } catch (err) {
        lastErr = err;
        if ((err.qqCode !== 500003 && err.qqGlobalCode !== 500003) || attempt === 2) throw err;
        await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 250));
      }
    }
    throw lastErr;
  }

  async function featuredPlaylists(size = 60) {
    const data = await rpc('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: 0, Size: size });
    return list(data.List, 'playlist feed')
      .map(parseSquarePlaylist)
      .filter(item => /^[1-9]\d*$/.test(item.id));
  }

  function formatChartCardOwner(item) {
    const parts = [];
    const tips = cleanDescription(item.updateTips || '');
    if (tips) parts.push(tips);
    const topSong = Array.isArray(item.song) && item.song[0]?.title ? cleanDescription(item.song[0].title) : '';
    if (topSong) {
      parts.push(`TOP1 ${topSong}`);
    } else {
      const listens = formatCount(item.listenNum, currentLang());
      if (listens) parts.push(listens);
    }
    return parts.join(' · ');
  }

  async function chartGroups() {
    const data = await rpc('musicToplist.ToplistInfoServer', 'GetAll', {}, pc);
    return list(data.group, 'chart groups').map(group => {
      const playlists = list(group.toplist, 'chart list')
        .filter(item => Number(item.recType) === 10005 && /^[1-9]\d*$/.test(idOf(item.topId)))
        .map(item => {
          const owner = formatChartCardOwner(item);
          return {
            id: `chart:${item.topId}`,
            name: item.title || '',
            imageUrl: upgradeCover(item.headPicUrl || item.frontPicUrl || item.musichallPicUrl || ''),
            description: cleanDescription(item.intro || ''),
            ...(owner ? { owner } : {}),
            trackCount: Number(item.totalNum) || 0,
          };
        });
      return { title: group.groupName || '', playlists };
    }).filter(group => group.playlists.length > 0);
  }

  async function charts() {
    return (await chartGroups()).flatMap(group => group.playlists);
  }

  async function dailySongs() {
    const s = qqReadSession();
    if (!s) return [];
    const data = await rpc('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
      dirid: 202, optype: 3, tag: 1, userinfo: 0, pic_dpi: 300,
    });
    if (data.code != null && Number(data.code) !== 0) throw new Error(`QQ Music daily songs: ${data.code}`);
    return tracksOf(Array.isArray(data.songlist) ? data.songlist : []);
  }

  function shelfKey(owner, title, tracks) {
    const input = `${owner}\0${title}\0${tracks.map(tr => tr.id).join('\0')}`;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (ch + (i & 0xff)), 0x85ebca6b) >>> 0;
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 0x7feb352d) >>> 0;
    h2 = Math.imul(h2 ^ (h2 >>> 16), 0x846ca68b) >>> 0;
    return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  }

  function rememberShelf(entry) {
    if (shelfCache.has(entry.key)) shelfCache.delete(entry.key);
    else if (shelfCache.size >= SHELF_CACHE_LIMIT) {
      shelfCache.delete(shelfCache.keys().next().value);
    }
    shelfCache.set(entry.key, entry);
  }

  async function recommendedSongShelves() {
    const s = qqReadSession();
    const owner = idOf(s?.musicid);
    if (!s || !owner) return [];
    const epoch = shelfCacheEpoch;
    const comm = {
      format: 'json', ct: 20, cv: 2276, platform: 'wk_v17',
      inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, needNewCode: 1,
      uin: s.musicid, qq: s.musicid, authst: s.musickey, tmeLoginType: s.loginType,
      g_tk: 0, g_tk_new_20200303: 0,
    };
    const picked = [];
    const byTitle = new Map();
    const distinctIDs = [];
    const seenIDs = new Set();
    let totalRawShelves = 0;

    for (let page = 1; page <= 20; page++) {
      let batch;
      try {
        batch = await rpc('music.recommend.RecommendFeed', 'get_recommend_feed', {
          direction: page === 1 ? 0 : 1,
          page,
          s_num: totalRawShelves,
          v_cache: [],
          v_uniq: [],
        }, comm);
      } catch (err) {
        if (!picked.length) throw err;
        break;
      }
      if (batch.retcode !== 0 || !Array.isArray(batch.v_shelf)) break;
      totalRawShelves += batch.v_shelf.length;
      for (const shelf of batch.v_shelf) {
        if (Number(shelf.id) !== 207) continue;
        const ordered = extractShelfSongIDs(shelf);
        if (!ordered.length) continue;
        let title = shelf.title_template
          ? String(shelf.title_template).replace(/\{String\}/g, () => String(shelf.title_content || ''))
          : String(shelf.title_content || '');
        title = cleanShelfTitle(title) || t('Recommended Songs');
        let group = byTitle.get(title);
        if (!group) {
          if (picked.length >= 5) continue;
          group = { title, ids: [], idSet: new Set() };
          byTitle.set(title, group);
          picked.push(group);
        }
        for (const id of ordered) {
          if (!group.idSet.has(id)) {
            group.idSet.add(id);
            group.ids.push(id);
          }
          if (!seenIDs.has(id)) {
            seenIDs.add(id);
            distinctIDs.push(id);
          }
        }
      }
      if (!batch.v_shelf.length || batch.load_mark == null || Number(batch.load_mark) !== 0 || picked.length >= 5) break;
    }
    if (!distinctIDs.length) return [];

    const detail = await rpc('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', {
      ids: distinctIDs,
      types: distinctIDs.map(() => 0),
    }, comm);
    const byID = new Map();
    for (const raw of Array.isArray(detail.tracks) ? detail.tracks : []) {
      const inner = raw?.musicData || raw?.songInfo || raw?.track_info || raw || {};
      const numericId = Number(inner.id ?? inner.songid ?? inner.songId);
      const track = trackOf(raw);
      if (Number.isSafeInteger(numericId) && numericId > 0 && track.id) byID.set(numericId, track);
    }

    const current = qqReadSession();
    if (epoch !== shelfCacheEpoch || !current || idOf(current.musicid) !== owner) {
      return [];
    }

    for (const [cachedKey, cachedShelf] of shelfCache) {
      if (cachedShelf.owner !== owner) shelfCache.delete(cachedKey);
    }

    const shelves = [];
    for (const item of picked) {
      const tracks = item.ids.map(id => byID.get(id)).filter(Boolean);
      if (!tracks.length) continue;
      const key = shelfKey(owner, item.title, tracks);
      const entry = { key, title: item.title, tracks };
      shelves.push(entry);
      rememberShelf({ ...entry, owner });
    }
    persistShelves(owner);
    return shelves;
  }

  function persistShelves(owner) {
    if (!owner || typeof storage?.set !== 'function') return;
    const owned = [];
    for (const entry of shelfCache.values()) {
      if (entry.owner === owner) owned.push({ key: entry.key, title: entry.title, tracks: entry.tracks });
    }
    if (!owned.length) return;
    try {
      storage.set(SHELF_STORAGE_KEY, {
        owner,
        savedAt: Date.now(),
        items: owned.slice(-8),
      });
    } catch { /* Persistence is best-effort. */ }
  }

  function extractShelfSongIDs(shelf) {
    const cardSongs = [];
    const songSet = new Set();
    const otherSet = new Set();
    for (const niche of shelf.v_niche || []) {
      for (const card of niche.v_card || []) {
        const id = Number(card?.id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (Number(card.type) === 200) {
          songSet.add(id);
          cardSongs.push(id);
        } else {
          otherSet.add(id);
        }
      }
    }
    const out = [];
    const seen = new Set();
    const add = id => {
      if (Number.isSafeInteger(id) && id > 0 && !seen.has(id) && (!otherSet.has(id) || songSet.has(id))) {
        seen.add(id);
        out.push(id);
      }
    };
    const songList = shelf.miscellany?.songList;
    if (typeof songList === 'string' && songList) {
      for (const part of songList.split(',')) {
        const id = Number(part.trim());
        if (Number.isSafeInteger(id) && id > 0) add(id);
      }
    }
    if (!out.length) cardSongs.forEach(add);
    return out;
  }

  async function batchCategoryCovers(categories) {
    const out = new Map();
    const now = Date.now();
    const missing = [];
    const seen = new Set();
    for (const cat of Array.isArray(categories) ? categories : []) {
      const id = Number(cat?.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const ai = Boolean(cat.ai);
      const key = `${ai ? 1 : 0}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cached = categoryCoverCache.get(key);
      if (cached && cached.expiresAt > now) {
        if (cached.url) out.set(key, cached.url);
        continue;
      }
      missing.push({ key, id, ai });
    }
    if (!missing.length || typeof rpcBatch !== 'function') return out;
    const comm = squareComm();
    const uin = comm.uin || '0';
    const chunkSize = 20;
    const chunks = [];
    for (let i = 0; i < missing.length; i += chunkSize) {
      chunks.push(missing.slice(i, i + chunkSize));
    }
    await Promise.all(chunks.map(async chunk => {
      const reqs = chunk.map(item => (item.ai
        ? {
            module: 'music.playlist.AiPlCategory',
            method: 'get_ai_category_content',
            param: { caller: uin, category_id: item.id, titleid: item.id, size: 1, order: 5, is_parent: 0, page: 0, use_page: 1 },
          }
        : {
            module: 'playlist.PlayListCategoryServer',
            method: 'get_category_content',
            param: { caller: uin, category_id: item.id, titleid: item.id, size: 1, order: 5, is_parent: 0, last_id: '' },
          }));
      let results;
      try {
        results = await rpcBatch(reqs, comm);
      } catch {
        return;
      }
      if (!Array.isArray(results)) return;
      const doneAt = Date.now();
      for (let i = 0; i < chunk.length; i++) {
        const item = chunk[i];
        const res = results[i];
        if (!res || res.code !== 0 || !res.data) continue;
        const content = res.data.content || res.data || {};
        const first = Array.isArray(content.v_item) ? content.v_item[0] : null;
        const cover = first ? parseSquarePlaylist(first).imageUrl : '';
        categoryCoverCache.set(item.key, {
          url: cover,
          expiresAt: doneAt + (cover ? CATEGORY_COVER_TTL_MS : 2 * 60 * 1000),
        });
        if (cover) out.set(item.key, cover);
      }
    }));
    return out;
  }

  async function squareTabsWithCovers() {
    const now = Date.now();
    if (squareTabsCache.tabs && squareTabsCache.expiresAt > now) {
      return squareTabsCache.tabs;
    }
    const tabsData = await rpcSquare('music.playlist.PlaylistSquare', 'GetSquareTab', {});
    const rawTabs = [];
    let officialTab = null;
    if (Array.isArray(tabsData?.List)) {
      for (const tab of tabsData.List) {
        const id = Number(tab.TagID);
        const name = String(tab.TagName || '').trim();
        const isRec = id === -1 || Number(tab.TagType) === 1;
        if (!name || isRec || id <= 0) continue;
        const ai = Number(tab.TagType) === 5 || id === 9527;
        if (id === OFFICIAL_PLAYLIST_CAT_ID) {
          officialTab = { id, name, ai: false };
          continue;
        }
        rawTabs.push({ id, name, ai });
      }
    }
    // Always pin QQ Music's Official Playlists (ID 3317, with 12 official subcategories) first.
    const orderedTabs = [
      officialTab || { id: OFFICIAL_PLAYLIST_CAT_ID, name: t('Official Playlists'), ai: false },
      ...rawTabs,
    ];
    const covers = orderedTabs.length ? await batchCategoryCovers(orderedTabs).catch(() => new Map()) : new Map();
    const tabs = orderedTabs.map(tab => ({
      ...tab,
      imageUrl: covers.get(`${tab.ai ? 1 : 0}:${tab.id}`) || '',
    }));
    if (tabs.length) {
      squareTabsCache = { tabs, expiresAt: Date.now() + CATEGORY_COVER_TTL_MS };
    }
    return tabs;
  }

  async function categoryPlayTracks(catId, ai = false) {
    const id = Number(catId);
    if (!Number.isSafeInteger(id) || id <= 0) return [];
    const key = `${ai ? 1 : 0}:${id}`;
    const now = Date.now();
    const cached = categoryTracksCache.get(key);
    if (cached && cached.expiresAt > now) return cached.tracks;
    const data = await rpcSquare(
      ai ? 'music.playlist.AiPlCategory' : 'music.playlist.PlayListCategory',
      ai ? 'get_ai_category_playtrack' : 'get_category_playtrack',
      { category_id: id },
    );
    const candidates = [
      data?.track_list, data?.songlist, data?.tracks, data?.v_song,
      data?.v_track, data?.list, data?.song_list, data?.vec_song, data?.v_item,
    ];
    const rawList = candidates.find(Array.isArray) || [];
    const unwrapped = rawList.map(entry => {
      if (entry && typeof entry === 'object') {
        if (entry.song && typeof entry.song === 'object') return entry.song;
        if (entry.track && typeof entry.track === 'object') return entry.track;
      }
      return entry;
    });
    const tracks = tracksOf(unwrapped);
    if (tracks.length) {
      categoryTracksCache.set(key, { tracks, expiresAt: Date.now() + CATEGORY_TRACKS_TTL_MS });
    }
    return tracks;
  }

  async function hotSearches() {
    const now = Date.now();
    if (hotSearchCache.items && hotSearchCache.expiresAt > now) {
      return hotSearchCache.items;
    }
    const comm = { format: 'json', ct: 24, cv: 0 };
    const data = typeof rpcRaw === 'function'
      ? await rpcRaw('tencent_musicsoso_hotkey.HotkeyService', 'GetHotkeyForQQMusicPC', {}, comm, {})
      : await rpc('tencent_musicsoso_hotkey.HotkeyService', 'GetHotkeyForQQMusicPC', {}, comm);
    if (data?.ret_code != null && Number(data.ret_code) !== 0) {
      throw new Error(`QQ Music hot searches: ${data.ret_code}`);
    }
    const entries = Array.isArray(data?.vec_hotkey) ? data.vec_hotkey : [];
    const seen = new Set();
    const items = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const query = String(entry.query || entry.title || '').trim();
      if (!query || seen.has(query)) continue;
      seen.add(query);
      items.push({
        query,
        title: String(entry.title || query).trim() || query,
        description: String(entry.description || '').trim(),
        imageUrl: upgradeCover(entry.cover_pic_url || ''),
      });
    }
    if (items.length) {
      hotSearchCache = { items, expiresAt: Date.now() + HOT_SEARCH_TTL_MS };
    }
    return items;
  }

  async function squarePage() {
    const [tabs, feedData] = await Promise.all([
      squareTabsWithCovers().catch(() => []),
      rpcSquare('music.playlist.PlaylistSquare', 'GetRecommendWhole', {
        IsReqHead: true, IsReqFeed: true, FeedReq: { From: 0, Size: 40 },
      }).catch(() => null),
    ]);

    let head = [];
    let feed = [];
    if (feedData) {
      head = (feedData?.HeadRsp?.List || []).map(parseSquarePlaylist).filter(p => /^[1-9]\d*$/.test(p.id));
      feed = (feedData?.FeedRsp?.List || []).map(parseSquarePlaylist).filter(p => /^[1-9]\d*$/.test(p.id));
    } else {
      feed = await featuredPlaylists(60);
    }

    const usedCovers = new Set(tabs.map(tab => tab.imageUrl).filter(Boolean));
    const fallbackCovers = [...head, ...feed].map(p => p.imageUrl).filter(Boolean);
    const allTagsCover = fallbackCovers.find(url => !usedCovers.has(url)) || fallbackCovers[0] || '';

    const sections = [];
    const links = tabs.map(tab => ({
      title: tab.name,
      subtitle: tab.id === OFFICIAL_PLAYLIST_CAT_ID ? t('Official curated') : (tab.ai ? t('AI Curated') : t('Category')),
      imageUrl: tab.imageUrl || fallbackCovers[0] || '',
      page: `square-cat:${tab.id}:${tab.ai ? 1 : 0}:${encodeURIComponent(tab.name)}`,
    }));
    links.push({
      title: t('All Categories'),
      subtitle: t('Browse all tags'),
      imageUrl: allTagsCover,
      page: 'square-tags',
    });
    if (links.length) sections.push({ title: t('Categories'), links });
    if (head.length) sections.push({ title: t('Editorial Picks'), playlists: head });
    if (feed.length) sections.push({ title: t('Featured Playlists'), playlists: feed });
    return { title: t('Playlist Square'), sections };
  }

  async function squareAllTagsPage() {
    const data = await rpcSquare('music.playlist.PlaylistSquare', 'GetAllTag', { qq: '' });
    const groups = list(data.v_group, 'category groups');
    const missing = [];
    const parsedGroups = [];
    for (const g of groups) {
      const name = String(g.group_name || '').trim();
      const rawItems = (Array.isArray(g.v_item) ? g.v_item : [])
        .filter(tag => Number(tag.id) > 0 && tag.name)
        .map(tag => {
          const id = Number(tag.id);
          const ai = Number(tag.source) === 1 || id === 9527;
          const cover = upgradeCover(tag.cover || '');
          if (!cover) missing.push({ id, ai });
          return { id, ai, title: String(tag.name), cover };
        });
      if (name && rawItems.length) parsedGroups.push({ name, rawItems });
    }
    const covers = missing.length ? await batchCategoryCovers(missing).catch(() => new Map()) : new Map();
    const sections = parsedGroups.map(group => ({
      title: group.name,
      links: group.rawItems.map(tag => ({
        title: tag.title,
        imageUrl: tag.cover || covers.get(`${tag.ai ? 1 : 0}:${tag.id}`) || '',
        page: `square-cat:${tag.id}:${tag.ai ? 1 : 0}:${encodeURIComponent(tag.title)}`,
      })),
    }));
    return { title: t('All Categories'), sections };
  }

  async function squareCategoryPage(spec) {
    const parts = spec.split(':');
    const catId = Number(parts[0]);
    const ai = parts[1] === '1';
    const rawName = parts[2] ? safeDecode(parts.slice(2).join(':')) : '';
    if (!Number.isSafeInteger(catId) || catId <= 0) unavailable('Invalid category ID');
    const uin = qqReadSession()?.musicid || '0';
    const basicPromise = ai
      ? Promise.resolve(null)
      : rpcSquare('playlist.PlayListCategoryServer', 'get_category_basic', { caller: uin, category_id: catId }).catch(() => null);
    const param = ai
      ? { caller: uin, category_id: catId, titleid: catId, size: 60, order: 5, is_parent: 0, page: 0, use_page: 1 }
      : { caller: uin, category_id: catId, titleid: catId, size: 60, order: 5, is_parent: 0, last_id: '' };
    const [basic, contentRes, catTracks] = await Promise.all([
      basicPromise,
      rpcSquare(
        ai ? 'music.playlist.AiPlCategory' : 'playlist.PlayListCategoryServer',
        ai ? 'get_ai_category_content' : 'get_category_content',
        param,
      ),
      categoryPlayTracks(catId, ai).catch(() => []),
    ]);

    const catInfo = basic?.category || basic || {};
    const title = rawName || catInfo.name || catInfo.title || t('Playlist Square');
    const sections = [];
    const rawChildren = Array.isArray(catInfo.v_child)
      ? catInfo.v_child
          .filter(c => Number(c.id ?? c.category_id ?? c.cid) > 0 && (c.name || c.title))
          .map(c => {
            const childId = Number(c.id ?? c.category_id ?? c.cid);
            const childName = String(c.name || c.title);
            const childAi = Number(c.source) === 1 || childId === 9527;
            return { id: childId, name: childName, ai: childAi, cover: upgradeCover(c.cover || '') };
          })
      : [];
    if (rawChildren.length) {
      const childCovers = await batchCategoryCovers(rawChildren.filter(c => !c.cover)).catch(() => new Map());
      sections.push({
        title: t('Subcategories'),
        links: rawChildren.map(c => ({
          title: c.name,
          imageUrl: c.cover || childCovers.get(`${c.ai ? 1 : 0}:${c.id}`) || '',
          page: `square-cat:${c.id}:${c.ai ? 1 : 0}:${encodeURIComponent(c.name)}`,
        })),
      });
    }

    if (catTracks.length) {
      sections.push({
        title: t('Category Picks'),
        tracks: catTracks.slice(0, 5),
        morePage: catTracks.length > 5 ? `cat-tracks:${catId}:${ai ? 1 : 0}:${encodeURIComponent(title)}` : '',
      });
    }

    const content = contentRes?.content || contentRes || {};
    const playlists = (Array.isArray(content.v_item) ? content.v_item : [])
      .map(parseSquarePlaylist)
      .filter(p => /^[1-9]\d*$/.test(p.id));
    sections.push({
      title: sections.length ? t('Playlists') : '',
      playlists,
      empty: t('No playlists in this category'),
    });
    return { title, sections };
  }

  async function categoryTracksBrowsePage(spec) {
    const parts = spec.split(':');
    const catId = Number(parts[0]);
    const ai = parts[1] === '1';
    const name = parts[2] ? safeDecode(parts.slice(2).join(':')) : t('Category Picks');
    if (!Number.isSafeInteger(catId) || catId <= 0) unavailable('Invalid category ID');
    const tracks = await categoryPlayTracks(catId, ai);
    return {
      title: name,
      subtitle: t('Category Picks'),
      sections: [{ tracks, empty: t('No matching tracks found') }],
    };
  }

  async function hotSearchBrowsePage() {
    const items = await hotSearches();
    return {
      title: t('Hot Searches'),
      subtitle: t('Trending searches on QQ Music'),
      sections: [{
        links: items.map(item => ({
          title: item.title,
          subtitle: item.description || item.query,
          imageUrl: item.imageUrl,
          page: `hot-search:${encodeURIComponent(item.query)}`,
        })),
      }],
    };
  }

  async function hotSearchTopicPage(rawQuery) {
    const query = safeDecode(rawQuery || '').trim();
    if (!query) unavailable('Invalid search topic');
    const tracks = typeof searchTracks === 'function' ? await searchTracks(query) : [];
    return {
      title: query,
      subtitle: t('Hot Searches'),
      sections: [{ tracks, empty: t('No matching tracks found') }],
    };
  }

  function parseMembershipDate(raw) {
    if (typeof raw === 'string') {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
      if (m && Number(m[1].slice(0, 4)) > 1970) return m[1];
      return '';
    }
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec <= 0) return '';
    const d = new Date((sec + 8 * 3600) * 1000);
    const y = d.getUTCFullYear();
    if (y < 1971 || y > 9999) return '';
    return d.toISOString().slice(0, 10);
  }

  function laterDate(a, b) {
    if (!a) return b || '';
    if (!b) return a;
    return b > a ? b : a;
  }

  async function membershipInfo(s) {
    if (!s?.musicid) return { tier: '', label: '', expiry: '' };
    const data = await rpc('userInfo.VipQueryServer', 'SRFVipQuery_V2', { uin_list: [s.musicid] });
    const info = data?.infoMap?.[s.musicid];
    if (!info || info.HugeVip == null) return { tier: '', label: '', expiry: '' };
    let tier = '';
    let label = '';
    const huge = Number(info.HugeVip);
    if (huge === 1) {
      tier = 'super';
      label = t('Super VIP');
    } else if (huge === 0 && info.iVipFlag != null) {
      const vip = Number(info.iVipFlag);
      if (vip === 1) {
        tier = 'green';
        label = t('Green Diamond');
      } else if (vip === 0 && (Number(info.ieight) === 1 || Number(info.itwelve) === 1)) {
        tier = 'music_pack';
        label = t('Music Pack');
      }
    }
    if (!tier) return { tier: '', label: '', expiry: '' };
    let expiry = '';
    try {
      const expData = await rpc('VipLogin.VipLoginInter', 'vip_login_base', {});
      const id = expData?.identity || {};
      if (tier === 'super') expiry = parseMembershipDate(id.HugeVipEnd);
      else if (tier === 'green') expiry = parseMembershipDate(id.overdate);
      else if (tier === 'music_pack') expiry = laterDate(parseMembershipDate(id.eightEnd), parseMembershipDate(id.twelveEnd));
    } catch { /* Expiry lookup is optional. */ }
    return { tier, label, expiry };
  }

  async function newSongs(type = 5) {
    const code = Number(type);
    const validType = NEW_SONG_TYPES.some(item => item.id === code) ? code : 5;
    const now = Date.now();
    const cached = newSongsCache.get(validType);
    if (cached && cached.expiresAt > now) return cached.tracks;
    const data = await rpc('newsong.NewSongServer', 'get_new_song_info', { type: validType }, pc);
    const tracks = tracksOf(Array.isArray(data?.songlist) ? data.songlist : []);
    if (tracks.length) {
      newSongsCache.set(validType, { tracks, expiresAt: Date.now() + NEW_SONGS_TTL_MS });
    }
    return tracks;
  }

  async function newAlbums(area = 1, num = 30) {
    const code = Number(area);
    const validArea = NEW_ALBUM_AREAS.some(item => item.id === code) ? code : 1;
    const key = `${validArea}:${num}`;
    const now = Date.now();
    const cached = newAlbumsCache.get(key);
    if (cached && cached.expiresAt > now) return cached.albums;
    const data = await rpc('newalbum.NewAlbumServer', 'get_new_album_info', { area: validArea, sin: 0, num }, pc);
    const albums = (Array.isArray(data?.albums) ? data.albums : []).map(mapAlbum).filter(a => a.id);
    if (albums.length) {
      newAlbumsCache.set(key, { albums, expiresAt: Date.now() + NEW_ALBUMS_TTL_MS });
    }
    return albums;
  }

  async function singers(area = -100, limit = 40) {
    const code = Number(area);
    const validArea = SINGER_AREAS.some(item => item.id === code) ? code : -100;
    const now = Date.now();
    const cached = singersCache.get(validArea);
    if (cached && cached.expiresAt > now) return cached.artists.slice(0, limit);
    const data = await rpc('music.musichallSinger.SingerList', 'GetSingerListIndex', {
      area: validArea, sex: -100, genre: -100, index: -100, sin: 0, cur_page: 1,
    }, pc);
    const artists = (Array.isArray(data?.singerlist) ? data.singerlist : []).map(mapArtist).filter(a => a.id);
    if (artists.length) {
      singersCache.set(validArea, { artists, expiresAt: Date.now() + SINGERS_TTL_MS });
    }
    return artists.slice(0, limit);
  }

  async function officialRadioGroups() {
    const now = Date.now();
    if (radioListCache.groups && radioListCache.expiresAt > now) {
      return radioListCache.groups;
    }
    const data = await rpc('pf.radiosvr', 'GetRadiolist', { ct: '24' }, pc);
    const rawGroups = Array.isArray(data?.radio_list) ? data.radio_list : [];
    const groups = [];
    for (const g of rawGroups) {
      const groupTitle = String(g?.title || g?.name || '').trim();
      const rawList = Array.isArray(g?.list) ? g.list : [];
      const stations = [];
      for (const item of rawList) {
        const rid = Number(item?.id);
        const title = String(item?.title || '').trim();
        // Skip broken/unsupported station ID 101 ("随心听" returns code 700000 on get_radio_track).
        if (!Number.isSafeInteger(rid) || rid <= 0 || rid === 101 || !title) continue;
        const lang = currentLang();
        const listens = formatCount(item.listenNum, lang);
        const listenText = listens
          ? (/^zh/i.test(lang) ? `${listens}${t('listening')}` : `${listens} ${t('listening')}`)
          : '';
        stations.push({
          radioId: rid,
          id: rid === 99 ? 'personal-fm' : `radio:${rid}`,
          name: rid === 99 ? t('Guess You Like') : title,
          listenText,
          description: rid === 99
            ? t('Endless music picked for your taste')
            : (listenText || t('Endless curated tracks for this style')),
          imageUrl: upgradeCover(item.pic_url || ''),
        });
      }
      if (stations.length) {
        groups.push({ title: groupTitle || t('Official Radios'), stations });
      }
    }
    if (groups.length) {
      radioListCache = { groups, expiresAt: Date.now() + RADIO_LIST_TTL_MS };
    }
    return groups;
  }

  function pickDistinctCover(pool, used) {
    for (const url of pool) {
      if (url && !used.has(url)) {
        used.add(url);
        return url;
      }
    }
    return pool.find(Boolean) || '';
  }

  async function newSongsPage(rawType = '5') {
    const code = Number(rawType);
    const active = NEW_SONG_TYPES.find(item => item.id === code) || NEW_SONG_TYPES[0];
    const tracks = await newSongs(active.id);
    const used = new Set();
    const fallbackPool = tracks.map(tr => tr.album?.imageUrl).filter(Boolean);
    const links = NEW_SONG_TYPES.map(region => {
      const regionCached = newSongsCache.get(region.id)?.tracks || [];
      const coverPool = [...regionCached.map(tr => tr.album?.imageUrl), ...fallbackPool];
      return {
        title: t(region.name),
        subtitle: region.id === active.id ? t('Currently viewing') : t('New Songs'),
        imageUrl: pickDistinctCover(coverPool, used),
        page: `new-songs:${region.id}`,
      };
    });
    return {
      title: active.id === 5 ? t('New Songs') : `${t('New Songs')} · ${t(active.name)}`,
      subtitle: t('Music Hall'),
      sections: [
        { title: t('Regions'), links },
        { title: t(active.name), tracks, empty: t('No matching tracks found') },
      ],
    };
  }

  async function newAlbumsPage(rawArea = '1') {
    const code = Number(rawArea);
    const active = NEW_ALBUM_AREAS.find(item => item.id === code) || NEW_ALBUM_AREAS[0];
    const albums = await newAlbums(active.id, 30);
    const used = new Set();
    const fallbackPool = albums.map(a => a.imageUrl).filter(Boolean);
    const links = NEW_ALBUM_AREAS.map(region => {
      const regionCached = newAlbumsCache.get(`${region.id}:30`)?.albums || newAlbumsCache.get(`${region.id}:10`)?.albums || [];
      const coverPool = [...regionCached.map(a => a.imageUrl), ...fallbackPool];
      return {
        title: t(region.name),
        subtitle: region.id === active.id ? t('Currently viewing') : t('New Albums'),
        imageUrl: pickDistinctCover(coverPool, used),
        page: `new-albums:${region.id}`,
      };
    });
    return {
      title: active.id === 1 ? t('New Albums') : `${t('New Albums')} · ${t(active.name)}`,
      subtitle: t('Music Hall'),
      sections: [
        { title: t('Regions'), links },
        { title: t(active.name), albums, empty: t('No albums available') },
      ],
    };
  }

  async function singersPage(rawArea = '-100') {
    const code = Number(rawArea);
    const active = SINGER_AREAS.find(item => item.id === code) || SINGER_AREAS[0];
    const artists = await singers(active.id, 60);
    const used = new Set();
    const fallbackPool = artists.map(a => a.imageUrl).filter(Boolean);
    const links = SINGER_AREAS.map(region => {
      const regionCached = singersCache.get(region.id)?.artists || [];
      const coverPool = [...regionCached.map(a => a.imageUrl), ...fallbackPool];
      return {
        title: t(region.name),
        subtitle: region.id === active.id ? t('Currently viewing') : t('Singers'),
        imageUrl: pickDistinctCover(coverPool, used),
        page: `singers:${region.id}`,
      };
    });
    return {
      title: active.id === -100 ? t('Singers') : `${t('Singers')} · ${t(active.name)}`,
      subtitle: t('Music Hall'),
      sections: [
        { title: t('Regions'), links },
        { title: t('Popular Singers'), artists, empty: t('No singers found') },
      ],
    };
  }

  async function radiosBrowsePage() {
    const groups = await officialRadioGroups();
    return {
      title: t('Official Radios'),
      subtitle: t('Music Hall'),
      sections: groups.length
        ? groups.map(g => ({
            title: g.title,
            stations: g.stations.map(({ id, name, description, imageUrl }) => ({ id, name, description, imageUrl })),
          }))
        : [{ stations: [], empty: t('No stations available') }],
    };
  }

  async function musicHallPage() {
    const [songs, albums, artists, featured, groups, hot] = await Promise.all([
      newSongs(5).catch(() => []),
      newAlbums(1, 10).catch(() => []),
      singers(-100, 12).catch(() => []),
      featuredPlaylists(6).catch(() => []),
      chartGroups().catch(() => []),
      hotSearches().catch(() => []),
    ]);

    const chartList = groups.flatMap(g => g.playlists);
    const peakCharts = groups[0]?.playlists?.slice(0, 6) || chartList.slice(0, 6);

    const used = new Set();
    const channelLinks = [
      {
        title: t('Playlist Square'),
        subtitle: t('Official & curated playlists'),
        imageUrl: pickDistinctCover(featured.map(p => p.imageUrl), used),
        page: 'square',
      },
      {
        title: t('Charts'),
        subtitle: t('Top song rankings'),
        imageUrl: pickDistinctCover(chartList.map(c => c.imageUrl), used),
        page: 'charts',
      },
      {
        title: t('Singers'),
        subtitle: t('Browse artists by region'),
        imageUrl: pickDistinctCover(artists.map(a => a.imageUrl), used),
        page: 'singers',
      },
      {
        title: t('New Songs'),
        subtitle: t('Latest single releases'),
        imageUrl: pickDistinctCover(songs.map(tr => tr.album?.imageUrl), used),
        page: 'new-songs',
      },
      {
        title: t('New Albums'),
        subtitle: t('Fresh album releases'),
        imageUrl: pickDistinctCover(albums.map(a => a.imageUrl), used),
        page: 'new-albums',
      },
      {
        title: t('Hot Searches'),
        subtitle: t('Trending searches on QQ Music'),
        imageUrl: pickDistinctCover([...hot.map(h => h.imageUrl), ...chartList.map(c => c.imageUrl)], used),
        page: 'hot-search',
      },
    ];

    const sections = [{ title: t('Explore Channels'), links: channelLinks }];
    if (songs.length) {
      sections.push({ title: t('New Songs'), tracks: songs.slice(0, 6), morePage: 'new-songs' });
    }
    if (albums.length) {
      sections.push({ title: t('New Albums'), albums: albums.slice(0, 10), morePage: 'new-albums' });
    }
    if (artists.length) {
      sections.push({ title: t('Popular Singers'), artists: artists.slice(0, 12), morePage: 'singers' });
    }
    if (peakCharts.length) {
      sections.push({ title: t('Peak Charts'), playlists: peakCharts, morePage: 'charts' });
    }
    return {
      title: t('Music Hall'),
      subtitle: t('QQ Music'),
      sections,
    };
  }

  async function recentBrowsePage() {
    const s = qqReadSession();
    if (!s) needSignIn();
    const tracks = typeof getRecentTracks === 'function' ? await getRecentTracks().catch(() => []) : [];
    return {
      title: t('Recently Played'),
      subtitle: t('Listening history'),
      sections: [{ tracks, empty: t('No recently played tracks yet') }],
    };
  }

  async function purchasedPageData(kind, listKey, limit = 100, offset = 0) {
    const s = typeof activeSession === 'function' ? await activeSession() : qqReadSession();
    if (!s) needSignIn();
    const send = async cur => {
      const token = String(hash33(cur.musickey, 5381));
      const body = await cgi('/shop/fcgi-bin/fcg_get_order', {
        from: '1', cmd: 'sales_album', type: kind, uin: cur.musicid,
        start: String(offset), num: String(limit), platform: 'yqq',
        ct: '24', cv: '4747474', inCharset: 'utf-8', notice: '0', needNewCode: '1',
        g_tk: token, g_tk_new_20200303: token,
      });
      const data = body.data;
      if (!data) throw new Error('QQ Music: missing purchased music data');
      const code = Number(data.code || 0);
      const subcode = Number(data.subcode || 0);
      if (code !== 0 || subcode !== 0) {
        const err = new Error(`QQ Music purchased: ${code || subcode}`);
        err.qqGlobalCode = 0;
        err.qqCode = code || subcode;
        err.fromInnerData = true;
        throw err;
      }
      const entries = Array.isArray(data[listKey]) ? data[listKey] : [];
      return { entries, total: Number(data.total) || entries.length };
    };
    try {
      return await send(s);
    } catch (err) {
      if (err.fromInnerData && err.qqGlobalCode === 0 && [1000, 104400, 104401].includes(err.qqCode) && typeof refreshSession === 'function') {
        let refreshed = null;
        try { refreshed = await refreshSession(s); } catch { /* Throw original error below. */ }
        if (refreshed) return send(refreshed);
      }
      throw err;
    }
  }

  async function purchasedBrowsePage() {
    const s = qqReadSession();
    if (!s) needSignIn();
    const [songsRes, albumsRes] = await Promise.all([
      purchasedPageData('2', 'songlist', 100, 0),
      purchasedPageData('1', 'albumlist', 100, 0),
    ]);
    const tracks = tracksOf(songsRes.entries);
    const albums = albumsRes.entries.map(entry => {
      const enriched = { ...entry, mid: entry.mid || entry.albummid || entry.album_mid || entry.albumMid || entry.albumMID };
      if (typeof albumOf === 'function') return albumOf(enriched);
      const mid = String(enriched.mid || '');
      return {
        id: mid,
        name: entry.albumname || entry.name || entry.title || '',
        imageUrl: mid ? upgradeCover(`https://y.gtimg.cn/music/photo_new/T002R500x500M000${mid}.jpg`) : '',
        released: entry.release_time || entry.publishDate || '',
      };
    }).filter(a => a.id);

    const sections = [];
    if (tracks.length || !albums.length) {
      sections.push({
        title: t('Purchased Songs'),
        tracks,
        empty: t('No purchased songs'),
      });
    }
    if (albums.length) {
      sections.push({
        title: t('Purchased Albums'),
        albums,
      });
    }
    return { title: t('Purchased Music'), sections };
  }

  async function myPage(profile) {
    const s = qqReadSession();
    if (!s) needSignIn();
    const [vipInfo, ownedLists, savedLists, recentTracks, albumsRes, featuredRes, hotRes] = await Promise.all([
      membershipInfo(s).catch(() => ({ tier: '', label: '', expiry: '' })),
      typeof getOwnedPlaylists === 'function' ? getOwnedPlaylists().catch(() => []) : Promise.resolve([]),
      s.encryptUin && typeof getSavedPlaylists === 'function' ? getSavedPlaylists().catch(() => []) : Promise.resolve([]),
      typeof getRecentTracks === 'function' ? getRecentTracks().catch(() => []) : Promise.resolve([]),
      purchasedPageData('1', 'albumlist', 12, 0).catch(() => null),
      featuredPlaylists(4).catch(() => []),
      hotSearches().catch(() => []),
    ]);

    const albums = (albumsRes?.entries || []).map(entry => {
      const enriched = { ...entry, mid: entry.mid || entry.albummid || entry.album_mid || entry.albumMid || entry.albumMID };
      return mapAlbum(enriched);
    }).filter(a => a.id);

    const sections = [];
    if (recentTracks.length) {
      sections.push({
        title: t('Recently Played'),
        tracks: recentTracks.slice(0, 5),
        morePage: recentTracks.length > 5 ? 'recent' : '',
      });
    }
    if (ownedLists.length) {
      sections.push({ title: t('My Playlists'), playlists: ownedLists });
    }
    if (savedLists.length) {
      sections.push({ title: t('Saved Playlists'), playlists: savedLists });
    }
    if (albums.length) {
      sections.push({ title: t('Purchased Albums'), albums, morePage: 'purchased' });
    }

    const usedCovers = new Set();
    const links = [
      {
        title: t('Purchased Music'),
        subtitle: t('Purchased songs and albums'),
        imageUrl: pickDistinctCover([...albums.map(a => a.imageUrl), ...ownedLists.map(p => p.imageUrl), ...featuredRes.map(p => p.imageUrl)], usedCovers),
        page: 'purchased',
      },
      {
        title: t('Music Hall'),
        subtitle: t('Charts, singers & new releases'),
        imageUrl: pickDistinctCover([...featuredRes.map(p => p.imageUrl), ...ownedLists.map(p => p.imageUrl)], usedCovers),
        page: 'music-hall',
      },
      {
        title: t('Hot Searches'),
        subtitle: t('Trending searches on QQ Music'),
        imageUrl: pickDistinctCover([...hotRes.map(h => h.imageUrl), ...featuredRes.map(p => p.imageUrl), ...ownedLists.map(p => p.imageUrl)], usedCovers),
        page: 'hot-search',
      },
    ];
    sections.push({ title: t('Explore'), links });

    const activeProfile = profile && (!profile.id || profile.id === s.musicid) ? profile : null;
    const subtitle = vipInfo.label
      ? (vipInfo.expiry ? `${vipInfo.label} · ${t('Valid until')} ${vipInfo.expiry}` : `${vipInfo.label} · QQ ${s.musicid}`)
      : `QQ ${s.musicid}`;

    const stats = [];
    if (vipInfo.expiry) stats.push(`QQ ${s.musicid}`);
    if (ownedLists.length) stats.push(`${ownedLists.length} ${t('owned playlists')}`);
    if (savedLists.length) stats.push(`${savedLists.length} ${t('saved playlists')}`);
    if (albums.length) stats.push(`${albums.length} ${t('purchased albums')}`);

    return {
      title: activeProfile?.name || s.nick || s.musicid,
      subtitle,
      ...(stats.length ? { description: stats.join(' · ') } : {}),
      imageUrl: upgradeCover(activeProfile?.imageUrl || s.logo || ''),
      sections,
    };
  }

  async function home() {
    const [featured, ranking] = await Promise.all([featuredPlaylists(), charts()]);
    return {
      title: t('QQ Music'),
      sections: [
        { title: t('Featured Playlists'), playlists: featured, morePage: 'square' },
        { title: t('Charts'), playlists: ranking, morePage: 'charts' },
      ],
    };
  }

  async function browse({ page }, profile) {
    if (page === 'playlists') return { title: t('Featured Playlists'), sections: [{ playlists: await featuredPlaylists() }] };
    if (page === 'music-hall') return musicHallPage();
    if (page === 'new-songs') return newSongsPage('5');
    if (page && page.startsWith('new-songs:')) return newSongsPage(page.slice(10));
    if (page === 'new-albums') return newAlbumsPage('1');
    if (page && page.startsWith('new-albums:')) return newAlbumsPage(page.slice(11));
    if (page === 'singers') return singersPage('-100');
    if (page && page.startsWith('singers:')) return singersPage(page.slice(8));
    if (page === 'radios') return radiosBrowsePage();
    if (page === 'recent') return recentBrowsePage();
    if (page === 'square') return squarePage();
    if (page === 'square-tags') return squareAllTagsPage();
    if (page && page.startsWith('square-cat:')) return squareCategoryPage(page.slice(11));
    if (page && page.startsWith('cat-tracks:')) return categoryTracksBrowsePage(page.slice(11));
    if (page === 'hot-search') return hotSearchBrowsePage();
    if (page && page.startsWith('hot-search:')) return hotSearchTopicPage(page.slice(11));
    if (page === 'charts') {
      const [groups, hot] = await Promise.all([chartGroups(), hotSearches().catch(() => [])]);
      const sections = groups.length ? [...groups] : [{ playlists: [] }];
      if (hot.length) {
        sections.push({
          title: t('Hot Searches'),
          links: hot.slice(0, 10).map(item => ({
            title: item.title,
            subtitle: item.description || item.query,
            imageUrl: item.imageUrl,
            page: `hot-search:${encodeURIComponent(item.query)}`,
          })),
          morePage: hot.length > 10 ? 'hot-search' : '',
        });
      }
      return { title: t('Charts'), sections };
    }
    if (page === 'purchased') return purchasedBrowsePage();
    if (page === 'me') return myPage(profile);
    if (page && page.startsWith('shelf:')) {
      const shelf = resolveShelf(page.slice(6));
      return {
        title: shelf.title,
        subtitle: t('Recommended Songs'),
        description: shelfDescription(shelf.tracks),
        sections: [{ tracks: [...shelf.tracks] }],
      };
    }
    unavailable('Unknown browse page');
  }

  async function dissInfoPlaylist(id) {
    const pageSize = 1000;
    const fetchPage = async begin => {
      const data = await rpc('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
        disstid: Number(id), userinfo: 1, tag: 1, orderlist: 1,
        song_begin: begin, song_num: pageSize, onlysonglist: 0, enc_host_uin: '',
      });
      if ((data.code != null && Number(data.code) !== 0) || (data.subcode != null && Number(data.subcode) !== 0)) {
        throw new Error(`QQ Music dissInfo: ${data.code || data.subcode}`);
      }
      const entries = Array.isArray(data.songlist) ? data.songlist : null;
      if (!entries) throw new Error('QQ Music: missing playlist song list');
      return {
        data,
        rawCount: entries.length,
        tracks: tracksOf(entries),
        hasMore: data.hasmore === true || Number(data.hasmore) === 1,
      };
    };

    const first = await fetchPage(0);
    const info = first.data.dirinfo || {};
    const title = info.title || '';
    const imageUrl = upgradeCover(info.picurl || '');
    const description = cleanDescription(info.desc || '');
    const owner = info.host_nick || '';
    const total = Number(first.data.total_song_num) || 0;

    const tracks = [];
    const seen = new Set();
    const appendTracks = batch => {
      for (const tr of batch) {
        if (!seen.has(tr.id)) {
          seen.add(tr.id);
          tracks.push(tr);
        }
      }
    };
    appendTracks(first.tracks);
    let rawOffset = first.rawCount;

    let done = !first.hasMore || !first.rawCount || (total > 0 && rawOffset >= total);
    let nextPage = 1;
    // Prefetch remaining pages concurrently (up to 4 workers, matching Lilt's playlist_paging.go).
    if (!done && first.rawCount >= pageSize && total > pageSize) {
      const extraPages = Math.min(Math.ceil((total - pageSize) / pageSize), 9);
      const offsets = [];
      for (let i = 1; i <= extraPages; i++) offsets.push(i * pageSize);
      const results = new Array(offsets.length);
      let cursor = 0;
      let stopAt = offsets.length;
      const worker = async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= stopAt) return;
          try {
            const page = await fetchPage(offsets[idx]);
            results[idx] = { page };
            if (!page.hasMore || page.rawCount < pageSize) stopAt = Math.min(stopAt, idx + 1);
          } catch (err) {
            results[idx] = { err };
            stopAt = Math.min(stopAt, idx + 1);
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, offsets.length) }, worker));
      for (let i = 0; i < stopAt; i++) {
        const res = results[i];
        if (!res) break;
        if (res.err) throw res.err;
        nextPage++;
        if (!res.page.rawCount || (tracks.length && res.page.tracks.length && res.page.tracks[0].id === tracks[0].id)) {
          done = true;
          break;
        }
        appendTracks(res.page.tracks);
        rawOffset += res.page.rawCount;
        if (!res.page.hasMore || (total > 0 && rawOffset >= total)) {
          done = true;
          break;
        }
        // A short page shifts offsets off the fixed prefetch grid; let the sequential loop continue from rawOffset.
        if (res.page.rawCount < pageSize) {
          break;
        }
      }
    }

    for (let page = nextPage; !done && page < 10; page++) {
      const next = await fetchPage(rawOffset);
      if (!next.rawCount || (tracks.length && next.tracks.length && next.tracks[0].id === tracks[0].id)) break;
      appendTracks(next.tracks);
      rawOffset += next.rawCount;
      if (!next.hasMore || (total > 0 && rawOffset >= total)) break;
    }

    if (!title && !tracks.length) unavailable('Playlist not found');
    const trackCount = total || tracks.length;
    if (!tracks.length && trackCount > 0) unavailable('Playlist songs are unavailable');
    return { id: String(id), name: title, imageUrl, description, owner, trackCount, tracks };
  }

  function shelfDescription(tracks) {
    const names = [];
    const seen = new Set();
    for (const tr of tracks) {
      const artist = tr.artists?.[0]?.name;
      if (artist && !seen.has(artist)) {
        seen.add(artist);
        names.push(artist);
        if (names.length >= 6) break;
      }
    }
    return names.join(' / ');
  }

  function resolveShelf(key) {
    const s = qqReadSession();
    const owner = idOf(s?.musicid);
    if (!s || !owner || !key) unavailable('Recommendation list expired');
    let shelf = shelfCache.get(key);
    if ((!shelf || shelf.owner !== owner) && typeof storage?.get === 'function') {
      try {
        const saved = storage.get(SHELF_STORAGE_KEY);
        if (
          saved &&
          saved.owner === owner &&
          Number.isFinite(Number(saved.savedAt)) &&
          Date.now() - Number(saved.savedAt) < SHELF_STORAGE_TTL_MS &&
          Array.isArray(saved.items)
        ) {
          const hit = saved.items.find(item => item && item.key === key && Array.isArray(item.tracks) && item.tracks.length);
          if (hit) {
            shelf = { key: hit.key, title: hit.title, tracks: hit.tracks, owner };
            rememberShelf(shelf);
          }
        }
      } catch { /* ignore storage errors */ }
    }
    if (!shelf || shelf.owner !== owner) {
      unavailable('Recommendation list expired');
    }
    shelfCache.delete(key);
    shelfCache.set(key, shelf);
    return shelf;
  }

  async function playlist({ id }) {
    id = idOf(id);
    if (id.startsWith('shelf:')) {
      const shelf = resolveShelf(id.slice(6));
      const cover = shelf.tracks.find(tr => tr.album?.imageUrl)?.album?.imageUrl || '';
      return {
        id,
        name: shelf.title,
        imageUrl: cover,
        owner: t('Recommended Songs'),
        description: shelfDescription(shelf.tracks),
        trackCount: shelf.tracks.length,
        mine: true,
        fixed: true,
        tracks: [...shelf.tracks],
      };
    }
    if (id.startsWith('chart:')) {
      const topid = id.slice(6);
      if (!/^[1-9]\d*$/.test(topid) || !Number.isSafeInteger(Number(topid))) unavailable('Invalid chart ID');
      const data = await rpc('musicToplist.ToplistInfoServer', 'GetDetail', { topid: Number(topid), offset: 0, num: 100, period: '' }, pc);
      const info = data.data || {};
      if (Number(info.recType) !== 10005) unavailable('This chart is not a song chart');
      const tracks = tracksOf(list(data.songInfoList, 'chart songs'));
      if (!tracks.length) unavailable('Chart songs are unavailable');
      const updated = info.updateTime ? `${info.updateTime} ${t('Updated')}` : cleanDescription(info.updateTips || '');
      const owner = [t('QQ Music Charts'), updated].filter(Boolean).join(' · ');
      return {
        id,
        name: info.title || '',
        imageUrl: upgradeCover(info.headPicUrl || info.frontPicUrl || ''),
        description: cleanDescription(info.intro || ''),
        owner,
        trackCount: Number(info.totalNum) || tracks.length,
        mine: true,
        fixed: true,
        tracks,
      };
    }
    if (!/^[1-9]\d*$/.test(id)) unavailable('Invalid playlist ID');
    try {
      const data = await cgi('/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg', {
        disstid: id, type: '1', json: '1', utf8: '1', onlysong: '0', new_format: '1',
      });
      const info = list(data.cdlist, 'playlist details')[0];
      if (!info) unavailable('Playlist not found');
      const tracks = tracksOf(list(info.songlist, 'playlist songs'));
      const trackCount = Number(info.total_song_num || info.songnum) || tracks.length;
      if (!tracks.length && trackCount > 0) unavailable('Playlist songs are unavailable');
      return {
        id,
        name: info.dissname || info.title || '',
        imageUrl: upgradeCover(info.logo || info.picurl || ''),
        description: cleanDescription(info.desc || ''),
        owner: info.nickname || info.nick || '',
        trackCount,
        tracks,
      };
    } catch (publicErr) {
      // Fallback to uniform_get_Dissinfo for algorithmic or privacy-restricted lists (matching Lilt).
      try {
        return await dissInfoPlaylist(id);
      } catch {
        throw publicErr;
      }
    }
  }

  async function searchPlaylists({ query, offset = 0 }) {
    query = query.trim();
    if (!query) return { playlists: [], more: false };
    const size = 20;
    if (!offset) searchPages.set(query, new Map());
    const pages = searchPages.get(query);
    const page = pages?.get(offset) || Math.floor(Math.max(0, offset) / size) + 1;
    const data = await rpc('music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
      query, search_type: 3, num_per_page: size, page_num: page,
    }, { ct: 11, cv: 0, uin: '0', format: 'json' });
    if (data.code) throw new Error(`QQ Music search: ${data.code}`);
    const entries = list(data.body?.songlist?.list, 'playlist search results');
    if (!data.meta) throw new Error('QQ Music: missing search metadata');
    if (!entries.length && Number(data.meta.is_filter) < 0) throw new Error('QQ Music search was filtered; try again later');
    const playlists = entries.map(item => ({
      id: idOf(item.dissid),
      name: item.dissname || '',
      imageUrl: upgradeCover(item.imgurl || ''),
      description: cleanDescription(item.introduction || ''),
      trackCount: Number(item.song_count) || 0,
      owner: item.creator?.name || '',
    })).filter(item => /^[1-9]\d*$/.test(item.id));
    const more = playlists.length > 0 && page * size < Number(data.meta.sum || 0);
    if (more && pages) pages.set(offset + playlists.length, page + 1);
    return { playlists, more };
  }

  function commentWK17(s) {
    return {
      comm: { ct: 20, cv: 2276, platform: 'wk_v17', format: 'json', guid: sharedCommentGuid, uin: s.musicid },
      headers: { Cookie: `uin=o${s.musicid}; qm_keyst=${s.musickey}; qqmusic_key=${s.musickey}` },
    };
  }

  async function readCommentRPC(method, param) {
    const s = typeof activeSession === 'function' ? await activeSession() : qqReadSession();
    if (s && typeof rpcRaw === 'function') {
      const send = cur => {
        const { comm, headers } = commentWK17(cur);
        return rpcRaw('music.globalComment.CommentRead', method, param, comm, headers);
      };
      try {
        return await send(s);
      } catch (err) {
        if (err.qqGlobalCode === 0 && [1000, 104400, 104401].includes(err.qqCode)) {
          if (typeof refreshSession === 'function') {
            try {
              const refreshed = await refreshSession(s);
              if (refreshed) return await send(refreshed);
            } catch { /* Fall through to anonymous read below. */ }
          }
        } else {
          throw err;
        }
      }
    }
    if (typeof rpcRaw === 'function') {
      return rpcRaw('music.globalComment.CommentRead', method, param, pc, {});
    }
    return rpc('music.globalComment.CommentRead', method, param, pc);
  }

  function mapComment(item) {
    const mapped = {
      id: idOf(item.CmId),
      author: item.Nick || '',
      avatarUrl: upgradeCover(item.Avatar || ''),
      text: decodeEntities(item.Content || ''),
      time: (Number(item.PubTime) || 0) * 1000,
      likes: Number(item.PraiseNum) || 0,
    };
    if (item.IsPraised === true || Number(item.IsPraised) === 1) mapped.liked = true;
    return mapped;
  }

  async function comments({ trackId, offset = 0 }) {
    const epoch = shelfCacheEpoch;
    const key = idOf(trackId);
    if (!key || !Number.isInteger(offset) || offset < 0) unavailable('Invalid comment request');
    let cursor = offset ? cursors.get(key)?.get(offset) : null;
    if (offset && !cursor) unavailable('Comment cursor expired; reopen comments');
    if (!cursor) {
      const cached = knownTrack(key);
      let thread = cached?.songId ? String(cached.songId) : '';
      if (!/^[1-9]\d*$/.test(thread)) {
        const detail = await rpc('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_type: 0, song_mid: key, song_id: '0' });
        const song = detail.track_info;
        if (!song || (song.mid || song.songmid) !== key || !/^[1-9]\d*$/.test(idOf(song.id || song.songid))) {
          unavailable('Song comment ID is unavailable');
        }
        thread = idOf(song.id || song.songid);
      }
      cursor = { thread, sequence: '', page: 0, total: 0, version: '0', seen: new Set() };
    }

    const seen = new Set(cursor.seen);
    const hotComments = [];
    let hotPromise = null;
    if (offset === 0 && enableHotComments) {
      hotPromise = readCommentRPC('GetHotCommentList', {
        BizType: 1, BizId: cursor.thread, PageSize: 15, PageNum: 0,
        LastCommentSeqNo: '', PicEnable: 1, HotType: 1, WithAirborne: 0,
      }).catch(() => null);
    }

    let items;
    let more;
    let total;
    do {
      const data = await readCommentRPC('GetNewCommentList', {
        BizType: 1, BizId: cursor.thread, PageSize: 25, PageNum: cursor.page,
        LastCommentSeqNo: cursor.sequence, PicEnable: 1, FromCommentId: '',
        WithHot: 0, LastTotal: cursor.total, LastTotalVer: cursor.version,
      });
      if (hotPromise) {
        const hotData = await hotPromise;
        hotPromise = null;
        for (const entry of Array.isArray(hotData?.CommentList?.Comments) ? hotData.CommentList.Comments : []) {
          const cid = idOf(entry.CmId);
          if (!cid || seen.has(cid)) continue;
          seen.add(cid);
          hotComments.push(mapComment(entry));
        }
      }
      const section = data.CommentList;
      const entries = list(section?.Comments, 'comments');
      const valid = entries.filter(item => idOf(item.CmId));
      if (entries.length && !valid.length) throw new Error('QQ Music: no valid comments');
      items = valid.filter(item => {
        const id = idOf(item.CmId);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      }).map(mapComment);
      const sequence = idOf(entries.length ? entries[entries.length - 1].SeqNo : '');
      more = !!sequence && sequence !== cursor.sequence && (section.HasMore === true || Number(section.HasMore) === 1);
      total = Number(section.Total) || 0;
      cursor = { thread: cursor.thread, sequence, page: cursor.page + 1, total, version: data.TotalVer ?? '0', seen };
    } while (!items.length && !hotComments.length && more);

    const combined = hotComments.length ? [...hotComments, ...items] : items;
    if (epoch === shelfCacheEpoch) {
      let byOffset = offset ? cursors.get(key) : null;
      if (!offset) {
        byOffset = new Map();
        cursors.set(key, byOffset);
      }
      if (more && byOffset) byOffset.set(offset + combined.length, cursor);
    }
    return { comments: combined, total: Math.max(total, combined.length), more };
  }

  async function likeComment({ commentId, on }) {
    const id = String(commentId || '').trim();
    if (!id) throw new Error('Invalid comment ID');
    if (typeof on !== 'boolean') throw new Error('Invalid comment liked state');
    const s = typeof activeSession === 'function' ? await activeSession() : qqReadSession();
    if (!s) needSignIn();
    if (typeof rpcRaw !== 'function') throw new Error('Comment write transport unavailable');
    const send = async cur => {
      const { comm, headers } = commentWK17(cur);
      // Module name must NOT carry a "music." prefix (QQ returns code 500003 if prefixed).
      const data = await rpcRaw(
        'GlobalComment.GlobalCommentWriteServer',
        'UpdateHotComment',
        { comment_id: id, type: on ? 3 : 4, uin: cur.musicid },
        comm,
        headers,
      );
      const code = Number(data?.code);
      const subcode = data?.subcode != null ? Number(data.subcode) : 0;
      if (!Number.isFinite(code) || code !== 0 || subcode !== 0) {
        const err = new Error(`QQ Music likeComment: ${code || subcode}`);
        if (Number.isFinite(code)) {
          err.qqGlobalCode = 0;
          err.qqCode = code || subcode;
        }
        throw err;
      }
    };
    try {
      await send(s);
    } catch (err) {
      if (err.qqGlobalCode === 0 && [1000, 104400, 104401].includes(err.qqCode) && typeof refreshSession === 'function') {
        let refreshed = null;
        try { refreshed = await refreshSession(s); } catch { /* Throw original error below. */ }
        if (refreshed) {
          await send(refreshed);
          return;
        }
      }
      throw err;
    }
  }

  return {
    home,
    browse,
    playlist,
    dissInfoPlaylist,
    comments,
    likeComment,
    searchPlaylists,
    featuredPlaylists,
    charts,
    chartGroups,
    dailySongs,
    recommendedSongShelves,
    purchasedBrowsePage,
    squareTabsWithCovers,
    categoryPlayTracks,
    hotSearches,
    newSongs,
    newAlbums,
    singers,
    officialRadioGroups,
    clearCaches,
  };
}
