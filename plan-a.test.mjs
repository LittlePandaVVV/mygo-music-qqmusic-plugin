import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseFLACStreamInfo, inspectHiResFLAC, selectStreamDomain, rememberTrackRaw, knownTrack, getLoudness, MOBILE_UA } from './media-cache.js';
import { hash33 } from './browse.js';
import { wechatRandom, wechatCookieFetch } from './wechat-host.js';

const storage = new Map();
const settings = new Map();
let calls = [];
let respond;

const envelope = data => ({ code: 0, req_0: { code: 0, data }, req: { code: 0, data } });
const jsonRes = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

globalThis.host = {
  platform: 'darwin',
  arch: 'arm64',
  dir: '.',
  dataDir: '.',
  setting: k => settings.get(k) || '',
  t: x => x,
  language: () => 'en',
  storage: {
    get: k => storage.get(k),
    set: (k, v) => storage.set(k, v),
    remove: k => storage.delete(k),
  },
  crypto: { md5: () => 'mock-md5', aesEcbEncrypt: () => 'mock-aes' },
  signInPrompt: () => {},
  openURL: () => {},
};

globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  calls.push({ url, init });
  return respond(url, init);
};

const plugin = await import(new URL('./index.js', import.meta.url));
const signedSession = { musicid: '12345', musickey: 'Q_test', loginType: 2, encryptUin: 'encUin' };

function makeFlacHeader(sampleRate, channels, bitsPerSample) {
  const buf = new Uint8Array(42);
  buf.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 34], 0); // fLaC + STREAMINFO(34)
  const sr = sampleRate & 0xfffff;
  const ch = (channels - 1) & 0x7;
  const bps = (bitsPerSample - 1) & 0x1f;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0xf) << 4) | (ch << 1) | ((bps >>> 4) & 1);
  buf[21] = (bps & 0xf) << 4;
  return buf;
}

beforeEach(() => {
  calls = [];
  storage.clear();
  settings.clear();
  plugin.clearMediaCaches();
  respond = () => { throw new Error('Unexpected fetch'); };
});

test('track cache skips get_song_detail_yqq and explicit size_flac=0 skips F000 round-trip', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  const fullSong = {
    id: 777,
    mid: 'MID_CACHED',
    title: 'Cached Song',
    interval: 210,
    singer: [{ mid: 'AR1', name: 'Singer' }],
    album: { mid: 'AL1', name: 'Album' },
    file: { media_mid: 'MEDIA_CACHED', size_128mp3: 3000, size_320mp3: 8000, size_flac: 0 },
    volume: { gain: -6.5, peak: 0.92 },
  };
  respond = (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({ body: { song: { list: [fullSong] } }, meta: { sum: 1 } }));
    }
    if (req.method === 'UrlGetVkey') {
      return jsonRes(envelope({
        sip: ['https://aqqmusic.tc.qq.com/'],
        midurlinfo: [{ songmid: 'MID_CACHED', purl: 'M800MID_CACHEDMEDIA_CACHED.mp3?vkey=ok' }],
      }));
    }
    throw new Error(`Unexpected RPC: ${req.method}`);
  };

  await plugin.search({ query: 'Cached', kind: 'tracks', offset: 0 });
  calls = [];

  const stream = await plugin.stream({ id: 'MID_CACHED', quality: 'lossless' });
  // Only ONE RPC call (UrlGetVkey for M800) — skipped both get_song_detail_yqq and F000!
  assert.equal(calls.length, 1);
  const req = JSON.parse(calls[0].init.body).req_0;
  assert.equal(req.method, 'UrlGetVkey');
  assert.equal(req.param.filename[0], 'M800MID_CACHEDMEDIA_CACHED.mp3');
  assert.equal(stream.quality, 'high');
  assert.equal(stream.size, 8000);
  assert.equal(stream.gain, -6.5);
  assert.equal(stream.peak, 0.92);
  assert.equal(stream.headers['User-Agent'], MOBILE_UA);
});

test('CDN selection falls back to sjy6 probe and GetCdnDispatch when sip is empty or ws-only', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  let sjy6Ok = false;
  respond = (url, init) => {
    if (url.startsWith('http://sjy6.stream.qqmusic.qq.com/')) {
      return new Response('', { status: sjy6Ok ? 206 : 503 });
    }
    if (url.startsWith('http://fast.stream.qqmusic.qq.com/')) {
      assert.equal(init.headers.Range, 'bytes=0-0');
      return new Response('x', { status: 206 });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'get_song_detail_yqq') {
      return jsonRes(envelope({ track_info: { mid: 'MID_CDN', file: { media_mid: 'M1', size_128mp3: 1000 } } }));
    }
    if (req.method === 'UrlGetVkey') {
      return jsonRes(envelope({
        sip: ['http://ws.stream.qqmusic.qq.com/'],
        midurlinfo: [{ songmid: 'MID_CDN', purl: 'M500MID_CDNM1.mp3?vkey=1' }],
      }));
    }
    if (req.method === 'GetCdnDispatch') {
      return jsonRes(envelope({ sip: ['http://fast.stream.qqmusic.qq.com/'] }));
    }
    throw new Error(`Unexpected fetch: ${url} ${init?.body || ''}`);
  };

  const first = await plugin.stream({ id: 'MID_CDN', quality: 'standard' });
  assert.equal(first.url, 'http://fast.stream.qqmusic.qq.com/M500MID_CDNM1.mp3?vkey=1');

  // Second play reuses cached auto CDN without re-probing GetCdnDispatch.
  const dispatchCallsBefore = calls.filter(c => c.init?.body?.includes('GetCdnDispatch')).length;
  const second = await plugin.stream({ id: 'MID_CDN', quality: 'standard' });
  assert.equal(second.url, first.url);
  assert.equal(calls.filter(c => c.init?.body?.includes('GetCdnDispatch')).length, dispatchCallsBefore);

  // Clearing media caches allows re-probing sjy6 when reachable.
  sjy6Ok = true;
  plugin.clearMediaCaches();
  const third = await plugin.stream({ id: 'MID_CDN', quality: 'standard' });
  assert.equal(third.url, 'http://sjy6.stream.qqmusic.qq.com/M500MID_CDNM1.mp3?vkey=1');
});

test('Hi-Res mode automatically verifies 24-bit FLAC STREAMINFO when size_hires > 0 and falls back to F000 when 16-bit', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  assert.deepEqual(parseFLACStreamInfo(makeFlacHeader(96000, 2, 24)), { sampleRate: 96000, channels: 2, bitsPerSample: 24 });

  let serveBits = 24;
  respond = (url, init) => {
    if (url.includes('RS01MID_HRMEDIA_HR.flac')) {
      return new Response(makeFlacHeader(96000, 2, serveBits), {
        status: 206,
        headers: { 'content-range': 'bytes 0-41/12345678' },
      });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'get_song_detail_yqq') {
      return jsonRes(envelope({ track_info: { mid: 'MID_HR', file: { media_mid: 'MEDIA_HR', size_flac: 5000000, size_hires: 9000000 } } }));
    }
    if (req.method === 'CgiGetVkey') {
      return jsonRes(envelope({
        sip: ['https://aqqmusic.tc.qq.com/'],
        midurlinfo: [{ songmid: 'MID_HR', purl: 'RS01MID_HRMEDIA_HR.flac?vkey=hr' }],
      }));
    }
    if (req.method === 'UrlGetVkey') {
      return jsonRes(envelope({
        sip: ['https://aqqmusic.tc.qq.com/'],
        midurlinfo: [{ songmid: 'MID_HR', purl: 'F000MID_HRMEDIA_HR.flac?vkey=sq' }],
      }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };

  const hires = await plugin.stream({ id: 'MID_HR', quality: 'lossless' });
  assert.match(hires.url, /RS01MID_HRMEDIA_HR\.flac/);
  assert.equal(hires.size, 12345678);

  // When CDN returns 16-bit FLAC disguised as RS01, fall back to F000.
  serveBits = 16;
  const fallback = await plugin.stream({ id: 'MID_HR', quality: 'lossless' });
  assert.match(fallback.url, /F000MID_HRMEDIA_HR\.flac/);
  assert.equal(fallback.size, 5000000);

  // Second consecutive RS01 failure opens the Hi-Res cooldown so the next play skips CgiGetVkey(RS01) directly.
  await plugin.stream({ id: 'MID_HR', quality: 'lossless' });
  calls = [];
  const cooled = await plugin.stream({ id: 'MID_HR', quality: 'lossless' });
  assert.match(cooled.url, /F000MID_HRMEDIA_HR\.flac/);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).req_0.method, 'UrlGetVkey');
});

test('WeChat session auto-refreshes transparently on RPC credential rejection', async () => {
  const wechat = {
    musicid: '55555',
    musickey: 'W_old',
    loginType: 1,
    refresh_key: 'rk',
    device: { androidId: 'a', openUdid: 'u', imei: '1', qimei: 'q16', qimei36: 'q36', uid: '1', sid: '2' },
  };
  storage.set('qqmusic.auth.v1', wechat);
  let attempts = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_new', loginType: 1 } } });
    }
    attempts++;
    if (attempts === 1) {
      assert.equal(body.comm.authst, 'W_old');
      return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    }
    assert.equal(body.comm.authst, 'W_new');
    return jsonRes(envelope({ m_fan: { song1: true } }));
  };

  const res = await plugin.isLiked({ ids: ['song1'] });
  assert.deepEqual(res, { song1: true });
  assert.equal(plugin.qqReadSession().musickey, 'W_new');
  assert.equal(attempts, 2);
});

