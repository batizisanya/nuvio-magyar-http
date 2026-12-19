// Adapted from palinko91/nuvio-magyar-http's Sorozat.cc provider.
const { createBoundedCache } = require('../cache');
const { resolveAnyEmbed } = require('../utils/hosters');
const { decodeHunter } = require('../utils/crypto_decoders');
const { readBoundedText } = require('../utils/http');

const BASE = 'https://sorozat.cc';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SIX_HOURS = 6 * 60 * 60 * 1000;
const searchCache = createBoundedCache({ maxEntries: 100, ttlMs: SIX_HOURS });
const seriesCache = createBoundedCache({ maxEntries: 80, ttlMs: SIX_HOURS });
const seriesById = createBoundedCache({ maxEntries: 1000, ttlMs: SIX_HOURS });
const seriesByImdb = createBoundedCache({ maxEntries: 500, ttlMs: SIX_HOURS });
const seasonCache = createBoundedCache({ maxEntries: 250, ttlMs: 10 * 60 * 1000 });

function normalize(title) {
  return title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function decodeHtml(text) {
  const entities = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&', nbsp: ' ' };
  return text.replace(/&(quot|apos|lt|gt|amp|nbsp|#\d+|#x[\da-f]+);/gi, (match, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()];
    const n = Number(key.slice(1).replace(/^x/i, '0x'));
    return n <= 0x10ffff ? String.fromCodePoint(n) : match;
  });
}

function textContent(html) {
  return decodeHtml(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Keep the slug even for numeric titles such as "1923". A catalog ID must
// still work on a different server instance, without the search cache.
function parseSorozatCcId(id) {
  const match = /^sorozatcc:series:(\d{1,12})(?::([a-z0-9]+(?:-[a-z0-9]+)*))?(?::(\d{1,4}):(\d{1,6})(?::(.+))?)?$/i.exec(id);
  if (!match) return null;
  const [, seriesId, slug, season, episode, title] = match;
  if (episode && !Number(episode)) return null;
  let name = title || '';
  try { name = decodeURIComponent(name); } catch {}
  const cached = seriesById.get(seriesId);
  return {
    seriesId, slug: slug || cached?.slug || '',
    title: name || cached?.title || '', year: cached?.year || '',
    season: season == null ? null : Number(season),
    episode: episode == null ? null : Number(episode)
  };
}

function seriesIdFor({ seriesId, slug }) {
  return `sorozatcc:series:${seriesId}:${slug}`;
}

function seriesUrl({ seriesId, slug }, season) {
  return `${BASE}/sorozat/${seriesId}/${slug}` + (season == null ? '' : `/evad/${season}`);
}

// Older fork IDs omit the slug. The site routes by numeric ID and renders
// the canonical slug in its season links, even on a generic landing URL.
async function resolveSorozatCcId(id, signal = AbortSignal.timeout(3000)) {
  const parsed = parseSorozatCcId(id);
  if (!parsed || parsed.slug) return parsed;
  const page = await getPage(`${BASE}/sorozat/${parsed.seriesId}/series`, signal).catch(() => null);
  if (!page?.html) return null;
  for (const [, sid, slug] of page.html.matchAll(/\/sorozat\/(\d+)\/([a-z0-9]+(?:-[a-z0-9]+)*)\/evad\/\d+/gi)) {
    if (sid !== parsed.seriesId) continue;
    const title = parsePage(page.html, parsed).title || parsed.title;
    seriesById.set(sid, { title, slug });
    return { ...parsed, title, slug };
  }
  return null;
}

// Livewire signs the original JSON string. Preserve its exact escaping and
// keep the anonymous session together with that snapshot only for this lookup.
function livewireState(html, name, headers) {
  for (const [, value] of html.matchAll(/wire:snapshot="([^"]+)"/g)) {
    const snapshot = decodeHtml(value);
    try {
      if (JSON.parse(snapshot).memo?.name !== name) continue;
    } catch { continue; }
    const csrf = html.match(/name="csrf-token"\s+content="([^"]+)"/)?.[1];
    const cookies = headers.getSetCookie?.() || (headers.get('set-cookie') || '').split(/,(?=\s*[^;,\s]+=)/);
    const cookie = cookies.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
    if (csrf && cookie) return { snapshot, csrf, cookie };
  }
  return null;
}

async function getPage(url, signal) {
  const res = await fetch(url, { signal, redirect: 'error', headers: { 'User-Agent': UA } });
  if (!res.ok) return { status: res.status, html: '' };
  return { status: res.status, headers: res.headers, html: await readBoundedText(res) };
}

async function update(url, session, signal, method, params = [], updates = {}) {
  const calls = method ? [{ path: '', method, params }] : [];
  const r = await fetch(`${BASE}/livewire/update`, {
    method: 'POST', signal, redirect: 'error',
    headers: {
      'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'text/html, application/xhtml+xml',
      'X-Requested-With': 'XMLHttpRequest', 'X-Livewire': 'true', 'X-CSRF-TOKEN': session.csrf,
      Cookie: session.cookie, Referer: url, Origin: BASE
    },
    body: JSON.stringify({ components: [{ snapshot: session.snapshot, updates, calls }] })
  });
  if (!r.ok) return null;
  const component = JSON.parse(await readBoundedText(r)).components?.[0];
  if (!component?.snapshot) return null;
  const snapshot = typeof component.snapshot === 'string' ? component.snapshot : JSON.stringify(component.snapshot);
  return { html: component.effects?.html || '', session: { ...session, snapshot } };
}

function parseSeriesSearchResults(html) {
  const section = html.match(/aria-label="Sorozatok"[\s\S]*?<\/section>/i)?.[0] || html;
  const results = new Map();
  for (const [, seriesId, slug, block] of section.matchAll(/<a\b[^>]*href="\/sorozat\/(\d{1,12})\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const title = textContent(block.match(/<h6\b[^>]*>([\s\S]*?)<\/h6>/i)?.[1] || '');
    if (!title || results.has(seriesId)) continue;
    const year = block.match(/<p\b[^>]*>\s*(\d{4})/i)?.[1] || '';
    const img = block.match(/<img\b[^>]+src="([^"]+)"/i)?.[1];
    let poster = '';
    try { if (img) poster = new URL(decodeHtml(img), BASE).href; } catch {}
    results.set(seriesId, { seriesId, slug, title, year, poster });
  }
  return [...results.values()];
}

async function searchSorozatCc(query, signal) {
  const keyword = query.trim();
  const key = normalize(keyword);
  if (keyword.length < 2 || keyword.length > 200 || !key || signal.aborted) return [];
  const cached = searchCache.get(key);
  if (cached) return cached;
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const page = await getPage(BASE + '/', signal);
    const state = livewireState(page.html, 'search', page.headers);
    if (!state) return [];
    const result = await update(BASE + '/', state, signal, null, [], { searchkeyword: keyword });
    if (!result) continue;
    const items = parseSeriesSearchResults(result.html);
    for (const item of items) seriesById.set(item.seriesId, item);
    return searchCache.set(key, items, items.length ? SIX_HOURS : 120000);
  }
  return [];
}

