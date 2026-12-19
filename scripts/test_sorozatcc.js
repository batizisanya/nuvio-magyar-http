// Offline integration checks. Run with node --test scripts/test_sorozatcc.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { parseSorozatCcId, scrapeSorozatCc } = require('../src/scrapers/sorozatcc');
const { resolveAnyEmbed } = require('../src/utils/hosters');
const { getMediaMeta } = require('../src/utils/meta');

const realFetch = global.fetch;
const requests = [];
const series = 'sorozatcc:series:28:1923';
const player = 'https://play.d.tube?v=EwTAf6d7fJ6PJck625Mo9U';
const uuid = '70e11782-9d5a-4860-b8d2-3398576d8323';
const master = `https://nas1.d.tube/videos/${uuid}/master.m3u8`;
let sessionNumber = 0;
let failOnce = false;
let stallButton = false;
let server, base;

function page(name, html = '') {
  const token = ++sessionNumber;
  const snapshot = JSON.stringify({ memo: { name }, token }).replace(/"/g, '&#34;');
  const headers = new Headers();
  headers.append('set-cookie', `XSRF-TOKEN=xsrf${token}; Path=/; Secure`);
  headers.append('set-cookie', `site_session=session${token}; Path=/; HttpOnly`);
  return new Response(`<meta name="csrf-token" content="csrf${token}">
    <div wire:snapshot="${snapshot}" wire:id="x">${html}</div>`, { headers });
}

function component(snapshot, html = '') {
  return Response.json({ components: [{ snapshot: JSON.stringify(snapshot), effects: { html } }] });
}

function linkTable(episode, url, lang) {
  return `<tr id="episode-links-${episode}"><td><table><tbody><tr>
    <th>1</th><td><a href="${url}">Megnyitás</a></td><td>DTube</td><td>HD</td><td>${lang}</td>
  </tr></tbody></table></td></tr>`;
}

async function fixtureFetch(input, opts = {}) {
  const url = new URL(input);
  const { hostname, pathname } = url;
  requests.push({ url: url.href, ...opts });
  if (hostname === 'v3-cinemeta.strem.io' && pathname.startsWith('/meta/series/')) {
    const id = pathname.split('/').pop().split('.')[0];
    return Response.json({ meta: {
      id, type: 'series', name: '1923', videos: [{ id: `${id}:1:1`, season: 1, number: 1, name: 'Pilot' }]
    } });
  }
  if (hostname === 'api.themoviedb.org' && pathname.includes('/find/')) {
    return Response.json({ tv_results: [{ name: '1923' }] });
  }
  if (url.href === master) return new Response(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4000,RESOLUTION=1280x720
720p/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200,RESOLUTION=640x360
360p/video.m3u8
#EXT-X-STREAM-INF:RESOLUTION=1920x1080
https://unrelated.example/video.m3u8`);
  if (hostname !== 'sorozat.cc') return new Response('', { status: 404 });
  if (pathname === '/') return page('search');
  if (pathname === '/sorozat/31/series') {
    return new Response('<h1>Másik sorozat</h1><a href="/sorozat/31/masik-sorozat/evad/1"></a>');
  }
  if (pathname === '/livewire/update') {
    const { snapshot, calls, updates } = JSON.parse(opts.body).components[0];
    const state = JSON.parse(snapshot);
    if (updates.searchkeyword) {
      return component(state, `<section aria-label="Sorozatok">
        <a href="/sorozat/28/1923"><img src="/poster.jpg"><h6>1923</h6><p>2022</p></a>
        <a href="/sorozat/29/1923-extra"><h6>1923 Extra</h6></a></section>`);
    }
    if (failOnce) {
      failOnce = false;
      return new Response('', { status: 419 });
    }
    if (calls[0].method === 'getLinks') {
      const [episode, epId] = calls[0].params;
      const html = episode === 1
        ? `<button wire:click="setIframeUrl(${epId}, 123)"></button>`.repeat(2)
        : linkTable(episode, player, 'Magyar szinkron') + linkTable(episode, 'https://play.d.tube.invalid/?v=abc', '');
      const slow = stallButton ? `<button wire:click="setIframeUrl(${epId}, 456)"></button>` : '';
      return component({ ...state, refreshed: true }, html + slow +
        `<button wire:click="setIframeUrl(777, 999)"></button>` + linkTable(77, 'https://play.d.tube?v=wrong', ''));
    }
    if (calls[0].params[1] === 456) {
      return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
    }
    return component({ ...state, data: { embedUrl: player } });
  }
  const match = pathname.match(/^\/sorozat\/(28|30)\/1923(?:\/evad\/(\d+))?$/);
  if (!match || Number(match[2]) > 2) return new Response('', { status: 404 });
  const [, sid, season] = match;
  if (sid === '30' && season === '2') return new Response('', { status: 503 });
  const nav = `<a href="/sorozat/${sid}/1923/evad/0"></a><a href="/sorozat/99/other/evad/9"></a>`;
  const rows = season === '0' ? '<tr id="episode-200"><td>1. rész</td></tr>' :
    `getLinks(2, 102, ${sid}) getLinks(1, 101, ${sid}) getLinks(1, 101, ${sid}) getLinks(8, 808, 99)`;
  return page('series.episode-links', `<h1>1923</h1>${nav}<a href="https://www.imdb.com/title/tt9999001/"></a>${rows}`);
}

before(async () => {
  // NetMozi uses a separate socket client, so keep it out of the offline catalog fixture.
  require('../src/scrapers/netmozi').searchNetMozi = async () => [];
  global.fetch = fixtureFetch;
  server = require('../server').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  global.fetch = realFetch;
  server.close();
  server.closeAllConnections?.();
});

async function request(path, sources = ['sorozatcc']) {
  const config = Buffer.from(JSON.stringify({ sources, timeout: 1000 })).toString('base64url');
  return realFetch(`${base}/${config}${path}`, { redirect: 'manual' });
}

test('default configuration, provider selection, manifest and search caches agree', async () => {
  const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
  assert.match(html, /value="sorozatcc" checked/);
  const manifest = await (await realFetch(base + '/manifest.json')).json();
  const disabled = await (await request('/manifest.json', ['videa'])).json();
  for (const resource of ['stream', 'meta']) {
    const prefixes = m => m.resources.find(r => r.name === resource).idPrefixes;
    assert.ok(prefixes(manifest).includes('sorozatcc:'));
    assert.ok(prefixes(manifest).includes('tt'));
    assert.ok(!prefixes(disabled).includes('sorozatcc:'));
  }
  const path = '/catalog/series/hu-series/search=1923.json';
  const enabled = await (await request(path)).json();
  assert.equal(enabled.metas.find(m => m.id === series).poster, 'https://sorozat.cc/poster.jpg');
  assert.ok(enabled.metas.some(m => m.id === 'sorozatcc:series:29:1923-extra'));
  const count = requests.length;
  const off = await (await request(path, ['videa'])).json();
  assert.ok(!off.metas.some(m => m.id.startsWith('sorozatcc:')));
  assert.deepEqual(await (await request(`/meta/series/${series}.json`, ['videa'])).json(), { meta: null });
  assert.deepEqual(await (await request(`/stream/series/${series}:1:1.json`, ['videa'])).json(), { streams: [] });
  assert.ok(!requests.slice(count).some(r => r.url.startsWith('https://sorozat.cc')));
});

test('numeric slugs and season zero survive metadata and selector round trips', async () => {
  assert.equal(parseSorozatCcId(series).slug, '1923');
  assert.equal(parseSorozatCcId('sorozatcc:series:28:../unsafe:1:1'), null);
  const { meta } = await (await request(`/meta/series/${series}.json`)).json();
  assert.equal(meta.id, series);
  assert.deepEqual(meta.videos.map(v => [v.season, v.episode]), [[0, 1], [1, 1], [1, 2], [2, 1], [2, 2]]);
  const first = meta.videos[0];
  assert.equal(first.id, series + ':0:1:1923');
  assert.equal((await getMediaMeta('series', first.id)).season, 0);
  assert.ok(!('name' in first));
  const episodes = await (await realFetch(`${base}/api/episodes?id=${series}`)).json();
  assert.equal(episodes.seasons[2].length, 2);
  assert.ok(!requests.some(r => r.url.endsWith('/evad/9')));
  const partial = await request('/meta/series/sorozatcc:series:30:1923.json');
  assert.match(partial.headers.get('cache-control'), /max-age=60,/);
  assert.ok((await partial.json()).meta.videos.length);
});

test('a stale anonymous session is replaced and passed to the exact episode button', async () => {
  failOnce = true;
  const start = requests.length;
  const { streams } = await (await request(`/stream/series/${series}:1:1:1923.json`)).json();
  assert.deepEqual(streams.map(s => s.height), [720, 360]);
  assert.ok(streams.every(s => s.source === 'sorozatcc' && s.isHls && s.url.startsWith(`https://nas1.d.tube/videos/${uuid}/`)));
  assert.equal(streams[0].behaviorHints.proxyHeaders.request.Referer, 'https://play.d.tube/');
  assert.ok(!JSON.stringify(streams).includes('site_session'));
  const calls = requests.slice(start).filter(r => r.method === 'POST');
  const bodies = calls.map(r => JSON.parse(r.body).components[0]);
  assert.deepEqual(bodies.map(b => b.calls[0].params), [[1, 101, 28], [1, 101, 28], [101, 123]]);
  assert.notEqual(calls[0].headers.Cookie, calls[1].headers.Cookie);
  assert.equal(calls[1].headers.Cookie, calls[2].headers.Cookie);
  const state = JSON.parse(bodies[2].snapshot);
  assert.equal(state.refreshed, true);
  assert.equal(calls[2].headers['X-CSRF-TOKEN'], `csrf${state.token}`);
  assert.equal(calls[2].headers.Cookie, `XSRF-TOKEN=xsrf${state.token}; site_session=session${state.token}`);
  assert.ok(requests.some(r => r.url.includes('nas2.d.tube')));
});

test('the configurator test route preserves the series slug and resolves direct table links', async () => {
  const response = await realFetch(`${base}/api/test?id=${series}&sources=sorozatcc&season=2&episode=2&timeout=1000`);
  const data = await response.json();
  assert.equal(data.queryId, series + ':2:2');
  assert.equal(data.seriesEpisodes.id, series);
  assert.equal(data.streams.length, 2);
  assert.match(data.streams[0].title, /Magyar szinkron/);
  assert.ok(!requests.some(r => r.url.includes('.invalid')));
});

test('IMDb merges keep shared episode IDs and require an exact IMDb link', async () => {
  const matched = await (await request('/meta/series/tt9999001.json')).json();
  assert.equal(matched.meta.videos.length, 5);
  assert.equal(matched.meta.videos[1].id, 'tt9999001:1:1');
  assert.equal(matched.meta.videos[2].id, series + ':1:2:1923');
  assert.equal((await request('/meta/series/tt9999001.json', ['videa'])).status, 302);
  assert.equal((await request('/meta/series/tt9999002.json')).status, 302);
  const bad = await (await request('/stream/series/tt9999002:1:1.json')).json();
  assert.deepEqual(bad.streams, []);
  const good = await (await request('/stream/series/tt9999001:1:1.json?qualities=720p')).json();
  assert.deepEqual(good.streams.map(s => s.height), [720]);
});

test('missing episodes, movies and invalid DTube IDs produce no streams', async () => {
  const before = requests.length;
  assert.deepEqual(await resolveAnyEmbed('https://play.d.tube?v=invalid0'), []);
  assert.deepEqual(await scrapeSorozatCc({ type: 'movie', season: 1, episode: 1, englishTitle: '1923' }), []);
  assert.equal(requests.length, before);
  assert.deepEqual(await scrapeSorozatCc({ type: 'series', imdbId: series, season: 1, episode: 8 }), []);
  assert.ok(!requests.slice(before).some(r => r.method === 'POST'));
});

test('legacy IDs recover their own slug after a cold start', async () => {
  const meta = await getMediaMeta('series', 'sorozatcc:series:31:2:5');
  assert.equal(meta.hungarianTitle, 'Másik sorozat');
  assert.equal(meta.season, 2);
  assert.equal(meta.episode, 5);
  assert.equal(parseSorozatCcId(meta.imdbId).slug, 'masik-sorozat');
});

test('a stalled player cannot discard a completed stream at the provider deadline', async () => {
  stallButton = true;
  try {
    const data = await (await request(`/stream/series/${series}:0:1.json?timeout=350`)).json();
    assert.deepEqual(data.streams.map(s => s.height), [720, 360]);
    assert.ok(requests.some(r => r.body?.includes('[200,456]') && r.signal.aborted));
  } finally {
    stallButton = false;
  }
});