test('signed-in home deduplicates Daily 30, renders top 3 song shelves as 6-track rows, and omits Music Hall sections', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  const mkSong = (id, mid, title) => ({
    id, mid, title, interval: 180,
    singer: [{ mid: 'AR', name: 'Artist' }],
    album: { mid: `AL${id}`, name: 'Album' },
  });
  respond = (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'uniform_get_Dissinfo') {
      return jsonRes(envelope({ songlist: [mkSong(1, 'DAILY1', 'Daily Track')] }));
    }
    if (req.method === 'get_recommend_feed') {
      const body = JSON.parse(init.body);
      if (body.comm.platform === 'wk_v17') {
        if (req.param.page === 1) {
          return jsonRes(envelope({
            retcode: 0,
            load_mark: 0,
            v_shelf: [{
              id: 207,
              title_template: 'Based on 「{String}」',
              title_content: 'Jay',
              miscellany: { songList: '10,11,12,13' },
              v_niche: [{ v_card: [{ id: '10', type: 200 }] }],
            }],
          }));
        }
        // Page 2 returns a duplicate-title shelf (should merge into page 1) plus 3 distinct shelves (Home caps at 3).
        return jsonRes(envelope({
          retcode: 0,
          load_mark: -1,
          v_shelf: [
            {
              id: 207,
              title_template: 'Based on 「{String}」',
              title_content: 'Jay',
              miscellany: { songList: '13,14,15,16' },
              v_niche: [{ v_card: [{ id: '14', type: 200 }] }],
            },
            {
              id: 207,
              title_template: 'Night Drive 「{String}」',
              title_content: 'Pop',
              miscellany: { songList: '17,18' },
              v_niche: [{ v_card: [{ id: '17', type: 200 }] }],
            },
            {
              id: 207,
              title_content: 'Chill Beats',
              miscellany: { songList: '19,20' },
              v_niche: [{ v_card: [{ id: '19', type: 200 }] }],
            },
            {
              id: 207,
              title_content: 'Overflow Shelf',
              miscellany: { songList: '21,22' },
              v_niche: [{ v_card: [{ id: '21', type: 200 }] }],
            },
          ],
        }));
      }
      return jsonRes(envelope({
        retcode: 0,
        v_shelf: [{
          v_niche: [{
            v_card: [
              { id: '501', type: 500, subtype: 510, jumptype: 10014, title: '每日30首', cover: 'daily30.jpg' },
              { id: '502', type: 500, subtype: 0, jumptype: 10014, title: 'Late Night Mix', cover: 'mix.jpg' },
            ],
          }],
        }],
      }));
    }
    if (req.method === 'CgiGetTrackInfo') {
      return jsonRes(envelope({ tracks: Array.from({ length: 13 }, (_, i) => mkSong(10 + i, `S${10 + i}`, `Song ${10 + i}`)) }));
    }
    if (req.method === 'GetRecommendFeed') {
      return jsonRes(envelope({ List: [{ Playlist: { basic: { tid: 801, title: 'Featured' } } }] }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const page = await plugin.home();
  assert.equal(page.sections[0].title, 'Daily Picks');
  assert.equal(page.sections[0].tracks[0].id, 'DAILY1');
  // Duplicate-title shelves across pages are merged and top 3 shelves render right below Daily Picks as native track rows (max 6 tracks + See All).
  assert.deepEqual(
    page.sections.slice(1, 4).map(s => s.title),
    ['Based on Jay', 'Night Drive Pop', 'Chill Beats'],
  );
  assert.equal(page.sections[1].tracks.length, 6);
  assert.equal(page.sections[1].tracks[0].id, 'S10');
  assert.match(page.sections[1].tracks[0].album.imageUrl, /T002R800x800M000AL10\.jpg/);
  const firstShelfId = page.sections[1].morePage;
  const secondShelfId = page.sections[2].morePage;
  assert.match(firstShelfId, /^shelf:[0-9a-f]{16}$/);
  assert.match(secondShelfId, /^shelf:[0-9a-f]{16}$/);
  assert.notEqual(firstShelfId, secondShelfId);
  // Daily 30 (subtype 510) is excluded because Daily Picks hero card already shows it;
  // Recommended for You follows the 3 recommended song shelves.
  assert.equal(page.sections[4].title, 'Recommended for You');
  assert.deepEqual(page.sections[4].playlists.map(p => p.id), ['502']);
  assert.equal(page.sections[4].morePage, 'square');
  assert.equal(page.sections.length, 5);

  // Clicking See All (browse) returns all 7 tracks plus artist summary from cache without extra requests.
  calls = [];
  const shelfPage = await plugin.browse({ page: firstShelfId });
  assert.equal(shelfPage.title, 'Based on Jay');
  assert.equal(shelfPage.subtitle, 'Recommended Songs');
  assert.equal(shelfPage.description, 'Artist');
  assert.equal(shelfPage.sections[0].tracks.length, 7);
  assert.equal(calls.length, 0);

  // Opening the shelf via playlist() remains supported for backward compatibility.
  const shelfPl = await plugin.playlist({ id: firstShelfId });
  assert.equal(shelfPl.name, 'Based on Jay');
  assert.equal(shelfPl.mine, true);
  assert.equal(shelfPl.fixed, true);
  assert.equal(shelfPl.tracks.length, 7);
  assert.equal(calls.length, 0);
});

test('recommended song shelf cards never play the wrong playlist across reorder, cache clear, account switch, or concurrent refresh', async () => {
  const acctA = { musicid: '11111', musickey: 'QA_key', loginType: 2, encryptUin: 'encA' };
  const acctB = { musicid: '22222', musickey: 'QB_key', loginType: 2, encryptUin: 'encB' };
  const mkSong = (id, mid, title) => ({
    id, mid, title, interval: 180,
    singer: [{ mid: `AR${id}`, name: `Artist ${id}` }],
    album: { mid: `AL${id}`, name: `Album ${id}` },
  });
  const shelfReply = list => jsonRes(envelope({
    retcode: 0,
    load_mark: -1,
    v_shelf: list.map(s => ({
      id: 207,
      title_content: s.title,
      miscellany: { songList: s.ids.join(',') },
      v_niche: [{ v_card: s.ids.map(id => ({ id: String(id), type: 200 })) }],
    })),
  }));

  // 1. Recommendation reorder & replacement: old card IDs still resolve to their exact original playlists.
  storage.set('qqmusic.auth.v1', acctA);
  let feedCall = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      feedCall++;
      if (feedCall === 1) {
        return shelfReply([
          { title: 'Based on Jay', ids: [10, 11] },
          { title: 'Night Drive', ids: [20, 21] },
        ]);
      }
      if (feedCall === 2) {
        // Reordered + same title with replaced songs
        return shelfReply([
          { title: 'Night Drive', ids: [20, 21] },
          { title: 'Based on Jay', ids: [12, 13] },
        ]);
      }
      return shelfReply([{ title: 'Totally New Jazz', ids: [90, 91] }]);
    }
    if (req.method === 'CgiGetTrackInfo') {
      return jsonRes(envelope({ tracks: req.param.ids.map(id => mkSong(id, `S${id}`, `Song ${id}`)) }));
    }
    if (req.method === 'GetLoginUserInfo') {
      return jsonRes(envelope({ info: { nick: `User ${body.comm.qq}` } }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const home1 = await plugin.home();
  const [jayOld, nightOld] = home1.sections;
  const home2 = await plugin.home();
  const [nightNew, jayNew] = home2.sections;

  // Identical shelf keeps the same stable ID even after moving index; changed tracklist gets a distinct ID.
  assert.equal(nightNew.morePage, nightOld.morePage);
  assert.notEqual(jayNew.morePage, jayOld.morePage);

  calls = [];
  const jayOldPl = await plugin.playlist({ id: jayOld.morePage });
  assert.equal(jayOldPl.name, 'Based on Jay');
  assert.deepEqual(jayOldPl.tracks.map(t => t.id), ['S10', 'S11']);
  const jayOldBrowse = await plugin.browse({ page: jayOld.morePage });
  assert.equal(jayOldBrowse.title, 'Based on Jay');
  assert.deepEqual(jayOldBrowse.sections[0].tracks.map(t => t.id), ['S10', 'S11']);
  const jayNewPl = await plugin.playlist({ id: jayNew.morePage });
  assert.deepEqual(jayNewPl.tracks.map(t => t.id), ['S12', 'S13']);
  assert.equal(calls.length, 0);

  // 2. Cache clear: old shelf expires cleanly instead of refetching and playing an unrelated recommendation list.
  plugin.clearMediaCaches();
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: jayOld.morePage }), { code: 'unavailable' });
  await assert.rejects(() => plugin.browse({ page: jayOld.morePage }), { code: 'unavailable' });
  await assert.rejects(() => plugin.playlist({ id: 'shelf:0' }), { code: 'unavailable' });
  assert.equal(calls.length, 0);

  // 3. Account switch (signOut + signIn, direct qqFinishSignIn, and credential revocation):
  //    Account A's shelves never resolve to Account B's shelves or leak Account A's cached shelves.
  let userFeed = uin => (uin === '11111'
    ? [{ title: 'Shared Title', ids: [101, 102] }]
    : [{ title: 'Shared Title', ids: [101, 102] }]);
  let rejectAuth = false;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'GetLoginUserInfo') {
      if (rejectAuth) return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
      return jsonRes(envelope({ info: { nick: `User ${body.comm.qq}` } }));
    }
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      return shelfReply(userFeed(body.comm.qq));
    }
    if (req.method === 'CgiGetTrackInfo') {
      return jsonRes(envelope({ tracks: req.param.ids.map(id => mkSong(id, `S${id}`, `Song ${id}`)) }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  await plugin.qqFinishSignIn(acctA);
  const homeA = await plugin.home();
  const cardA = homeA.sections[0].morePage;

  // 3a. Direct qqFinishSignIn to Account B (without calling signOut first) invalidates Account A's shelf cache.
  await plugin.qqFinishSignIn(acctB);
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: cardA }), { code: 'unavailable' });
  await assert.rejects(() => plugin.browse({ page: cardA }), { code: 'unavailable' });
  assert.equal(calls.length, 0);

  // Even when Account B loads Home with the exact same title and song IDs, its key is scoped to Account B.
  const homeB = await plugin.home();
  const cardB = homeB.sections[0].morePage;
  assert.notEqual(cardB, cardA);
  await assert.rejects(() => plugin.playlist({ id: cardA }), { code: 'unavailable' });
  assert.deepEqual((await plugin.playlist({ id: cardB })).tracks.map(t => t.id), ['S101', 'S102']);

  // 3b. signOut + signIn B also rejects Account A's shelf with zero refetches.
  plugin.signOut();
  await plugin.qqFinishSignIn(acctA);
  const cardA2 = (await plugin.home()).sections[0].morePage;
  plugin.signOut();
  await plugin.qqFinishSignIn(acctB);
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: cardA2 }), { code: 'unavailable' });
  assert.equal(calls.length, 0);

  // 3c. Direct session swap in storage (bypassing signOut/qqFinishSignIn) is still blocked by owner check.
  await plugin.qqFinishSignIn(acctA);
  const cardA3 = (await plugin.home()).sections[0].morePage;
  storage.set('qqmusic.auth.v1', acctB);
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: cardA3 }), { code: 'unavailable' });
  await assert.rejects(() => plugin.browse({ page: cardA3 }), { code: 'unavailable' });
  assert.equal(calls.length, 0);

  // 3d. Account credential revocation via account() also clears cached shelves.
  await plugin.qqFinishSignIn(acctA);
  const cardA4 = (await plugin.home()).sections[0].morePage;
  rejectAuth = true;
  assert.equal(await plugin.account(), null);
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: cardA4 }), { code: 'unavailable' });
  assert.equal(calls.length, 0);
  rejectAuth = false;

  // 4. Concurrent refreshes:
  // 4a. Slow older refresh finishing after a fast newer refresh does not overwrite the newer shelf's cache.
  await plugin.qqFinishSignIn(acctA);
  let markOldInFlight;
  let releaseOld;
  const oldInFlight = new Promise(resolve => { markOldInFlight = resolve; });
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  let concurrentFeed = 0;
  respond = async (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      concurrentFeed++;
      return shelfReply(concurrentFeed === 1
        ? [{ title: 'Stale Old Mix', ids: [301, 302] }]
        : [{ title: 'Fresh New Mix', ids: [401, 402] }]);
    }
    if (req.method === 'CgiGetTrackInfo') {
      if (req.param.ids[0] === 301) {
        markOldInFlight();
        await oldGate;
      }
      return jsonRes(envelope({ tracks: req.param.ids.map(id => mkSong(id, `S${id}`, `Song ${id}`)) }));
    }
    if (req.method === 'GetLoginUserInfo') {
      return jsonRes(envelope({ info: { nick: `User ${body.comm.qq}` } }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const slowHomePromise = plugin.home();
  await oldInFlight;
  const fastHomePromise = plugin.home();
  const fastHome = await fastHomePromise;
  const freshCard = fastHome.sections[0].morePage;
  releaseOld();
  const slowHome = await slowHomePromise;
  const staleCard = slowHome.sections[0].morePage;

  calls = [];
  const freshPl = await plugin.playlist({ id: freshCard });
  assert.equal(freshPl.name, 'Fresh New Mix');
  assert.deepEqual(freshPl.tracks.map(t => t.id), ['S401', 'S402']);
  const stalePl = await plugin.playlist({ id: staleCard });
  assert.equal(stalePl.name, 'Stale Old Mix');
  assert.deepEqual(stalePl.tracks.map(t => t.id), ['S301', 'S302']);
  assert.equal(calls.length, 0);

  // 4b. In-flight refresh started under Account A completing after switching to Account B does not poison cache.
  let markInFlightA;
  let releaseInFlightA;
  const enteredInFlightA = new Promise(resolve => { markInFlightA = resolve; });
  const inFlightGate = new Promise(resolve => { releaseInFlightA = resolve; });
  respond = async (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      return shelfReply(body.comm.qq === '11111'
        ? [{ title: 'In-Flight A Mix', ids: [501, 502] }]
        : [{ title: 'Active B Mix', ids: [601, 602] }]);
    }
    if (req.method === 'CgiGetTrackInfo') {
      if (req.param.ids[0] === 501) {
        markInFlightA();
        await inFlightGate;
      }
      return jsonRes(envelope({ tracks: req.param.ids.map(id => mkSong(id, `S${id}`, `Song ${id}`)) }));
    }
    if (req.method === 'GetLoginUserInfo') {
      return jsonRes(envelope({ info: { nick: `User ${body.comm.qq}` } }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const inFlightA = plugin.home();
  await enteredInFlightA;
  await plugin.qqFinishSignIn(acctB);
  const activeHomeB = await plugin.home();
  const activeCardB = activeHomeB.sections[0].morePage;
  releaseInFlightA();
  const droppedHomeA = await inFlightA;
  assert.ok(!droppedHomeA.sections.some(sec => sec.morePage?.startsWith('shelf:')));
  assert.deepEqual((await plugin.playlist({ id: activeCardB })).tracks.map(t => t.id), ['S601', 'S602']);

  // 4c. In-flight refresh completing after clearMediaCaches() does not repopulate cleared shelfCache.
  let pauseClearRace = false;
  let markClearRace;
  let releaseClearRace;
  const enteredClearRace = new Promise(resolve => { markClearRace = resolve; });
  const clearRaceGate = new Promise(resolve => { releaseClearRace = resolve; });
  respond = async (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      return shelfReply([{ title: 'Pre-Clear Mix', ids: [701, 702] }]);
    }
    if (req.method === 'CgiGetTrackInfo') {
      if (pauseClearRace) {
        markClearRace();
        await clearRaceGate;
      }
      return jsonRes(envelope({ tracks: req.param.ids.map(id => mkSong(id, `S${id}`, `Song ${id}`)) }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const beforeClearCard = (await plugin.home()).sections[0].morePage;
  pauseClearRace = true;
  const preClearHomePromise = plugin.home();
  await enteredClearRace;
  plugin.clearMediaCaches();
  releaseClearRace();
  const preClearHome = await preClearHomePromise;
  assert.ok(!preClearHome.sections.some(sec => sec.morePage?.startsWith('shelf:')));
  calls = [];
  await assert.rejects(() => plugin.playlist({ id: beforeClearCard }), { code: 'unavailable' });
  assert.equal(calls.length, 0);
});

test('playlist square, categories, grouped charts, purchased music and My Page browse routes work', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  respond = (url, init) => {
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) {
      const type = new URL(url).searchParams.get('type');
      if (type === '2') {
        return jsonRes({ code: 0, data: { total: 1, songlist: [{ id: 9, mid: 'BUY_S1', title: 'Bought Song', interval: 200, album: { mid: 'A1', name: 'Al' }, singer: [{ mid: 'S1', name: 'Ar' }] }] } });
      }
      return jsonRes({ code: 0, data: { total: 1, albumlist: [{ albummid: 'BUY_A1', albumname: 'Bought Album', release_time: '2025-01-01' }] } });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'GetSquareTab') {
      return jsonRes(envelope({ List: [{ TagID: -1, TagName: 'Rec', TagType: 1 }, { TagID: 3317, TagName: 'Official', TagType: 2 }, { TagID: 9527, TagName: 'AI', TagType: 5 }] }));
    }
    if (req.method === 'GetRecommendWhole') {
      return jsonRes(envelope({
        HeadRsp: { List: [{ basic: { tid: 10, title: 'Official Pick' } }] },
        FeedRsp: { List: [{ basic: { tid: 11, title: 'Square Feed' } }] },
      }));
    }
    if (req.method === 'GetAllTag') {
      return jsonRes(envelope({ v_group: [{ group_name: 'Mood', v_item: [{ id: 52, name: 'Happy' }] }] }));
    }
    if (req.method === 'get_category_basic') {
      return jsonRes(envelope({ category: { name: 'Official', v_child: [{ id: 100, name: 'Sub' }] } }));
    }
    if (req.method === 'get_category_content') {
      return jsonRes(envelope({ content: { v_item: [{ basic: { tid: 20, title: 'Cat List' } }] } }));
    }
    if (req.method === 'get_ai_category_content') {
      return jsonRes(envelope({ content: { v_item: [{ basic: { tid: 21, title: 'AI List' } }] } }));
    }
    if (req.method === 'GetAll') {
      return jsonRes(envelope({ group: [{ groupName: 'Peak Charts', toplist: [{ topId: 4, recType: 10005, title: 'Pop' }] }] }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };

  const sq = await plugin.browse({ page: 'square' });
  assert.equal(sq.sections[0].links[0].page, 'square-cat:3317:0:Official');
  assert.equal(sq.sections[0].links[1].page, 'square-cat:9527:1:AI');
  assert.equal(sq.sections[1].playlists[0].id, '10');
  assert.equal(sq.sections[2].playlists[0].id, '11');

  const tags = await plugin.browse({ page: 'square-tags' });
  assert.equal(tags.sections[0].title, 'Mood');
  assert.equal(tags.sections[0].links[0].page, 'square-cat:52:0:Happy');

  const cat = await plugin.browse({ page: 'square-cat:3317:0:Official' });
  assert.equal(cat.sections[0].links[0].page, 'square-cat:100:0:Sub');
  assert.equal(cat.sections[1].playlists[0].id, '20');

  const aiCat = await plugin.browse({ page: 'square-cat:9527:1:AI' });
  assert.equal(aiCat.sections[0].playlists[0].id, '21');

  const charts = await plugin.browse({ page: 'charts' });
  assert.equal(charts.sections[0].title, 'Peak Charts');
  assert.equal(charts.sections[0].playlists[0].id, 'chart:4');

  const bought = await plugin.browse({ page: 'purchased' });
  assert.equal(bought.sections[0].tracks[0].id, 'BUY_S1');
  assert.equal(bought.sections[1].albums[0].id, 'BUY_A1');

  const me = await plugin.browse({ page: 'me' });
  assert.equal(me.subtitle, 'QQ 12345');
  assert.ok(me.sections.some(s => s.albums?.[0]?.id === 'BUY_A1'));
});

test('savePlaylist, hot comments + likeComment, played reporting, unavailable bitmask and HD covers', async () => {
  storage.set('qqmusic.auth.v1', signedSession);

  const reported = [];
  respond = (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({
        body: {
          song: {
            list: [
              {
                id: 500, mid: 'NO_RIGHTS', title: 'Gray Song', interval: 100,
                pay: { pay_play: 0, pay_down: 0 }, action: { switch: 1 },
                vs: ['', 'SINGLE_PIC_MID'], album: { mid: '', name: 'Single' }, singer: [],
              },
              {
                id: 501, mid: 'OK_SONG', title: 'Playable Song', interval: 100,
                pay: { pay_play: 0, pay_down: 0 }, action: { switch: 1 << 1 },
                album: { mid: 'ALBUM_HI', name: 'Album' }, singer: [{ mid: 'ART_HI', name: 'Art' }],
              },
            ],
          },
        },
        meta: { sum: 2 },
      }));
    }
    if (req.method === 'FavPlaylist' || req.method === 'CancelFavPlaylist') {
      return jsonRes(envelope({ result: 0, v_failedPlaylistId: [] }));
    }
    if (req.method === 'GetHotCommentList') {
      return jsonRes(envelope({ CommentList: { Total: 2, HasMore: 0, Comments: [{ CmId: 'hot1', Nick: 'Top', Content: 'Hot!', PraiseNum: 99, IsPraised: 1 }] } }));
    }
    if (req.method === 'GetNewCommentList') {
      return jsonRes(envelope({ CommentList: { Total: 2, HasMore: 0, Comments: [{ CmId: 'hot1', Nick: 'Top', Content: 'Hot!' }, { CmId: 'new1', Nick: 'New', Content: 'Fresh' }] } }));
    }
    if (req.method === 'UpdateHotComment') {
      assert.equal(req.module, 'GlobalComment.GlobalCommentWriteServer');
      assert.equal(req.param.type, 3);
      return jsonRes(envelope({ code: 0 }));
    }
    if (req.method === 'ReportPlayRecentlyInfo' || req.method === 'ListeningMusicReport') {
      reported.push(req.method);
      return jsonRes(envelope({ ret: 0, code: 0, timeList: [{ type: 2, code: 0 }] }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const searched = await plugin.search({ query: 'rights', kind: 'tracks', offset: 0 });
  assert.equal(searched.tracks[0].unavailable, true);
  assert.match(searched.tracks[0].album.imageUrl, /T062R800x800M000SINGLE_PIC_MID\.jpg/);
  assert.equal(searched.tracks[1].unavailable, undefined);
  assert.match(searched.tracks[1].album.imageUrl, /T002R800x800M000ALBUM_HI\.jpg/);
  assert.match(searched.tracks[1].artists[0].imageUrl, /T001R800x800M000ART_HI\.jpg/);

  await plugin.savePlaylist({ id: '123456', on: true });
  await plugin.savePlaylist({ id: '123456', on: false });

  // Comments merge hot + new without duplicates, and carry liked=true from IsPraised.
  const cm = await plugin.comments({ trackId: 'OK_SONG' });
  assert.deepEqual(cm.comments.map(c => [c.id, Boolean(c.liked)]), [['hot1', true], ['new1', false]]);

  await plugin.likeComment({ trackId: 'OK_SONG', commentId: 'hot1', on: true });

  // played uses cached songId (501) and reports to both official endpoints.
  await plugin.played({ id: 'OK_SONG' });
  assert.deepEqual(reported.sort(), ['ListeningMusicReport', 'ReportPlayRecentlyInfo']);
});

test('search falls back to legacy client_search_cp when desktop search is filtered', async () => {
  respond = (url, init) => {
    if (url.includes('/soso/fcgi-bin/client_search_cp')) {
      return jsonRes({ code: 0, data: { song: { totalnum: 1, list: [{ mid: 'LEG1', title: 'Legacy Hit', interval: 150, album: { mid: 'A1', name: 'Al' }, singer: [{ mid: 'S1', name: 'Ar' }] }] } } });
    }
    return jsonRes(envelope({ body: { song: { list: [] } }, meta: { sum: 0, is_filter: -9 } }));
  };
  const res = await plugin.search({ query: 'filtered', kind: 'tracks', offset: 0 });
  assert.equal(res.tracks[0].id, 'LEG1');
});

test('plugin.json and dist manifest comply with MyGo Music v0.1.23+ host rules', () => {
  const manifest = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
  const zhCN = JSON.parse(readFileSync(new URL('./locales/zh-CN.json', import.meta.url), 'utf8'));
  assert.equal(manifest.id, 'qqmusic');
  assert.equal(manifest.minAppVersion, '0.1.23');
  assert.equal(manifest.icon, 'icon.png');
  assert.ok(existsSync(new URL('./icon.png', import.meta.url)));
  assert.ok(manifest.permissions.network.includes('*.stream.qqmusic.qq.com'));
  assert.ok(manifest.permissions.network.includes('*.tc.qq.com'));

  assert.equal(manifest.settings.length, 1);
  assert.equal(manifest.settings[0].key, 'loginMethod');
  assert.ok(!manifest.navigation.some(n => n.builtin === 'liked'), 'Liked Songs lives in My Playlists as fixed');
  // Validate native select/boolean settings against ui_source_settings.go constraints.
  for (const st of manifest.settings) {
    assert.ok(zhCN[st.label], `missing zh-CN translation for setting label: ${st.label}`);
    if (st.help) assert.ok(zhCN[st.help], `missing zh-CN translation for setting help: ${st.help}`);
    if (st.type === 'select') {
      const vals = new Set();
      const labels = new Set();
      assert.ok(st.options.some(o => o.value === ''), `select ${st.key} must include empty-string default option`);
      for (const opt of st.options) {
        assert.ok(opt.label && !vals.has(opt.value) && !labels.has(opt.label));
        vals.add(opt.value);
        labels.add(opt.label);
      }
    }
  }
  for (const nav of manifest.navigation) {
    if (nav.title) assert.ok(zhCN[nav.title], `missing zh-CN translation for nav title: ${nav.title}`);
  }
});

test('category cover batching populates square, tags, subcategories, and category playtracks', async () => {
  const mkTrack = i => ({
    id: 100 + i,
    mid: `CAT_M${i}`,
    title: `Cat Song ${i}`,
    interval: 200,
    album: { mid: `AL${i}`, name: `Album ${i}` },
    singer: [{ mid: `AR${i}`, name: `Artist ${i}` }],
  });
  let batchCalls = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req_1) {
      batchCalls++;
      const out = { code: 0 };
      for (const [k, req] of Object.entries(body)) {
        if (!k.startsWith('req_')) continue;
        const cid = req.param.category_id;
        out[k] = {
          code: 0,
          data: {
            content: {
              v_item: [{ basic: { tid: cid, title: `Top ${cid}`, cover: { default_url: `http://qpic.y.qq.com/cat/${cid}/300` } } }],
            },
          },
        };
      }
      return jsonRes(out);
    }
    const req = body.req_0;
    if (req.method === 'GetSquareTab') {
      return jsonRes(envelope({
        List: [
          { TagID: -1, TagName: '推荐', TagType: 1 },
          { TagID: 3903, TagName: '互动歌单', TagType: 3 },
          { TagID: 9527, TagName: 'AI歌单', TagType: 5 },
        ],
      }));
    }
    if (req.method === 'GetRecommendWhole') {
      return jsonRes(envelope({
        HeadRsp: { List: [{ basic: { tid: 10, title: 'Head', cover: { default_url: 'http://qpic.y.qq.com/head/300' } } }] },
        FeedRsp: { List: [{ basic: { tid: 11, title: 'Feed', cover: { default_url: 'http://qpic.y.qq.com/feed/300' } } }] },
      }));
    }
    if (req.method === 'GetAllTag') {
      return jsonRes(envelope({
        v_group: [{
          group_name: '热门',
          v_item: [
            { id: 3903, name: '互动歌单', cover: '', source: 0 },
            { id: 42, name: '说唱', cover: '', source: 0 },
          ],
        }],
      }));
    }
    if (req.method === 'get_category_basic') {
      return jsonRes(envelope({ category: { name: '互动歌单', v_child: [{ id: 88, name: '子分类' }] } }));
    }
    if (req.method === 'get_category_content') {
      const cid = req.param.category_id;
      return jsonRes(envelope({
        content: { v_item: [{ basic: { tid: 500 + cid, title: `List ${cid}`, cover: { default_url: `http://qpic.y.qq.com/c/${cid}/300` } } }] },
      }));
    }
    if (req.method === 'get_category_playtrack') {
      return jsonRes(envelope({ track_list: [1, 2, 3, 4, 5, 6].map(mkTrack) }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const sq = await plugin.browse({ page: 'square' });
  const catLinks = sq.sections[0].links;
  assert.equal(batchCalls, 1);
  // Official Playlists (3317) is always pinned first in Categories, followed by GetSquareTab items and All Categories.
  assert.equal(catLinks[0].imageUrl, 'https://qpic.y.qq.com/cat/3317/600');
  assert.equal(catLinks[1].imageUrl, 'https://qpic.y.qq.com/cat/3903/600');
  assert.equal(catLinks[2].imageUrl, 'https://qpic.y.qq.com/cat/9527/600');
  assert.equal(catLinks[3].imageUrl, 'https://qpic.y.qq.com/head/600'); // All Categories gets a real cover

  // square-tags reuses cached 3903 cover and fetches only missing 42.
  const tags = await plugin.browse({ page: 'square-tags' });
  assert.equal(tags.sections[0].links[0].imageUrl, 'https://qpic.y.qq.com/cat/3903/600');
  assert.equal(tags.sections[0].links[1].imageUrl, 'https://qpic.y.qq.com/c/42/600');

  // square-cat populates subcategory cover AND Category Picks tracks with morePage.
  const cat = await plugin.browse({ page: 'square-cat:3903:0:%E4%BA%92%E5%8A%A8%E6%AD%8C%E5%8D%95' });
  assert.equal(cat.sections[0].links[0].imageUrl, 'https://qpic.y.qq.com/c/88/600');
  assert.equal(cat.sections[1].title, 'Category Picks');
  assert.equal(cat.sections[1].tracks.length, 5);
  assert.match(cat.sections[1].morePage, /^cat-tracks:3903:0:/);

  // Opening cat-tracks returns all 6 tracks from cache without extra requests.
  calls = [];
  const catTracks = await plugin.browse({ page: cat.sections[1].morePage });
  assert.equal(catTracks.sections[0].tracks.length, 6);
  assert.equal(calls.length, 0);
});

test('zero-RTT loudness piggybacks on UrlGetVkey and persists in host.storage across cache clears', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  const songWithoutVol = {
    id: 901, mid: 'MID_LOUD', title: 'Loud Track', interval: 200,
    singer: [{ mid: 'AR1', name: 'Singer' }],
    album: { mid: 'AL1', name: 'Album' },
    file: { media_mid: 'MEDIA_LOUD', size_128mp3: 3000, size_320mp3: 8000, size_flac: 0 },
  };
  let sawReq1 = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req_0.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({ body: { song: { list: [songWithoutVol] } }, meta: { sum: 1 } }));
    }
    if (body.req_0.method === 'UrlGetVkey') {
      const reply = {
        code: 0,
        req_0: {
          code: 0,
          data: {
            sip: ['https://aqqmusic.tc.qq.com/'],
            midurlinfo: [{ songmid: 'MID_LOUD', purl: 'M800MID_LOUDMEDIA_LOUD.mp3?vkey=ok' }],
          },
        },
      };
      if (body.req_1) {
        sawReq1++;
        assert.equal(body.req_1.method, 'get_song_detail_yqq');
        reply.req_1 = {
          code: 0,
          data: { track_info: { ...songWithoutVol, volume: { gain: -7.6, peak: 0.946 } } },
        };
      }
      return jsonRes(reply);
    }
    throw new Error(`Unexpected: ${body.req_0.method}`);
  };

  await plugin.search({ query: 'Loud', kind: 'tracks', offset: 0 });
  calls = [];

  // Play #1: single HTTP request carries both UrlGetVkey (req_0) and loudness detail (req_1).
  const first = await plugin.stream({ id: 'MID_LOUD', quality: 'lossless' });
  assert.equal(calls.length, 1);
  assert.equal(sawReq1, 1);
  assert.equal(first.gain, -7.6);
  assert.equal(first.peak, 0.946);
  assert.ok(storage.get('qqmusic.loudness.v1')?.MID_LOUD);

  // Simulate app restart (clear in-memory caches while keeping host.storage) and re-search.
  plugin.clearMediaCaches();
  await plugin.search({ query: 'Loud', kind: 'tracks', offset: 0 });
  calls = [];

  // Play #2: loudness hits 30-day persistent host.storage -> NO req_1 sent!
  const second = await plugin.stream({ id: 'MID_LOUD', quality: 'lossless' });
  assert.equal(calls.length, 1);
  assert.equal(sawReq1, 1);
  assert.equal(second.gain, -7.6);
  assert.equal(second.peak, 0.946);
});

test('hot searches, membership My Page, style radio stations, and suggest caching work', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  let suggestCalls = 0;
  respond = (url, init) => {
    if (url.includes('/splcloud/fcgi-bin/smartbox_new.fcg')) {
      suggestCalls++;
      return jsonRes({ code: 0, data: { song: { order: 0, itemlist: [{ name: '晴天' }] } } });
    }
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) {
      return jsonRes({ code: 0, data: { total: 1, albumlist: [{ albummid: 'AL_BUY', albumname: 'Bought' }] } });
    }
    const body = JSON.parse(init.body);
    if (body.req_1) {
      const out = { code: 0 };
      for (const [k, req] of Object.entries(body)) {
        if (!k.startsWith('req_')) continue;
        const cid = req.param.category_id;
        out[k] = { code: 0, data: { content: { v_item: [{ basic: { tid: cid, title: `G${cid}`, cover: { default_url: `http://qpic.y.qq.com/s${cid}/300` } } }] } } };
      }
      return jsonRes(out);
    }
    const req = body.req_0;
    if (req.method === 'GetAll') {
      return jsonRes(envelope({ group: [{ groupName: 'Peak', toplist: [{ topId: 4, recType: 10005, title: 'Hot', headPicUrl: 'http://qpic.y.qq.com/chart/300' }] }] }));
    }
    if (req.method === 'GetHotkeyForQQMusicPC') {
      return jsonRes(envelope({
        ret_code: 0,
        vec_hotkey: [{ query: '周杰伦', title: '周杰伦', description: '热门歌手', cover_pic_url: 'http://y.gtimg.cn/music/photo_new/T002R180x180M000001.jpg' }],
      }));
    }
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({
        body: { song: { list: [{ id: 1, mid: 'HOT_S1', title: '晴天', interval: 260, album: { mid: 'A1', name: '叶惠美' }, singer: [{ mid: 'S1', name: '周杰伦' }] }] } },
        meta: { sum: 1 },
      }));
    }
    if (req.method === 'SRFVipQuery_V2') {
      return jsonRes(envelope({ infoMap: { '12345': { HugeVip: 1, iVipFlag: 1 } } }));
    }
    if (req.method === 'GetPlaylistByUin') {
      return jsonRes(envelope({ v_playlist: [{ tid: 9001, dirId: 1, dirName: 'My Mix', picUrl: 'http://qpic.y.qq.com/my/300', songNum: 10 }] }));
    }
    if (req.method === 'CgiGetPlaylistFavInfo') {
      return jsonRes(envelope({ v_list: [], hasmore: 0 }));
    }
    if (req.method === 'GetRecommendFeed') {
      return jsonRes(envelope({ List: [{ Playlist: { basic: { tid: 801, title: 'Featured', cover: { default_url: 'http://qpic.y.qq.com/feat/300' } } } }] }));
    }
    if (req.method === 'GetSquareTab') {
      return jsonRes(envelope({
        List: [
          { TagID: 3420, TagName: '国风', TagType: 3 },
          { TagID: 9527, TagName: 'AI歌单', TagType: 5 },
        ],
      }));
    }
    if (req.method === 'get_category_playtrack') {
      return jsonRes(envelope({
        track_list: Array.from({ length: 20 }, (_, i) => ({
          id: 200 + i, mid: `GF_${i}`, title: `Guofeng ${i}`, interval: 180,
          album: { mid: 'AL', name: 'Al' }, singer: [{ mid: 'AR', name: 'Ar' }],
        })),
      }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };

  // Charts page includes Hot Searches section with upgraded 800x800 covers.
  const charts = await plugin.browse({ page: 'charts' });
  const hotSec = charts.sections.find(s => s.title === 'Hot Searches');
  assert.ok(hotSec);
  assert.equal(hotSec.links[0].imageUrl, 'https://y.gtimg.cn/music/photo_new/T002R800x800M000001.jpg');

  // Opening a hot search topic searches matching playable tracks.
  const topic = await plugin.browse({ page: hotSec.links[0].page });
  assert.equal(topic.title, '周杰伦');
  assert.equal(topic.sections[0].tracks[0].id, 'HOT_S1');

  // My Page shows Super VIP badge, owned playlists, purchased albums, and all Explore links have covers.
  const me = await plugin.browse({ page: 'me' });
  assert.equal(me.subtitle, 'Super VIP · QQ 12345');
  assert.equal(me.sections[0].title, 'My Playlists');
  assert.equal(me.sections[0].playlists[0].id, '9001');
  const explore = me.sections.find(s => s.title === 'Explore');
  assert.ok(explore.links.every(l => l.imageUrl));

  // Style radio fallback (when GetRadiolist is unavailable) skips non-music tabs (3317/9527) and caps at <=4.
  const sts = await plugin.stations();
  assert.ok(sts.length <= 4);
  assert.equal(sts[0].id, 'personal-fm');
  assert.ok(sts[0].imageUrl);
  assert.equal(sts[1].id, 'cat:3420:0');
  assert.equal(sts[1].imageUrl, 'https://qpic.y.qq.com/s3420/600');
  const batch = await plugin.stationNext({ id: 'cat:3420:0' });
  assert.equal(batch.length, 15);

  // suggest() caches for 30s and deduplicates concurrent requests.
  const [s1, s2] = await Promise.all([plugin.suggest({ query: '晴天' }), plugin.suggest({ query: '晴天' })]);
  const s3 = await plugin.suggest({ query: '晴天' });
  assert.deepEqual(s1, ['晴天']);
  assert.deepEqual(s2, ['晴天']);
  assert.deepEqual(s3, ['晴天']);
  assert.equal(suggestCalls, 1);
});

test('large owned playlists prefetch remaining pages concurrently in exact order', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  const begins = [];
  respond = (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'GetPlaylistByUin') {
      return jsonRes(envelope({ v_playlist: [{ tid: 7777, dirId: 1, dirName: 'Huge', songNum: 2500 }] }));
    }
    if (req.method === 'CgiGetDiss') {
      const begin = req.param.song_begin;
      begins.push(begin);
      const count = begin < 2000 ? 1000 : 500;
      const songlist = Array.from({ length: count }, (_, i) => ({
        id: begin + i + 1,
        mid: `BIG_${begin + i}`,
        title: `Song ${begin + i}`,
        interval: 180,
        album: { mid: 'A1', name: 'Al' },
        singer: [{ mid: 'S1', name: 'Ar' }],
      }));
      return jsonRes(envelope({
        dirinfo: { title: 'Huge' },
        total_song_num: 2500,
        hasmore: begin < 2000 ? 1 : 0,
        songlist,
      }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };

  const pl = await plugin.playlist({ id: '7777' });
  assert.deepEqual(begins.sort((a, b) => a - b), [0, 1000, 2000]);
  assert.equal(pl.tracks.length, 2500);
  assert.equal(pl.tracks[0].id, 'BIG_0');
  assert.equal(pl.tracks[1000].id, 'BIG_1000');
  assert.equal(pl.tracks[2499].id, 'BIG_2499');
});

test('lyrics LRU cache avoids duplicate RPCs and malformed percent-encoding in browse routes does not throw URIError', async () => {
  let lyricCalls = 0;
  respond = (url, init) => {
    if (url.includes('/lyric/')) {
      lyricCalls++;
      return jsonRes({
        code: 0,
        lyric: Buffer.from('[00:01.00]Cached line').toString('base64'),
        trans: Buffer.from('[00:01.00]缓存行').toString('base64'),
      });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'GetPlayLyricInfo') {
      return jsonRes(envelope({ lyric: '', trans: '' }));
    }
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({ body: { song: { list: [] } }, meta: { sum: 0 } }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };

  const first = await plugin.lyrics({ id: 'LYR_CACHE_1' });
  const second = await plugin.lyrics({ id: 'LYR_CACHE_1' });
  assert.equal(first.lrc, '[00:01.00]Cached line');
  assert.equal(second.lrc, first.lrc);
  assert.equal(lyricCalls, 1);

  // Malformed % sequence in hot-search page ID degrades safely instead of throwing URIError.
  const topic = await plugin.browse({ page: 'hot-search:100%bad' });
  assert.equal(topic.title, '100%bad');
});

test('WeChat refresh works across multi-step library writes, custom comm authst, staggered concurrent 104401s, string expiry, purchased g_tk, and comments', async () => {
  const baseDevice = { androidId: 'a', openUdid: 'u', imei: '1', qimei: 'q16', qimei36: 'q36', uid: '1', sid: '2' };
  const makeWechat = (key, extra = {}) => ({
    musicid: '55555', musickey: key, loginType: 1, refresh_key: 'rk', encryptUin: 'encW', device: baseDevice, ...extra,
  });

  // 1. Multi-step like() succeeds when step 1 refreshes W_old -> W_new and steps 2-4 reuse W_new.
  storage.set('qqmusic.auth.v1', makeWechat('W_old'));
  let loginCalls = 0;
  let liked = false;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_new', loginType: 1 } } });
    }
    const req = body.req_0;
    if (body.comm.authst === 'W_old') return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    assert.equal(body.comm.authst, 'W_new');
    if (req.method === 'IsSongFanByMid') return jsonRes(envelope({ m_fan: { MidLike1: liked } }));
    if (req.method === 'get_song_detail_yqq') return jsonRes(envelope({ track_info: { mid: 'MidLike1', id: 888 } }));
    if (req.method === 'AddSonglist') {
      liked = true;
      return jsonRes(envelope({ retCode: 0, result: { tid: 1, dirId: 201 } }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };
  await plugin.like({ id: 'MidLike1', on: true });
  assert.equal(liked, true);
  assert.equal(loginCalls, 1);
  assert.equal(plugin.qqReadSession().musickey, 'W_new');

  // 2. Custom comm with authst (search, home get_recommend_feed + recommendedSongShelves) refreshes comm.authst on retry,
  //    and staggered concurrent 104401s do not trigger duplicate Login refresh calls.
  storage.set('qqmusic.auth.v1', makeWechat('W_old2'));
  loginCalls = 0;
  let releaseDelayed104401;
  const delayed104401 = new Promise(resolve => { releaseDelayed104401 = resolve; });
  let slowRejectWaiting;
  const slowRejectEntered = new Promise(resolve => { slowRejectWaiting = resolve; });
  respond = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_new2', loginType: 1 } } });
    }
    const req = body.req_0;
    if (body.comm.authst === 'W_old2') {
      if (req.method === 'DoSearchForQQMusicDesktop') {
        slowRejectWaiting();
        await delayed104401;
      }
      return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    }
    assert.equal(body.comm.authst, 'W_new2');
    assert.match(init.headers.Cookie, /qm_keyst=W_new2/);
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({ body: { song: { list: [{ mid: 'SR1', title: 'Found', interval: 100, album: { mid: 'AL1' }, singer: [] }] } }, meta: { sum: 1 } }));
    }
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform === 'wk_v17') {
        return jsonRes(envelope({
          retcode: 0,
          load_mark: -1,
          v_shelf: [{ id: 207, title_content: 'Mix', miscellany: { songList: '10' }, v_niche: [{ v_card: [{ id: '10', type: 200 }] }] }],
        }));
      }
      return jsonRes(envelope({
        retcode: 0,
        v_shelf: [{ v_niche: [{ v_card: [{ id: '777', type: 500, subtype: 0, jumptype: 10014, title: 'Rec' }] }] }],
      }));
    }
    if (req.method === 'CgiGetTrackInfo') {
      return jsonRes(envelope({ tracks: [{ id: 10, mid: 'SH10', title: 'Shelf Song', interval: 120, album: { mid: 'AL10' }, singer: [] }] }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };
  const slowSearch = plugin.search({ query: 'refresh', kind: 'tracks', offset: 0 });
  await slowRejectEntered;
  const homePage = await plugin.home();
  assert.equal(homePage.sections[0].title, 'Recommended for You');
  assert.equal(homePage.sections[0].playlists[0].id, '777');
  assert.equal(homePage.sections[1].title, 'Mix');
  assert.equal(homePage.sections[1].tracks[0].id, 'SH10');
  assert.equal(loginCalls, 1);
  // Now release the staggered 104401 from slowSearch; it must reuse W_new2 without a 2nd Login call!
  releaseDelayed104401();
  const searchRes = await slowSearch;
  assert.equal(searchRes.tracks[0].id, 'SR1');
  assert.equal(loginCalls, 1);

  // 3. String musickeyCreateTime & keyExpiresIn still trigger proactive local expiry refresh.
  const pastSec = Math.floor(Date.now() / 1000) - 7200;
  storage.set('qqmusic.auth.v1', makeWechat('W_str_old', { musickeyCreateTime: String(pastSec), keyExpiresIn: '3600' }));
  loginCalls = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_str_new', loginType: 1, keyExpiresIn: '7200', musickeyCreateTime: String(Math.floor(Date.now() / 1000)) } } });
    }
    assert.equal(body.comm.authst, 'W_str_new');
    return jsonRes(envelope({ m_fan: { MidExp1: true } }));
  };
  assert.deepEqual(await plugin.isLiked({ ids: ['MidExp1'] }), { MidExp1: true });
  assert.equal(loginCalls, 1);
  assert.strictEqual(typeof plugin.qqReadSession().keyExpiresIn, 'number');

  // 4. Purchased page recomputes g_tk after WeChat refresh; comments & likeComment refresh WeChat too.
  storage.set('qqmusic.auth.v1', makeWechat('W_cgi_old'));
  const expectedNewGtk = String(hash33('W_cgi_new', 5381));
  loginCalls = 0;
  respond = (url, init) => {
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) {
      const parsed = new URL(url);
      if (init.headers.Cookie.includes('W_cgi_old')) return jsonRes({ code: 104401, data: {} });
      assert.match(init.headers.Cookie, /qm_keyst=W_cgi_new/);
      assert.equal(parsed.searchParams.get('g_tk'), expectedNewGtk);
      assert.equal(parsed.searchParams.get('g_tk_new_20200303'), expectedNewGtk);
      return jsonRes({ code: 0, data: { total: 0, songlist: [], albumlist: [] } });
    }
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_cgi_new', loginType: 1 } } });
    }
    throw new Error(`Unexpected: ${url}`);
  };
  const purchased = await plugin.browse({ page: 'purchased' });
  assert.equal(purchased.title, 'Purchased Music');
  assert.equal(loginCalls, 1);

  storage.set('qqmusic.auth.v1', makeWechat('W_cm_old'));
  loginCalls = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_cm_new', loginType: 1 } } });
    }
    const req = body.req_0;
    if (req.method === 'get_song_detail_yqq') return jsonRes(envelope({ track_info: { mid: 'MID_CM', id: 55 } }));
    if (init.headers?.Cookie?.includes('W_cm_old')) return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    assert.match(init.headers?.Cookie || '', /qm_keyst=W_cm_new/);
    if (req.method === 'GetHotCommentList') return jsonRes(envelope({ CommentList: { Total: 1, HasMore: 0, Comments: [{ CmId: 'c1', Nick: 'A', Content: 'Hi', IsPraised: 1 }] } }));
    if (req.method === 'GetNewCommentList') return jsonRes(envelope({ CommentList: { Total: 1, HasMore: 0, Comments: [] } }));
    if (req.method === 'UpdateHotComment') return jsonRes(envelope({ code: 0 }));
    throw new Error(`Unexpected: ${req.method}`);
  };
  const cm = await plugin.comments({ trackId: 'MID_CM' });
  assert.equal(cm.comments[0].liked, true);
  assert.equal(loginCalls, 1);

  storage.set('qqmusic.auth.v1', makeWechat('W_cm_old'));
  loginCalls = 0;
  await plugin.likeComment({ commentId: 'c1', on: true });
  assert.equal(loginCalls, 1);
  assert.equal(plugin.qqReadSession().musickey, 'W_cm_new');
});

test('account() clears revoked WeChat refresh tokens and never wipes a newly switched session mid-flight', async () => {
  const dev = { androidId: 'a', openUdid: 'u', imei: '1', qimei: 'q16', qimei36: 'q36', uid: '1', sid: '2' };
  const wechatDead = { musicid: '55555', musickey: 'W_dead', loginType: 1, refresh_key: 'rk_dead', device: dev };
  storage.set('qqmusic.auth.v1', wechatDead);
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') return jsonRes({ code: 0, req: { code: 104401, data: {} } });
    return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
  };
  assert.equal(await plugin.account(), null);
  assert.equal(plugin.qqReadSession(), null);

  // Transient refresh failure preserves the session and returns cached profile instead of
  // throwing (so MyGo Music does not drop into a permanent signed-out state on startup).
  storage.set('qqmusic.auth.v1', { ...wechatDead, nick: 'WeChat User' });
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') return jsonRes({}, 503);
    return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
  };
  const fallbackProfile = await plugin.account();
  assert.equal(fallbackProfile?.id, '55555');
  assert.equal(fallbackProfile?.name, 'WeChat User');
  assert.equal(plugin.qqReadSession()?.musickey, 'W_dead');

  // If user switches to Account B while Account A's account() check is in flight, Account B is preserved.
  const acctA = { musicid: '11111', musickey: 'QA_old', loginType: 2 };
  const acctB = { musicid: '22222', musickey: 'QB_new', loginType: 2 };
  storage.set('qqmusic.auth.v1', acctA);
  let releaseA;
  const gateA = new Promise(resolve => { releaseA = resolve; });
  let enteredA;
  const waitingA = new Promise(resolve => { enteredA = resolve; });
  respond = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.comm.qq === '11111') {
      enteredA();
      await gateA;
      return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    }
    return jsonRes(envelope({ info: { nick: 'User B' } }));
  };
  const checkA = plugin.account();
  await waitingA;
  await plugin.qqFinishSignIn(acctB);
  releaseA();
  assert.equal(await checkA, null);
  assert.equal(plugin.qqReadSession()?.musicid, '22222');
});