async function searchSorozatCcCatalog(query, type) {
  if (!query || (type && type !== 'series' && type !== 'all')) return [];
  const results = await searchSorozatCc(query, AbortSignal.timeout(4000)).catch(() => []);
  return results.map(item => ({
    id: seriesIdFor(item), type: 'series', name: item.title,
    year: item.year, poster: item.poster, description: `Sorozat.cc sorozat: ${item.title}`
  }));
}

function parseEpisodeRows(html, seriesId) {
  const rows = new Map();
  for (const [, ep, epId, sid] of html.matchAll(/getLinks\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g)) {
    if (sid === seriesId && Number(ep) > 0 && !rows.has(Number(ep))) rows.set(Number(ep), epId);
  }
  if (!html.includes('getLinks(')) {
    for (const [, epId, row] of html.matchAll(/<tr\b[^>]*\bid=["']episode-(\d+)["'][^>]*>([\s\S]*?)<\/tr>/gi)) {
      const ep = Number(textContent(row).match(/(\d+)\s*\.?\s*(?:r[eé]sz|epiz[oó]d)/i)?.[1]);
      if (ep > 0 && !rows.has(ep)) rows.set(ep, epId);
    }
  }
  return rows;
}

function parsePage(html, series, season) {
  const heading = textContent(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '');
  const title = heading.replace(/\s*—.*$/, '').trim();
  const poster = decodeHtml(html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1] || '');
  const imdbId = html.match(/https?:\/\/(?:www\.)?imdb\.com\/title\/(tt\d+)\b/i)?.[1];
  const seasons = new Set();
  for (const [, sid, s] of html.matchAll(/\/sorozat\/(\d+)\/[a-z0-9-]+\/evad\/(\d{1,4})\b/gi)) {
    if (sid === series.seriesId) seasons.add(Number(s));
  }
  const rows = parseEpisodeRows(html, series.seriesId);
  const pageSeason = heading.match(/(\d+)\s*\.\s*évad/i)?.[1];
  if (season != null && pageSeason && Number(pageSeason) !== season) rows.clear();
  return { title, poster, imdbId, seasons, rows };
}

async function readSeason(series, season, signal) {
  const url = seriesUrl(series, season);
  const cached = seasonCache.get(url);
  if (cached) return cached;
  const { html, status } = await getPage(url, signal);
  const page = { status, ...parsePage(html, series, season) };
  // Only keep parsed metadata. A later playback request gets fresh cookies.
  if (page.rows.size && !signal.aborted) seasonCache.set(url, page);
  return page;
}

async function discoverSeries(series, signal, firstPage) {
  const [landing, first] = await Promise.all([
    readSeason(series, null, signal).catch(() => null),
    firstPage || readSeason(series, 1, signal).catch(() => null)
  ]);
  if (!landing?.title && !first?.rows.size && !landing?.seasons.size) return null;
  const title = landing?.title || first?.title || series.title || series.slug.replace(/-/g, ' ');
  const poster = landing?.poster || first?.poster || series.poster || '';
  const imdbId = first?.imdbId || landing?.imdbId;
  if (first?.imdbId && landing?.imdbId && first.imdbId !== landing.imdbId) return null;
  seriesById.set(series.seriesId, { ...series, title, poster });
  const id = seriesIdFor(series);
  const seasons = {};
  const expected = new Set([1, ...(landing?.seasons || []), ...(first?.seasons || [])]);
  let complete = true;
  const addSeason = (s, page) => {
    if (!page?.rows.size || (imdbId && page.imdbId && page.imdbId !== imdbId)) {
      complete = false;
      return;
    }
    seasons[s] = [...page.rows.keys()].sort((a, b) => a - b).map(episode => ({
      id: `${id}:${s}:${episode}:${encodeURIComponent(title)}`,
      season: s, episode, name: `${episode}. rész`, thumbnail: poster,
      overview: `${title} – ${s}. évad, ${episode}. rész`
    }));
  };
  addSeason(1, first);
  // On a slow connection include the latest seasons in partial responses.
  // Subsequent lookups reuse the completed pages and can fill in older gaps.
  const others = [...expected].filter(s => s !== 1).sort((a, b) => b - a);
  for (let i = 0; i < others.length && !signal.aborted; i += 3) {
    await Promise.all(others.slice(i, i + 3).map(async s => {
      addSeason(s, await readSeason(series, s, signal).catch(() => null));
    }));
  }
  // The navigation sometimes lags behind recently published seasons.
  let next = Math.max(...expected) + 1;
  for (let i = 0; i < 5 && !signal.aborted; i++, next++) {
    const page = await readSeason(series, next, signal).catch(() => null);
    if (page?.status === 404) break;
    addSeason(next, page);
    if (!seasons[next]) break;
    if (i === 4) complete = false;
  }
  if (!Object.keys(seasons).length) return null;
  return {
    id, name: title, poster, background: poster, year: series.year || '', imdbId,
    description: `Sorozat.cc sorozat: ${title}`, genres: ['Sorozat'], seasons,
    complete: complete && !signal.aborted
  };
}

async function getSorozatCcSeriesEpisodes(id, signal = AbortSignal.timeout(8500), firstPage = null) {
  const series = await resolveSorozatCcId(id, signal);
  if (!series?.slug) return null;
  return seriesCache.getOrLoad(seriesIdFor(series), () => discoverSeries(series, signal, firstPage), {
    shouldCache: Boolean, ttlMs: data => data.complete ? SIX_HOURS : 120000
  });
}

// Exact, year-compatible titles can be used for playback. Merging episodes
// into an IMDb catalog entry additionally requires the site's own IMDb link.
async function* candidates(titles, year, imdbId, signal) {
  const seen = new Set();
  const known = seriesByImdb.get(imdbId);
  if (known) {
    seen.add(known.seriesId);
    yield known;
  }
  const queries = new Map();
  for (const title of titles) {
    if (title && title !== imdbId && !queries.has(normalize(title))) queries.set(normalize(title), title);
  }
  const alternatives = [];
  for (const query of queries.values()) {
    const results = await searchSorozatCc(query, signal).catch(() => []);
    for (const item of results) {
      if (seen.size >= 4 || signal.aborted) return;
      if (seen.has(item.seriesId)) continue;
      if (!queries.has(normalize(item.title)) || (year && item.year && Math.abs(item.year - parseInt(year, 10)) > 2)) {
        if (imdbId) alternatives.push(item);
        continue;
      }
      seen.add(item.seriesId);
      yield item;
    }
  }
  // Give both HU and English exact matches a chance before checking aliases.
  for (const item of alternatives) {
    if (seen.size >= 4 || signal.aborted) return;
    if (seen.has(item.seriesId)) continue;
    seen.add(item.seriesId);
    yield { ...item, requireImdb: true };
  }
}

async function getSorozatCcEpisodesByImdb(imdbId, titles, signal = AbortSignal.timeout(6000)) {
  if (!/^tt\d+$/.test(imdbId)) return null;
  for await (const item of candidates(titles, null, imdbId, signal)) {
    const cached = seriesCache.get(seriesIdFor(item));
    if (cached?.imdbId === imdbId) return cached;
    const first = await readSeason(item, 1, signal).catch(() => null);
    if (first?.imdbId !== imdbId) continue;
    seriesByImdb.set(imdbId, item);
    const data = await getSorozatCcSeriesEpisodes(seriesIdFor(item), signal, first);
    if (data?.imdbId === imdbId) return data;
  }
  return null;
}

function languageLabel(hint) {
  const text = normalize(hint);
  if (/\bnem magyar|nincs (?:magyar )?szinkron|szinkron nelkul/.test(text)) return '';
  if (/magyar szinkron|szinkronos/.test(text)) return 'Magyar szinkron (forrás szerint)';
  if (/magyar felirat|feliratos/.test(text)) return 'Magyar felirat (forrás szerint)';
  return '';
}

// Only pass recognized hosters to the shared resolver. In particular,
// unknown watch pages and download links are not playable media.
const EMBED_HOSTS = [
  'play.d.tube', 'videa.hu', 'videakid.hu', 'indavideo.hu', 'ok.ru', 'odnoklassniki.ru',
  'voe.sx', 'voe.to', 'susanexpectcare.com', 'sbot.cf', 'streambot.click',
  'streamruby.com', 'rubystm.com', 'rubyvid.com', 'vtbe.to', 'vidara.to',
  'filemoon.sx', 'filemoon.to', 'filemoon.in', 'filemoon.link', 'moonmov.pro',
  'mixdrop.co', 'mixdrop.ch', 'mixdrop.ag', 'mixdrop.is', 'mxdrop.to',
  'vidmoly.to', 'vidmoly.me', 'vidmoly.biz', 'vidoza.net', 'streamwish.to',
  'luluvdo.com', 'luluvid.com', 'lulustream.com', 'supervideo.tv', 'speedfiles.net'
];

function hostUrl(raw, allowed) {
  try {
    const url = new URL(raw, BASE);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (allowed.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return url;
  } catch {}
  return null;
}

function episodeLinks(html, episode, epId) {
  const targets = new Map();
  // Both sources can occur in the same response. Never pick an adjacent
  // episode's table, even if the requested table is empty.
  const sections = html.split(/<tr\b[^>]*\bid=["']episode-links-(\d+)["'][^>]*>/i);
  for (let i = 1; i < sections.length; i += 2) {
    if (Number(sections[i]) !== episode) continue;
    const body = sections[i + 1].split(/<\/table>/i)[0];
    for (const [, row] of body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
      const href = cells[0]?.match(/<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
      const url = href && hostUrl(decodeHtml(href), EMBED_HOSTS);
      if (!url) continue;
      const lang = languageLabel(textContent(cells[3] || ''));
      targets.set(url.href, { url, lang, rank: lang.startsWith('Magyar szinkron') ? 0 : 2 });
    }
  }
  for (const [, id, linkId] of html.matchAll(/setIframeUrl\(\s*(\d+)\s*,\s*(\d+)\s*\)/g)) {
    if (id === epId) targets.set(linkId, { linkId, rank: 1 });
  }
  return [...targets.values()].sort((a, b) => a.rank - b.rank).slice(0, 16);
}

// Older Sbot links point to a Streambot landing page and then a VOE URL.
// Check each redirect explicitly and decode only data, never execute page JS.
async function resolveStreambot(url, season, episode, signal) {
  const options = { signal, redirect: 'manual', headers: { 'User-Agent': UA } };
  let response = await fetch(url, options);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    url = hostUrl(response.headers.get('location'), ['streambot.click']);
    if (!url) return null;
    response = await fetch(url, options);
  }
  if (!response.ok || !hostUrl(url, ['streambot.click'])) return null;
  const html = await readBoundedText(response, 1024 * 1024);
  if (/captcha|turnstile|cf-challenge/i.test(html)) return null;
  const label = html.match(/<h1[^>]*>[^<]*?(\d+)\.\s*[ée]vad\s+(\d+)\.\s*epiz[oó]d/i);
  if (label && (Number(label[1]) !== season || Number(label[2]) !== episode)) return null;
  const match = html.match(/decodeURIComponent\(escape\(r\)\)\}\(\s*"([^"]+)",\s*(\d+),\s*"([^"]+)",\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/);
  if (!match) return null;
  const decoded = decodeHunter(match[1], +match[2], match[3], +match[4], +match[5], +match[6]);
  const playback = hostUrl(decoded.match(/https:\/\/[^\s"'<>]+\/videoplayback\.php\?hash=[a-z0-9]+/i)?.[0], ['streambot.click']);
  if (!playback || playback.origin !== url.origin) return null;
  const redirect = await fetch(playback, options);
  await redirect.body?.cancel();
  if (redirect.status < 300 || redirect.status >= 400) return null;
  return hostUrl(redirect.headers.get('location'), ['voe.sx', 'voe.to', 'susanexpectcare.com']);
}

function normalizeStream(stream, label, lang, embed) {
  const url = new URL(stream.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
  const height = Number(stream.height || String(stream.quality).match(/\d{3,4}/)?.[0] || 0);
  const isHls = stream.isHls || /\.m3u8$/i.test(url.pathname);
  const quality = height ? `${height}p` : isHls ? 'HLS' : 'MP4';
  const hoster = stream.hoster || embed.hostname.replace(/^www\./, '');
  const language = lang || (stream.hoster === 'DTube' && stream.title.includes('Magyar felirat') ? 'Magyar felirat' : 'Nyelv ismeretlen');
  return {
    source: 'sorozatcc', name: `Sorozat.cc\n${quality}`, title: `${label}\n${hoster} • ${language}`,
    url: url.href, playerUrl: embed.href, hoster, quality, height, isHls: Boolean(isHls),
    behaviorHints: {
      ...stream.behaviorHints, bingeGroup: `hu-sorozatcc-${hoster.toLowerCase().replace(/[^a-z0-9]/g, '')}-${height}`
    }
  };
}

async function resolveEpisode(series, meta, signal) {
  const { season, episode, clientIp } = meta;
  const url = seriesUrl(series, season);
  const imdbId = /^tt\d+$/.test(meta.imdbId) ? meta.imdbId : null;
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const page = await getPage(url, signal);
    if (!page.html) return [];
    const info = parsePage(page.html, series, season);
    if (imdbId && info.imdbId && info.imdbId !== imdbId) return [];
    if (series.requireImdb && info.imdbId !== imdbId) return [];
    if (imdbId && info.imdbId === imdbId) seriesByImdb.set(imdbId, series);
    const epId = info.rows.get(episode);
    if (!epId) continue;
    const state = livewireState(page.html, 'series.episode-links', page.headers);
    if (!state) return [];
    const links = await update(url, state, signal, 'getLinks', [episode, Number(epId), Number(series.seriesId)]);
    if (!links) continue;
    const targets = episodeLinks(links.html, episode, epId);
    // Reserve a worker for the embedded player even on pages with a long
    // list of slow external hosts.
    const button = targets.findIndex(target => target.linkId);
    if (button >= 4) targets.splice(3, 0, ...targets.splice(button, 1));
    const label = `${info.title || series.title || series.slug} S${season}E${episode}`;
    const streams = new Map();
    let stale = false;
    async function resolveTarget(target) {
      let embed = target.url;
      if (target.linkId) {
        const result = await update(url, links.session, signal, 'setIframeUrl', [Number(epId), Number(target.linkId)]);
        if (!result) { stale = true; return; }
        const { data } = JSON.parse(result.session.snapshot);
        embed = hostUrl(data?.iframeVideo || data?.embedUrl, EMBED_HOSTS);
      }
      if (embed && hostUrl(embed, ['sbot.cf', 'streambot.click'])) {
        embed = await resolveStreambot(embed, season, episode, signal);
      }
      if (!embed || signal.aborted) return;
      const resolved = await resolveAnyEmbed(embed.href, 'Sorozat.cc', label, clientIp, signal);
      for (const stream of resolved) {
        if (!stream?.url || streams.has(stream.url) || signal.aborted) continue;
        const item = normalizeStream(stream, label, target.lang, embed);
        if (item) streams.set(item.url, item);
      }
    }
    // Let slow hosters finish independently. A slow sibling must not discard
    // a playable stream when the addon's provider timeout expires.
    const worker = async () => {
      while (!signal.aborted && !streams.size && targets.length) {
        await resolveTarget(targets.shift()).catch(() => {});
      }
    };
    const workers = Array.from({ length: Math.min(4, targets.length) }, worker);
    await Promise.race([
      Promise.all(workers),
      new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    ]);
    if (streams.size || !stale) return [...streams.values()];
  }
  return [];
}

async function scrapeSorozatCc(meta) {
  if (!meta || meta.type !== 'series' || !Number.isInteger(meta.season) || meta.season < 0 ||
      !Number.isInteger(meta.episode) || meta.episode < 1) return [];
  const signal = AbortSignal.timeout(Math.max(1, (meta.timeoutMs || 6000) - 100));
  try {
    if (meta.imdbId?.startsWith('sorozatcc:')) {
      const series = await resolveSorozatCcId(meta.imdbId, signal);
      return series?.slug ? await resolveEpisode(series, meta, signal) : [];
    }
    const imdbId = /^tt\d+$/.test(meta.imdbId) ? meta.imdbId : null;
    for await (const series of candidates([meta.hungarianTitle, meta.englishTitle], meta.year, imdbId, signal)) {
      const streams = await resolveEpisode(series, meta, signal);
      if (streams.length) return streams;
    }
  } catch {}
  return [];
}

module.exports = {
  scrapeSorozatCc, searchSorozatCcCatalog, getSorozatCcSeriesEpisodes, getSorozatCcEpisodesByImdb,
  parseSorozatCcId, resolveSorozatCcId, seriesIdFor
};