test('inspectHiResFLAC bounds 200 OK streaming reads and refuses unbounded non-streaming 200 OK bodies', async () => {
  const header = makeFlacHeader(96000, 2, 24);
  let chunksProduced = 0;
  let cancelled = false;
  const hugeStream = new ReadableStream({
    pull(controller) {
      chunksProduced++;
      if (chunksProduced === 1) {
        const first = new Uint8Array(32768);
        first.set(header, 0);
        controller.enqueue(first);
      } else {
        controller.enqueue(new Uint8Array(32768));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = await inspectHiResFLAC('https://aqqmusic.tc.qq.com/RS01test.flac', async () =>
    new Response(hugeStream, { status: 200, headers: { 'content-length': '80000000' } }),
  );
  assert.ok(streamed);
  assert.equal(streamed.info.bitsPerSample, 24);
  assert.equal(streamed.size, 80000000);
  assert.equal(cancelled, true);
  assert.ok(chunksProduced <= 3, `expected bounded read, produced ${chunksProduced} chunks`);

  // Non-streaming host returning 200 OK with >64 KiB body must not call arrayBuffer().
  let arrayBufferCalled = false;
  const rejected = await inspectHiResFLAC('https://aqqmusic.tc.qq.com/RS01test.flac', async () => ({
    status: 200,
    headers: new Headers({ 'content-length': '80000000' }),
    arrayBuffer: async () => { arrayBufferCalled = true; return new ArrayBuffer(0); },
  }));
  assert.equal(rejected, null);
  assert.equal(arrayBufferCalled, false);
});

test('comments pagination survives cache clear mid-flight and dissInfoPlaylist continues after short prefetched pages', async () => {
  // 1. Paginated comments() mid-flight cache clear must not throw TypeError or repopulate cursors.
  let releasePage2;
  const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
  let enteredPage2;
  const waitingPage2 = new Promise(resolve => { enteredPage2 = resolve; });
  respond = async (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'get_song_detail_yqq') return jsonRes(envelope({ track_info: { mid: 'CM_RACE', id: 77 } }));
    if (req.method === 'GetHotCommentList') return jsonRes(envelope({ CommentList: { Total: 5, HasMore: 0, Comments: [] } }));
    if (req.param.PageNum === 0) {
      return jsonRes(envelope({ CommentList: { Total: 5, HasMore: 1, Comments: [{ CmId: 'p1', SeqNo: '1', Content: 'First' }] } }));
    }
    enteredPage2();
    await page2Gate;
    return jsonRes(envelope({ CommentList: { Total: 5, HasMore: 1, Comments: [{ CmId: 'p2', SeqNo: '2', Content: 'Second' }] } }));
  };
  const p1 = await plugin.comments({ trackId: 'CM_RACE', offset: 0 });
  assert.equal(p1.more, true);
  const p2Promise = plugin.comments({ trackId: 'CM_RACE', offset: 1 });
  await waitingPage2;
  plugin.clearMediaCaches();
  releasePage2();
  const p2 = await p2Promise;
  assert.equal(p2.comments[0].id, 'p2');
  // Next page cursor was not repopulated after clearMediaCaches().
  await assert.rejects(() => plugin.comments({ trackId: 'CM_RACE', offset: 2 }), { code: 'unavailable' });

  // 2. dissInfoPlaylist continues sequentially when a prefetched page returns < 1000 items with hasMore=1.
  const seenBegins = [];
  respond = (url, init) => {
    if (url.includes('fcg_ucc_getcdinfo_byids_cp')) return jsonRes({ code: 10 });
    const req = JSON.parse(init.body).req_0;
    assert.equal(req.method, 'uniform_get_Dissinfo');
    const begin = req.param.song_begin;
    seenBegins.push(begin);
    let count = 0;
    let hasmore = 0;
    if (begin === 0) { count = 1000; hasmore = 1; }
    else if (begin === 1000) { count = 500; hasmore = 1; }
    else if (begin === 1500) { count = 500; hasmore = 0; }
    else { count = 0; hasmore = 0; }
    const songlist = Array.from({ length: count }, (_, i) => ({
      id: begin + i + 1, mid: `D_${begin + i}`, title: `Track ${begin + i}`, interval: 100,
      album: { mid: 'A1' }, singer: [],
    }));
    return jsonRes(envelope({
      dirinfo: { title: 'Short-Page List', host_nick: 'DJ' },
      total_song_num: 2000,
      hasmore,
      songlist,
    }));
  };
  const pl = await plugin.playlist({ id: '999888' });
  assert.equal(pl.tracks.length, 2000);
  assert.equal(pl.tracks[1499].id, 'D_1499');
  assert.equal(pl.tracks[1500].id, 'D_1500');
  assert.equal(pl.tracks[1999].id, 'D_1999');
  assert.ok(seenBegins.includes(1500));
});

test('volume null/empty guards, https ws6 detection, set-cookie fallback, album pmid separation, and My Page ownedPlaylists isolation', async () => {
  // 1. Null/empty/zero-struct volume on list endpoints does not poison loudness cache.
  rememberTrackRaw({ mid: 'VOL_NULL', volume: { gain: null, peak: null } });
  rememberTrackRaw({ mid: 'VOL_EMPTY', volume: { gain: '', peak: '' } });
  rememberTrackRaw({ mid: 'VOL_ZERO', volume: { gain: 0, peak: 0 } });
  assert.equal(knownTrack('VOL_NULL').hasLoudness, false);
  assert.equal(knownTrack('VOL_EMPTY').hasLoudness, false);
  assert.equal(knownTrack('VOL_ZERO').hasLoudness, false);
  assert.equal(getLoudness('VOL_NULL'), null);
  assert.equal(getLoudness('VOL_ZERO'), null);
  // Detail response with no volume still caches (0, 0).
  rememberTrackRaw({ mid: 'VOL_DETAIL' }, { fromDetail: true });
  assert.deepEqual(getLoudness('VOL_DETAIL'), { gain: 0, peak: 0 });

  // 2. https://ws6.stream.qqmusic.qq.com/ is treated as a ws host so selectStreamDomain probes sjy6.
  let probedSjy6 = false;
  const chosen = await selectStreamDomain({
    sip: ['https://ws6.stream.qqmusic.qq.com/'],
    guid: '123',
    purl: 'M500x.mp3',
    fetchImpl: async url => {
      if (url.startsWith('http://sjy6.stream.qqmusic.qq.com/')) {
        probedSjy6 = true;
        return new Response('x', { status: 206 });
      }
      throw new Error(`Unexpected probe: ${url}`);
    },
  });
  assert.equal(probedSjy6, true);
  assert.equal(chosen, 'http://sjy6.stream.qqmusic.qq.com/');

  // 3. wechatRandom and wechatCookieFetch work when Headers only exposes get('set-cookie').
  const sig = 'a'.repeat(64);
  const rand = await wechatRandom(
    async () => ({
      ok: true,
      headers: { get: k => (k.toLowerCase() === 'set-cookie' ? `qrsig=${sig}; Domain=.ptlogin2.qq.com; Path=/` : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
    () => '0123456789abcdef0123456789abcdef',
  );
  assert.equal(rand(8).length, 8);

  const sentCookies = [];
  const wrappedFetch = wechatCookieFetch(async (url, opts) => {
    sentCookies.push({ url, cookie: opts.headers?.Cookie || '' });
    return {
      status: 200,
      headers: {
        get: k => (k.toLowerCase() === 'set-cookie' && url.includes('/connect/qrconnect')
          ? 'wx_sid=abc; Domain=.weixin.qq.com; Path=/, wx_flag=1; Path=/connect'
          : null),
      },
    };
  });
  await wrappedFetch('https://open.weixin.qq.com/connect/qrconnect');
  await wrappedFetch('https://lp.open.weixin.qq.com/connect/l/qrconnect');
  assert.equal(sentCookies[1].cookie, 'wx_sid=abc');

  // 4. albumOf keeps album.id empty when only pmid is present (uses pmid for cover),
  //    My Page fetches owned playlists without encryptUin/CgiGetPlaylistFavInfo,
  //    and qqLibrary.playlist uses fresh total_song_num + preserves owner.
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: 'Q_test', loginType: 2 }); // note: no encryptUin
  respond = (url, init) => {
    if (url.includes('fcg_get_profile_homepage')) throw new Error('My Page must not require encryptUin');
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) return jsonRes({ code: 0, data: { total: 0, albumlist: [] } });
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'CgiGetPlaylistFavInfo') throw new Error('My Page must not call CgiGetPlaylistFavInfo');
    if (req.method === 'DoSearchForQQMusicDesktop') {
      return jsonRes(envelope({
        body: { song: { list: [{ id: 1, mid: 'T_PMID', title: 'Single', interval: 100, album: { mid: '', pmid: 'PHOTO_1', name: 'Single' }, singer: [] }] } },
        meta: { sum: 1 },
      }));
    }
    if (req.method === 'SRFVipQuery_V2') return jsonRes(envelope({ infoMap: {} }));
    if (req.method === 'GetPlaylistByUin') {
      return jsonRes(envelope({ v_playlist: [{ tid: 555, dirId: 1, dirName: 'Owned', songNum: 3 }] }));
    }
    if (req.method === 'GetRecommendFeed') return jsonRes(envelope({ List: [] }));
    if (req.method === 'GetAll') return jsonRes(envelope({ group: [] }));
    if (req.method === 'GetHotkeyForQQMusicPC') return jsonRes(envelope({ ret_code: 0, vec_hotkey: [] }));
    if (req.method === 'CgiGetDiss') {
      return jsonRes(envelope({
        dirinfo: { title: 'Owned', host_nick: 'OwnerNick' },
        total_song_num: 12,
        hasmore: 0,
        songlist: [{ id: 1, mid: 'S1', title: 'Track', interval: 100, album: { mid: 'AL1' }, singer: [] }],
      }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };
  const sr = await plugin.search({ query: 'pmid', kind: 'tracks', offset: 0 });
  assert.equal(sr.tracks[0].album.id, '');
  assert.match(sr.tracks[0].album.imageUrl, /T002R800x800M000PHOTO_1\.jpg/);

  const me = await plugin.browse({ page: 'me' });
  assert.equal(me.sections[0].title, 'My Playlists');
  assert.equal(me.sections[0].playlists[0].id, '555');

  storage.set('qqmusic.auth.v1', signedSession);
  const ownedPl = await plugin.playlist({ id: '555' });
  assert.equal(ownedPl.trackCount, 12);
  assert.equal(ownedPl.owner, 'OwnerNick');
});

test('wechatRandom multi-cookie fallback, lyric entity decoding, search loop guard, inner data.code refresh, shelf $ title, allSongs short pages, album probe fallback, and played detail catch', async () => {
  // 1. wechatRandom handles multi-cookie set-cookie fallback where qrsig is not the first cookie.
  const sig = 'b'.repeat(64);
  const rand = await wechatRandom(
    async () => ({
      ok: true,
      headers: { get: k => (k.toLowerCase() === 'set-cookie' ? `pt_local_token=abc; Path=/, qrsig=${sig}; Domain=.ptlogin2.qq.com; Path=/` : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
    () => '0123456789abcdef0123456789abcdef',
  );
  assert.equal(rand(8).length, 8);

  // 2. Legacy CGI lyrics decode HTML entities and tolerate malformed optional translation base64.
  respond = (url, init) => {
    if (url.includes('/lyric/')) {
      return jsonRes({
        code: 0,
        lyric: Buffer.from('[00:01.00]I&apos;m &quot;ready&quot; &amp; free').toString('base64'),
        trans: Buffer.from('[00:01.00]我&amp;你').toString('base64'),
      });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'GetPlayLyricInfo') return jsonRes(envelope({ lyric: '', trans: '' }));
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };
  const lyr = await plugin.lyrics({ id: 'LYR_ENTITY' });
  assert.equal(lyr.lrc, '[00:01.00]I\'m "ready" & free');
  assert.equal(lyr.translation, '[00:01.00]我&你');

  // 3. search() and legacy fallback return more=false when all rows on a page lack IDs (no pagination loop).
  let filtered = false;
  respond = (url, _init) => {
    if (url.includes('/soso/fcgi-bin/client_search_cp')) {
      return jsonRes({ code: 0, data: { song: { totalnum: 100, list: [{ title: 'No MID legacy' }] } } });
    }
    return jsonRes(envelope({
      body: { song: { list: filtered ? [] : [{ title: 'No MID 1' }, { title: 'No MID 2' }] } },
      meta: { sum: 100, is_filter: filtered ? -9 : 0 },
    }));
  };
  const emptyPrimary = await plugin.search({ query: 'nomid', kind: 'tracks', offset: 0 });
  assert.deepEqual(emptyPrimary, { tracks: [], more: false });
  filtered = true;
  const emptyLegacy = await plugin.search({ query: 'nomid-legacy', kind: 'tracks', offset: 0 });
  assert.deepEqual(emptyLegacy, { tracks: [], more: false });

  // 4. likeComment and purchasedPageData refresh WeChat when auth rejection is inside data.code (outer code=0).
  const dev = { androidId: 'a', openUdid: 'u', imei: '1', qimei: 'q16', qimei36: 'q36', uid: '1', sid: '2' };
  const mkWechat = key => ({ musicid: '55555', musickey: key, loginType: 1, refresh_key: 'rk', encryptUin: 'encW', device: dev });
  storage.set('qqmusic.auth.v1', mkWechat('W_inner_old'));
  let loginCalls = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_inner_new', loginType: 1 } } });
    }
    if (body.req_0.method === 'UpdateHotComment') {
      if (init.headers.Cookie.includes('W_inner_old')) return jsonRes(envelope({ code: 1000 }));
      assert.match(init.headers.Cookie, /qm_keyst=W_inner_new/);
      return jsonRes(envelope({ code: 0 }));
    }
    throw new Error(`Unexpected: ${body.req_0.method}`);
  };
  await plugin.likeComment({ commentId: 'cm_inner', on: true });
  assert.equal(loginCalls, 1);
  assert.equal(plugin.qqReadSession().musickey, 'W_inner_new');

  storage.set('qqmusic.auth.v1', mkWechat('W_buy_old'));
  loginCalls = 0;
  respond = (url, init) => {
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) {
      if (init.headers.Cookie.includes('W_buy_old')) return jsonRes({ code: 0, data: { code: 104401 } });
      assert.match(init.headers.Cookie, /qm_keyst=W_buy_new/);
      assert.equal(new URL(url).searchParams.get('g_tk'), String(hash33('W_buy_new', 5381)));
      return jsonRes({ code: 0, data: { total: 0, songlist: [], albumlist: [] } });
    }
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({ code: 0, req: { code: 0, data: { str_musicid: '55555', musickey: 'W_buy_new', loginType: 1 } } });
    }
    throw new Error(`Unexpected: ${url}`);
  };
  const bought = await plugin.browse({ page: 'purchased' });
  assert.equal(bought.title, 'Purchased Music');
  assert.equal(loginCalls, 1);

  // 5. Shelf title_template replacement preserves $ sequences literally.
  storage.set('qqmusic.auth.v1', signedSession);
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'uniform_get_Dissinfo') return jsonRes(envelope({ songlist: [] }));
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform !== 'wk_v17') return jsonRes(envelope({ retcode: 0, v_shelf: [] }));
      return jsonRes(envelope({
        retcode: 0,
        load_mark: -1,
        v_shelf: [{
          id: 207,
          title_template: 'Based on 「{String}」',
          title_content: "Ty Dolla $ign & $$ & $' & $&",
          miscellany: { songList: '42' },
          v_niche: [{ v_card: [{ id: '42', type: 200 }] }],
        }],
      }));
    }
    if (req.method === 'CgiGetTrackInfo') {
      return jsonRes(envelope({ tracks: [{ id: 42, mid: 'DOLLAR_42', title: 'Song', interval: 180, album: { mid: 'AL' }, singer: [] }] }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };
  const homeDollar = await plugin.home();
  assert.equal(homeDollar.sections[0].title, "Based on Ty Dolla $ign & $$ & $' & $&");

  // 6. allSongs() continues sequentially from offsets[i] + rawLen after a short prefetched CgiGetDiss page.
  const seenBegins = [];
  respond = (_url, init) => {
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'GetPlaylistByUin') {
      return jsonRes(envelope({ v_playlist: [{ tid: 8888, dirId: 1, dirName: 'ShortPrefetch', songNum: 2000 }] }));
    }
    if (req.method === 'CgiGetDiss') {
      const begin = req.param.song_begin;
      seenBegins.push(begin);
      let count = 0;
      let hasmore = 0;
      if (begin === 0) { count = 1000; hasmore = 1; }
      else if (begin === 1000) { count = 500; hasmore = 1; }
      else if (begin === 1500) { count = 500; hasmore = 0; }
      const songlist = Array.from({ length: count }, (_, i) => ({
        id: begin + i + 1, mid: `SP_${begin + i}`, title: `Track ${begin + i}`, interval: 100,
        album: { mid: 'A1' }, singer: [],
      }));
      return jsonRes(envelope({ dirinfo: { title: 'ShortPrefetch' }, total_song_num: 2000, hasmore, songlist }));
    }
    throw new Error(`Unexpected: ${req.method}`);
  };
  const shortPl = await plugin.playlist({ id: '8888' });
  assert.equal(shortPl.tracks.length, 2000);
  assert.equal(shortPl.tracks[1499].id, 'SP_1499');
  assert.equal(shortPl.tracks[1500].id, 'SP_1500');
  assert.equal(shortPl.tracks[1999].id, 'SP_1999');
  assert.ok(seenBegins.includes(1500));

  // 7. album() still returns public album & tracks when optional IsAlbumFan probe fails.
  respond = (url, init) => {
    if (url.includes('/v8/fcg-bin/fcg_v8_album_info_cp.fcg')) {
      return jsonRes({ code: 0, data: { mid: 'ALB_OK', name: 'Public Album', list: [{ mid: 'T1', title: 'Track 1', interval: 180, album: { mid: 'ALB_OK' }, singer: [] }] } });
    }
    const req = JSON.parse(init.body).req_0;
    if (req.method === 'IsAlbumFan') return jsonRes({ code: 0, req_0: { code: 104401, data: {} } });
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };
  const alb = await plugin.album({ id: 'ALB_OK' });
  assert.equal(alb.album.id, 'ALB_OK');
  assert.equal(alb.album.saved, undefined);
  assert.equal(alb.tracks.length, 1);

  // 8. played() swallows transient get_song_detail_yqq errors when songId is uncached.
  respond = () => jsonRes({}, 503);
  await assert.doesNotReject(() => plugin.played({ id: 'UNCACHED_MID_503' }));
});

test('P0 helpers: 800px cover upgrade keeps T003 at 500px, cleans <br>/HTML descriptions, formats play counts, prioritizes Daily Picks, and dedupes shelf covers', () => {
  // T001/T002/T062 upgrade to 800x800 (including .webp), while T003 charts stay at 500x500 (800 returns 404).
  assert.equal(
    plugin.upgradeCover('http://y.gtimg.cn/music/photo_new/T001R300x300M0000025NhlN2yWrP4.webp'),
    'https://y.gtimg.cn/music/photo_new/T001R800x800M0000025NhlN2yWrP4.webp',
  );
  assert.equal(
    plugin.upgradeCover('http://y.gtimg.cn/music/photo_new/T002R500x500M000ALB1.jpg'),
    'https://y.gtimg.cn/music/photo_new/T002R800x800M000ALB1.jpg',
  );
  assert.equal(
    plugin.upgradeCover('http://y.gtimg.cn/music/photo_new/T062R300x300M000S1.jpg'),
    'https://y.gtimg.cn/music/photo_new/T062R800x800M000S1.jpg',
  );
  assert.equal(
    plugin.upgradeCover('http://y.gtimg.cn/music/photo_new/T003R300x300M000CHART1.jpg'),
    'https://y.gtimg.cn/music/photo_new/T003R500x500M000CHART1.jpg',
  );
  assert.equal(
    plugin.upgradeCover('http://y.gtimg.cn/music/photo_new/T003R500x500M000CHART1.jpg'),
    'https://y.gtimg.cn/music/photo_new/T003R500x500M000CHART1.jpg',
  );

  // cleanDescription strips <br>, real HTML tags, and decodes HTML entities without eating math <.
  assert.equal(
    plugin.cleanDescription('1. 榜单定义：飙升榜。<br>2. 更新频率：每日更新。&nbsp;<br/>3. A &amp; B &lt; 3 <p>OK</p>'),
    '1. 榜单定义：飙升榜。 2. 更新频率：每日更新。 3. A & B < 3 OK',
  );

  // formatCount / formatPlayCount respect language.
  assert.equal(plugin.formatCount(18633712, 'zh-CN'), '1863.4万');
  assert.equal(plugin.formatPlayCount(150000000, 'zh-CN'), '1.5亿次播放');
  assert.equal(plugin.formatPlayCount(1860000, 'en'), '1.9M plays');

  // recommendedPlaylists attaches play count or recommendation text as owner.
  const recs = plugin.recommendedPlaylists([
    { id: '101', type: 500, subtype: 0, jumptype: 10014, title: 'Hit Mix', cover: 'a.jpg', cnt: 3562000 },
    { id: '102', type: 500, subtype: 0, jumptype: 10014, title: 'Curated', cover: 'b.jpg', rcmdcontent: '官方编辑推荐' },
  ], { lang: 'zh-CN' });
  assert.equal(recs[0].owner, '356.2万次播放');
  assert.equal(recs[1].owner, '官方编辑推荐');

  // prioritizeDailyPicks puts playable+covered tracks in top 3 and pushes unavailable tracks to the end.
  const ordered = plugin.prioritizeDailyPicks([
    { id: 'u1', unavailable: true, album: { imageUrl: 'u.jpg' } },
    { id: 'nc1', album: { imageUrl: '' } },
    { id: 'ok1', album: { imageUrl: '1.jpg' } },
    { id: 'ok2', album: { imageUrl: '2.jpg' } },
    { id: 'ok3', album: { imageUrl: '3.jpg' } },
    { id: 'ok4', album: { imageUrl: '4.jpg' } },
  ]);
  assert.deepEqual(ordered.map(t => t.id), ['ok1', 'ok2', 'ok3', 'nc1', 'ok4', 'u1']);

  // dedupeShelfCovers avoids repeating the same cover across adjacent shelves.
  const covers = plugin.dedupeShelfCovers([
    { tracks: [{ album: { imageUrl: 'same.jpg' } }, { album: { imageUrl: 'alt1.jpg' } }] },
    { tracks: [{ album: { imageUrl: 'same.jpg' } }, { album: { imageUrl: 'alt2.jpg' } }] },
  ]);
  assert.deepEqual(covers, ['same.jpg', 'alt2.jpg']);
});

test('P1/P2/P3: Music Hall, New Songs, New Albums, Singers, Official Radios, Charts detail cleaning, VIP expiry My Page, Recent plays, and shelf persistence', async () => {
  storage.set('qqmusic.auth.v1', signedSession);
  const mkSong = (id, mid, title, alMid = `AL${id}`) => ({
    id, mid, title, interval: 210,
    singer: [{ mid: `AR${id}`, name: `Artist ${id}` }],
    album: { mid: alMid, name: `Album ${id}` },
  });

  respond = (url, init) => {
    if (url.includes('/v8/fcg-bin/fcg_v8_radiosonglist.fcg')) {
      return jsonRes({ code: 0, data: [mkSong(901, 'CGI_R1', 'CGI Radio 1'), mkSong(902, 'CGI_R2', 'CGI Radio 2')] });
    }
    if (url.includes('/shop/fcgi-bin/fcg_get_order')) {
      return jsonRes({ code: 0, data: { total: 1, albumlist: [{ albummid: 'BUY_AL1', albumname: 'Bought LP', release_time: '2026-01-01' }] } });
    }
    const body = JSON.parse(init.body);
    const req = body.req_0;
    if (req.method === 'get_new_song_info') {
      return jsonRes(envelope({ songlist: [mkSong(1, 'NS1', 'New Hit 1'), mkSong(2, 'NS2', 'New Hit 2')] }));
    }
    if (req.method === 'get_new_album_info') {
      return jsonRes(envelope({
        albums: [
          { mid: 'NAL1', name: 'Fresh Album', release_time: '2026-12-29', photo: { pic_mid: 'NAL1_1' }, singers: [{ mid: 'SAR1', name: 'Jay' }] },
        ],
      }));
    }
    if (req.method === 'GetSingerListIndex') {
      return jsonRes(envelope({
        singerlist: [
          { singer_mid: '0025NhlN2yWrP4', singer_name: '周杰伦', singer_pic: 'http://y.gtimg.cn/music/photo_new/T001R300x300M0000025NhlN2yWrP4.webp' },
        ],
      }));
    }
    if (req.method === 'GetRadiolist') {
      return jsonRes(envelope({
        radio_list: [
          {
            id: 48, title: '热门', list: [
              { id: 99, title: '猜你喜欢', listenNum: 46665, pic_url: 'https://y.gtimg.cn/radio/99.png' },
              { id: 101, title: '随心听', listenNum: 48000, pic_url: 'https://y.gtimg.cn/radio/101.png' },
            ],
          },
          {
            id: 54, title: '主题', list: [
              { id: 199, title: '热歌', listenNum: 34272, pic_url: 'https://y.gtimg.cn/radio/199.png' },
              { id: 126, title: '新歌', listenNum: 44811, pic_url: 'https://y.gtimg.cn/radio/126.png' },
              { id: 345, title: '流行', listenNum: 44758, pic_url: 'https://y.gtimg.cn/radio/345.png' },
            ],
          },
          {
            id: 55, title: '心情', list: [
              { id: 201, title: '治愈', listenNum: 12000, pic_url: 'https://y.gtimg.cn/radio/201.png' },
              { id: 199, title: '热歌', listenNum: 34272, pic_url: 'https://y.gtimg.cn/radio/199.png' },
            ],
          },
        ],
      }));
    }
    if (req.method === 'get_radio_track') {
      if (req.param.id === 199) {
        return jsonRes(envelope({ tracks: [mkSong(701, 'RAD1', 'Radio Track 1')] }));
      }
      return jsonRes(envelope({ tracks: [] }));
    }
    if (req.method === 'GetRecommendFeed') {
      return jsonRes(envelope({ List: [{ Playlist: { basic: { tid: 88, title: 'Square Pick', desc: 'A<br>B', play_cnt: 250000, cover: { default_url: 'http://qpic.y.qq.com/sq/300' } } } }] }));
    }
    if (req.method === 'GetAll') {
      return jsonRes(envelope({
        group: [{
          groupName: '巅峰榜',
          toplist: [{
            topId: 62, recType: 10005, title: '飙升榜', totalNum: 100, updateTips: '每日更新', listenNum: 18633712,
            headPicUrl: 'http://y.gtimg.cn/music/photo_new/T003R500x500M000TOP62.jpg',
            intro: '1. 定义。<br>2. 每日更新。',
            song: [{ title: '99%', singerName: '丁程鑫' }],
          }],
        }],
      }));
    }
    if (req.method === 'GetDetail') {
      return jsonRes(envelope({
        data: {
          recType: 10005, title: '飙升榜', totalNum: 100, updateTime: '2026-12-29',
          headPicUrl: 'http://y.gtimg.cn/music/photo_new/T003R500x500M000TOP62.jpg',
          intro: '1. 榜单定义。<br>2. 更新频率：每日更新。',
        },
        songInfoList: [mkSong(620, 'CH1', '99%')],
      }));
    }
    if (req.method === 'GetHotkeyForQQMusicPC') {
      return jsonRes(envelope({ ret_code: 0, vec_hotkey: [{ query: '周杰伦', title: '周杰伦', cover_pic_url: 'http://y.gtimg.cn/music/photo_new/T002R300x300M000HOT.jpg' }] }));
    }
    if (req.method === 'SRFVipQuery_V2') {
      return jsonRes(envelope({ infoMap: { '12345': { HugeVip: 1, iVipFlag: 1 } } }));
    }
    if (req.method === 'vip_login_base') {
      return jsonRes(envelope({ identity: { HugeVipEnd: '2027-06-30 23:59:59', overdate: '2026-12-31' } }));
    }
    if (req.method === 'GetPlaylistByUin') {
      return jsonRes(envelope({ v_playlist: [{ tid: 9001, dirId: 1, dirName: 'Owned', desc: 'Hi<br/>All', songNum: 10 }] }));
    }
    if (req.method === 'CgiGetPlaylistFavInfo') {
      return jsonRes(envelope({ v_list: [{ tid: 9002, name: 'Saved Fav', songNum: 20 }], hasmore: 0 }));
    }
    if (req.method === 'GetPlayRecentlyInfo') {
      return jsonRes(envelope({ songList: [{ track: mkSong(801, 'REC_CLOUD1', 'Cloud Recent 1') }] }));
    }
    if (req.method === 'uniform_get_Dissinfo') {
      return jsonRes(envelope({ songlist: [mkSong(10, 'D1', 'Daily 1')] }));
    }
    if (req.method === 'get_recommend_feed') {
      if (body.comm.platform === 'wk_v17') {
        return jsonRes(envelope({
          retcode: 0, load_mark: -1,
          v_shelf: [
            { id: 207, title_content: 'Shelf A', miscellany: { songList: '21,22' }, v_niche: [{ v_card: [{ id: '21', type: 200 }] }] },
            { id: 207, title_content: 'Shelf B', miscellany: { songList: '23,24' }, v_niche: [{ v_card: [{ id: '23', type: 200 }] }] },
          ],
        }));
      }
      return jsonRes(envelope({
        retcode: 0,
        v_shelf: [{ v_niche: [{ v_card: [{ id: '502', type: 500, subtype: 0, jumptype: 10014, title: 'Daily Mix', cover: 'mix.jpg', cnt: 240000 }] }] }],
      }));
    }
    if (req.method === 'CgiGetTrackInfo') {
      // Shelf A and Shelf B share AL_SHARED on track 1, so dedupeShelfCovers picks AL24 for Shelf B!
      return jsonRes(envelope({
        tracks: [
          mkSong(21, 'S21', 'Song 21', 'AL_SHARED'),
          mkSong(22, 'S22', 'Song 22', 'AL22'),
          mkSong(23, 'S23', 'Song 23', 'AL_SHARED'),
          mkSong(24, 'S24', 'Song 24', 'AL24'),
        ],
      }));
    }
    if (req.method === 'ReportPlayRecentlyInfo' || req.method === 'ListeningMusicReport') {
      return jsonRes(envelope({ ret: 0, code: 0, timeList: [{ type: 2, code: 0 }] }));
    }
    throw new Error(`Unexpected: ${url} ${req.method}`);
  };

  // 1. Music Hall aggregates channels, New Songs, New Albums (800px pic_mid), Singers (circular 800px), and Peak Charts (no Official Radios).
  const hall = await plugin.browse({ page: 'music-hall' });
  assert.equal(hall.title, 'Music Hall');
  assert.deepEqual(hall.sections[0].links.map(l => l.page), ['square', 'charts', 'singers', 'new-songs', 'new-albums', 'hot-search']);
  assert.equal(hall.sections[1].tracks[0].id, 'NS1');
  assert.equal(hall.sections[2].albums[0].id, 'NAL1');
  assert.match(hall.sections[2].albums[0].imageUrl, /T002R800x800M000NAL1_1\.jpg/);
  assert.equal(hall.sections[3].artists[0].id, '0025NhlN2yWrP4');
  assert.match(hall.sections[3].artists[0].imageUrl, /T001R800x800M0000025NhlN2yWrP4\.webp/);
  assert.equal(hall.sections[4].title, 'Peak Charts');
  assert.equal(hall.sections[4].playlists[0].id, 'chart:62');
  assert.equal(hall.sections[4].morePage, 'charts');
  assert.ok(!hall.sections.some(s => s.title === 'Official Radios'));

  // 2. Sub-pages: new-songs, new-albums, singers, radios.
  const nsPage = await plugin.browse({ page: 'new-songs:1' });
  assert.equal(nsPage.sections[0].links.length, 6);
  assert.equal(nsPage.sections[1].tracks[0].id, 'NS1');
  const naPage = await plugin.browse({ page: 'new-albums:2' });
  assert.equal(naPage.sections[0].links.length, 5);
  assert.equal(naPage.sections[1].albums[0].id, 'NAL1');
  const sgPage = await plugin.browse({ page: 'singers:200' });
  assert.equal(sgPage.sections[0].links.length, 6);
  assert.equal(sgPage.sections[1].artists[0].name, '周杰伦');
  const radPage = await plugin.browse({ page: 'radios' });
  assert.equal(radPage.sections.length, 3);
  assert.equal(radPage.sections[0].stations[0].id, 'personal-fm');

  // 3. Full official stations() (>4 stations so MyGo Music keeps 1 hero card with no switch + full station grid) + stationNext('radio:199').
  const sts = await plugin.stations();
  assert.deepEqual(sts.map(s => s.id), ['personal-fm', 'radio:199', 'radio:126', 'radio:345', 'radio:201']);
  assert.equal(sts[0].name, 'Guess You Like');
  assert.equal(sts[1].description, '主题 · 34.3K listening');
  assert.equal(sts[4].description, '心情 · 12K listening');
  const radTracks = await plugin.stationNext({ id: 'radio:199' });
  assert.ok(radTracks.some(tr => tr.id === 'RAD1'));
  assert.ok(radTracks.some(tr => tr.id === 'CGI_R1'));

  // 4. Charts card metadata & Chart detail <br> cleaning + T003 kept at 500x500.
  const chartsPage = await plugin.browse({ page: 'charts' });
  const chartCard = chartsPage.sections[0].playlists[0];
  assert.equal(chartCard.owner, '每日更新 · TOP1 99%');
  assert.equal(chartCard.description, '1. 定义。 2. 每日更新。');
  assert.equal(chartCard.imageUrl, 'https://y.gtimg.cn/music/photo_new/T003R500x500M000TOP62.jpg');
  const chartDetail = await plugin.playlist({ id: 'chart:62' });
  assert.equal(chartDetail.description, '1. 榜单定义。 2. 更新频率：每日更新。');
  assert.equal(chartDetail.owner, 'QQ Music Charts · 2026-12-29 Updated');

  // 5. Personalized signed-in Home has Daily Picks, song shelves as native track rows, then Recommended for You (no Music Hall overlap).
  const homePage = await plugin.home();
  assert.deepEqual(
    homePage.sections.map(s => s.title),
    ['Daily Picks', 'Shelf A', 'Shelf B', 'Recommended for You'],
  );
  assert.deepEqual(homePage.sections[1].tracks.map(tr => tr.id), ['S21', 'S22']);
  assert.match(homePage.sections[1].morePage, /^shelf:[0-9a-f]{16}$/);
  assert.deepEqual(homePage.sections[2].tracks.map(tr => tr.id), ['S23', 'S24']);
  assert.equal(homePage.sections[3].playlists[0].owner, '240K plays');
  assert.ok(storage.get('qqmusic.shelves.v1')?.items?.length === 2);

  // 6. My Page includes VIP expiry date, multi-line description stats, Recently Played, Owned & Saved playlists.
  await plugin.played({ id: 'NS2' });
  const recentList = await plugin.recent();
  assert.deepEqual(recentList.map(tr => tr.id), ['REC_CLOUD1', 'NS2']);

  const me = await plugin.browse({ page: 'me' });
  assert.equal(me.subtitle, 'Super VIP · Valid until 2027-06-30');
  assert.match(me.description, /QQ 12345/);
  assert.ok(me.sections.some(s => s.title === 'Recently Played' && s.tracks[0].id === 'REC_CLOUD1'));
  assert.ok(me.sections.some(s => s.title === 'My Playlists' && s.playlists[0].description === 'Hi All'));
  assert.ok(me.sections.some(s => s.title === 'Saved Playlists' && s.playlists[0].id === '9002'));

  const recentPage = await plugin.browse({ page: 'recent' });
  assert.equal(recentPage.sections[0].tracks[0].id, 'REC_CLOUD1');
});

test('QQ loginType=2 renews automatically across restarts, deduplicates concurrent startup calls, and handles transient cold-start failures without losing login', async () => {
  const pastSec = Math.floor(Date.now() / 1000) - 300000;
  const legacyQQ = {
    musicid: '123456',
    musickey: 'Q_H_L_expired',
    loginType: 2,
    openid: 'op1',
    refresh_token: 'rt1',
    unionid: 'un1',
    encryptUin: 'eu1',
    musickeyCreateTime: pastSec,
    keyExpiresIn: 259200,
  };
  storage.set('qqmusic.auth.v1', legacyQQ);
  storage.set('qqmusic.profile.v1', { id: '123456', name: 'Cached Listener', imageUrl: 'https://example.com/pic.jpg', page: 'me' });

  // 1. Concurrent cold-start account() + isLiked() on an expired QQ session without device:
  //    bootstraps QIMEI + GetSession once, calls Login once with loginType=2, and persists device + new musickey.
  let qimeiCalls = 0, loginCalls = 0, userInfoCalls = 0;
  respond = (url, init) => {
    if (url.includes('api.tencentmusic.com')) {
      qimeiCalls++;
      return jsonRes({ data: JSON.stringify({ data: { q16: 'q16_live', q36: 'q36_live' } }) });
    }
    const body = JSON.parse(init.body);
    if (body.req_0?.method === 'GetSession') {
      return jsonRes(envelope({ session: { uid: 'dev_u', sid: 'dev_s' } }));
    }
    if (body.req?.method === 'Login') {
      loginCalls++;
      assert.equal(body.comm.tmeLoginType, 2);
      assert.strictEqual(body.req.param.musicid, 123456);
      assert.equal(body.req.param.refresh_token, 'rt1');
      assert.strictEqual(body.req.param.loginMode, 2);
      return jsonRes({
        code: 0,
        req: {
          code: 0,
          data: {
            musicid: 123456,
            musickey: 'Q_H_L_renewed',
            loginType: 2,
            refresh_token: 'rt2',
            musickeyCreateTime: Math.floor(Date.now() / 1000),
            keyExpiresIn: 259200,
          },
        },
      });
    }
    if (body.req_0?.method === 'GetLoginUserInfo') {
      userInfoCalls++;
      assert.equal(body.comm.authst, 'Q_H_L_renewed');
      assert.equal(body.comm.uid, 'dev_u');
      return jsonRes(envelope({ info: { nick: 'Live Listener', logo: 'http://y.gtimg.cn/music/photo_new/T001R300x300M000AV.jpg' } }));
    }
    if (body.req_0?.method === 'IsSongFanByMid') {
      assert.equal(body.comm.authst, 'Q_H_L_renewed');
      return jsonRes(envelope({ m_fan: { songA: true } }));
    }
    throw new Error(`Unexpected: ${url} ${init?.body}`);
  };

  const [acct, liked] = await Promise.all([plugin.account(), plugin.isLiked({ ids: ['songA'] })]);
  assert.equal(acct.id, '123456');
  assert.equal(acct.name, 'Live Listener');
  assert.deepEqual(liked, { songA: true });
  assert.equal(qimeiCalls, 1);
  assert.equal(loginCalls, 1);
  assert.equal(userInfoCalls, 1);
  const stored = plugin.qqReadSession();
  assert.equal(stored.musickey, 'Q_H_L_renewed');
  assert.equal(stored.refresh_token, 'rt2');
  assert.equal(stored.device?.uid, 'dev_u');
  assert.equal(storage.get('qqmusic.profile.v1')?.name, 'Live Listener');

  // 2. Subsequent refresh reuses persisted device without re-calling GetQimei.
  storage.set('qqmusic.auth.v1', { ...stored, musickeyCreateTime: pastSec });
  respond = (url, init) => {
    if (url.includes('api.tencentmusic.com')) throw new Error('Should reuse cached device');
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') {
      loginCalls++;
      return jsonRes({
        code: 0,
        req: {
          code: 0,
          data: {
            musicid: 123456,
            musickey: 'Q_H_L_renewed_2',
            loginType: 2,
            musickeyCreateTime: Math.floor(Date.now() / 1000),
            keyExpiresIn: 259200,
          },
        },
      });
    }
    if (body.req_0?.method === 'GetLoginUserInfo') {
      assert.equal(body.comm.authst, 'Q_H_L_renewed_2');
      return jsonRes(envelope({ info: { nick: 'Live Listener' } }));
    }
    throw new Error(`Unexpected: ${url}`);
  };
  assert.equal((await plugin.account()).name, 'Live Listener');
  assert.equal(loginCalls, 2);
  assert.equal(plugin.qqReadSession().musickey, 'Q_H_L_renewed_2');

  // 3. Cold-start transient GetLoginUserInfo failure recovers automatically on retry.
  let attempts = 0;
  respond = (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.req_0.method, 'GetLoginUserInfo');
    attempts++;
    if (attempts === 1) return jsonRes({}, 503);
    return jsonRes(envelope({ info: { nick: 'Recovered After Blip' } }));
  };
  assert.equal((await plugin.account()).name, 'Recovered After Blip');
  assert.equal(attempts, 2);

  // 4. Persistent offline / 503 during cold start keeps stored session and returns persisted profile.
  respond = () => { throw new Error('network down'); };
  const offlineProfile = await plugin.account();
  assert.equal(offlineProfile.id, '123456');
  assert.equal(offlineProfile.name, 'Recovered After Blip');
  assert.equal(plugin.qqReadSession().musickey, 'Q_H_L_renewed_2');

  // 5. Clock-skew safeguard: locally expired session whose proactive Login refresh returns 104401
  //    still verifies musickey against GetLoginUserInfo before wiping storage.
  storage.set('qqmusic.auth.v1', { ...plugin.qqReadSession(), musickeyCreateTime: pastSec });
  respond = (url, init) => {
    if (url.includes('api.tencentmusic.com')) return jsonRes({}, 503);
    const body = JSON.parse(init.body);
    if (body.req?.method === 'Login') return jsonRes({ code: 0, req: { code: 104401, data: {} } });
    if (body.req_0?.method === 'GetLoginUserInfo') {
      return jsonRes(envelope({ info: { nick: 'Still Valid Key' } }));
    }
    throw new Error(`Unexpected: ${url}`);
  };
  assert.equal((await plugin.account()).name, 'Still Valid Key');
  assert.equal(plugin.qqReadSession().musickey, 'Q_H_L_renewed_2');

  // 6. No-WebCrypto (moejs host) fallback: QQ refresh uses ptqrshow + host.crypto.md5 for device bootstrap.
  const oldCrypto = globalThis.crypto;
  const sig = 'c'.repeat(64);
  let qrShowCalls = 0;
  storage.set('qqmusic.auth.v1', { ...legacyQQ, musickey: 'Q_H_L_moejs_old' });
  globalThis.host.crypto.md5 = () => '0123456789abcdef0123456789abcdef';
  respond = (url, init) => {
    if (url.includes('ptqrshow')) {
      qrShowCalls++;
      return new Response(new Uint8Array([1, 2]), {
        status: 200,
        headers: { 'set-cookie': `qrsig=${sig}; Domain=.ptlogin2.qq.com; Path=/` },
      });
    }
    if (url.includes('api.tencentmusic.com')) {
      return jsonRes({ data: JSON.stringify({ data: { q16: 'q16_moejs', q36: 'q36_moejs' } }) });
    }
    const body = JSON.parse(init.body);
    if (body.req_0?.method === 'GetSession') return jsonRes(envelope({ session: { uid: 'mu', sid: 'ms' } }));
    if (body.req?.method === 'Login') {
      return jsonRes({ code: 0, req: { code: 0, data: { musicid: 123456, musickey: 'Q_H_L_moejs_new', loginType: 2 } } });
    }
    if (body.req_0?.method === 'GetLoginUserInfo') return jsonRes(envelope({ info: { nick: 'MoeJS User' } }));
    throw new Error(`Unexpected: ${url}`);
  };
  try {
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    assert.equal((await plugin.account()).name, 'MoeJS User');
    assert.equal(qrShowCalls, 1);
    assert.equal(plugin.qqReadSession().musickey, 'Q_H_L_moejs_new');
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: oldCrypto, configurable: true });
  }
});
