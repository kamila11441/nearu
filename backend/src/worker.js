// Nearu backend: a Cloudflare Worker + KV storage + Workers AI. All on Cloudflare's free plan, no card needed.
//
// Any city someone adds in the app gets watched automatically:
//   1. The app asks GET /city?name=Warsaw.
//   2. If Warsaw is new, the Worker finds it on the map, adds it to the watch list,
//      and builds its first update straight away (the app shows "checking" meanwhile).
//   3. Every 30 minutes the cron updates the cities that have waited longest,
//      a few per run, so the free limits are never crossed.
//   4. Cities nobody has opened for 14 days drop off the list on their own.
//
// KV entries
//   watchlist              -> { "<slug>": { name, lastSeen, checkedAt } }
//   cities/<slug>.json     -> { city, country, tz, lat, lon, temp, sky, emergency, events:[...], seen:[...], checkedAt }
//
// Routes
//   GET /city?name=Lisbon      -> that city's update (starts watching it if new)
//   GET /cities                -> cities being watched
//   POST /check?name=Lisbon    -> "Check now" button: rebuild one city right away (with limits)
//   POST /refresh?name=Lisbon  (header x-admin-key) -> rebuild one city now, no limits

import { localInfo, coveredCountries, localLanguageCountries } from './local.js';

const AI_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8-fast';
const NEWS_WINDOW = '24h';
const QUAKE_RADIUS_KM = 300;
const MAX_STORIES_PER_CITY = 12;  // stories the AI sorts and scores
const MAX_HEADLINES = 40;        // all stories kept and shown, sorted or not

// Free-plan guard rails
const CITIES_PER_RUN = 3;        // cities updated each 30-minute run (keeps under 50 outside requests per run)
const MAX_CITIES = 40;           // most cities watched at once; with 4 per run each updates at least every ~5 h
const FORGET_AFTER_DAYS = 14;    // stop watching a city nobody has opened for this long
const MIN_GAP_MINUTES = 25;      // never rebuild the same city more often than this
const CHECK_NOW_GAP_MINUTES = 5; // "Check now" for the same city at most this often
const CHECK_NOW_PER_DAY = 100;   // "Check now" presses allowed per day across everyone

// Words GDELT searches for. GDELT translates non-English articles, so English terms
// also match local-language coverage.
const TOPICS = [
  'accident', 'crash', 'explosion', 'fire', 'flood', 'storm', 'earthquake',
  '"power outage"', 'blackout', 'strike', 'protest', 'evacuation', 'shooting',
  '"road closed"', 'derailment', '"flight cancellations"', 'landslide', 'heatwave',
];

// Emergency numbers by country code. Add more as you add countries.
const EMERGENCY = {
  PT: '112', ES: '112', FR: '112', DE: '112', IT: '112', PL: '112', NL: '112', GB: '999 / 112',
  IE: '112', AT: '112', CZ: '112', GR: '112', SE: '112', NO: '112', DK: '112', FI: '112',
  US: '911', CA: '911', MX: '911', JP: '110 police / 119 fire, ambulance', KR: '112 / 119',
  CN: '110 / 120', TH: '191 / 1669', AU: '000', NZ: '111', IN: '112', TR: '112', BR: '190 / 192',
};

const WEATHER = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Foggy', 48: 'Foggy',
  51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers',
  95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm' };

// ---------- helpers ----------

const slug = (s) => String(s).trim().toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,x-admin-key' };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=60', ...cors } });

async function getJSON(env, key, fallback) {
  try { return (await env.KV.get(key, 'json')) ?? fallback; } catch { return fallback; }
}
const putJSON = (env, key, data) => env.KV.put(key, JSON.stringify(data));


async function fetchJSON(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'Nearu/0.1 (loved-one area check)' } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const text = await r.text();
  try { return JSON.parse(text); } catch { return null; } // GDELT returns plain text on bad queries
}

// ---------- sources ----------

// City name -> coordinates, country, timezone (Open-Meteo geocoding, free, no key)
async function geocode(name, countryCode) {
  const cc = countryCode ? `&countryCode=${countryCode}` : '';
  const d = await fetchJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=en${cc}`);
  const g = d?.results?.[0];
  if (!g) return null;
  return { name: g.name, lat: g.latitude, lon: g.longitude, country: g.country, cc: g.country_code, tz: g.timezone, pop: g.population || null };
}

// The city's name as it's written locally, e.g. "תל אביב-יפו" for Tel Aviv.
async function geocodeLocal(name, cc, lang) {
  const d = await fetchJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=${lang}&countryCode=${cc}`);
  return d?.results?.[0]?.name || null;
}

// Current temperature and sky (Open-Meteo, free, no key)
async function weather(place) {
  try {
    const d = await fetchJSON(`https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}&current=temperature_2m,weather_code`);
    return { temp: Math.round(d.current.temperature_2m), sky: WEATHER[d.current.weather_code] || '' };
  } catch { return { temp: null, sky: '' }; }
}

// Each source reports how it went, so /debug can show which one is failing.
const status = {};

// News articles mentioning the city plus an incident word (GDELT DOC 2.0, free, no key).
// GDELT reads news worldwide in many languages and translates it.
async function gdelt(place, retry = true) {
  const q = `"${place.name}" (${TOPICS.join(' OR ')})`;
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(q)}`
    + `&mode=artlist&format=json&sort=datedesc&maxrecords=40&timespan=${NEWS_WINDOW}`;
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'Nearu/0.1 (loved-one area check)' } });
    const text = await r.text();
    let d = null; try { d = JSON.parse(text); } catch {}
    if (!r.ok || !d) {
      // GDELT allows one request every 5 seconds per address, and Cloudflare addresses are shared. Wait and try once more.
      if (retry && (r.status === 429 || /limit requests/i.test(text))) { await new Promise((ok) => setTimeout(ok, 5500)); return gdelt(place, false); }
      status.gdelt = `error ${r.status}: ${text.slice(0, 120)}`; return [];
    }
    const list = (d.articles || []).map((a) => ({
      id: 'g:' + a.url, kind: 'news', title: a.title, url: a.url, source: a.domain,
      lang: a.language, country: a.sourcecountry,
      time: String(a.seendate || '').replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'),
    }));
    status.gdelt = list.length;
    return list;
  } catch (e) { status.gdelt = 'error: ' + e.message; return []; }
}

// A second news source: Google News search results (free RSS, no key). Catches what GDELT misses.
const decode = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&nbsp;/g, ' ').trim();
// Some feeds send text that was decoded with the wrong character set ("itâ€™s" instead of "it’s"). Repair it.
const CP1252 = { '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c,
  'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f };
function fixText(s) {
  s = String(s || '');
  if (!/[ÃÂâÅÄ][\u0080-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/.test(s)) return s;
  const bytes = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 0x100) bytes.push(c); else if (CP1252[ch] != null) bytes.push(CP1252[ch]); else return s;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); } catch { return s; }
}
// Google News search (free RSS, no key): once in English, and once in the local language with the city's local name.
const GN_HL = { 'PT:pt-150': 'pt-PT', 'BR:pt-419': 'pt-BR', 'CN:zh-Hans': 'zh-CN', 'TW:zh-Hant': 'zh-TW', 'HK:zh-Hant': 'zh-HK' };
const orQuery = (name, words) => `"${name}" (${words.map((w) => (w.includes(' ') ? `"${w}"` : w)).join(' OR ')})`;
async function googleSearch(q, edition, lang) {
  const [gl, ceidLang] = edition.split(':');
  const hl = GN_HL[edition] || ceidLang;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:1d')}&hl=${hl}&gl=${gl}&ceid=${edition}`;
  // A 503 means "busy right now", so wait a moment and ask once more.
  let r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Nearu/0.1)' } });
  if (r.status === 503 || r.status === 429) { await new Promise((ok) => setTimeout(ok, 2000)); r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Nearu/0.1)' } }); }
  if (!r.ok) throw new Error(`error ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 20).map((m) => {
    const get = (tag) => decode((m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1]);
    const source = get('source');
    const title = get('title').replace(new RegExp(`\\s+-\\s+${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), '');
    const when = new Date(get('pubDate'));
    return { id: 'n:' + get('link'), kind: 'news', title, url: get('link'), source, lang,
      time: isNaN(when) ? new Date().toISOString() : when.toISOString() };
  });
}
async function googleNews(place) {
  const local = place.local;
  const jobs = [googleSearch(orQuery(place.name, WORDS_EN), 'US:en', 'en').then((l) => ['en', l], (e) => ['en', e])];
  if (local && local.lang !== 'en' && local.gn) jobs.push(googleSearch(orQuery(local.name, local.words), local.gn, local.lang).then((l) => [local.lang, l], (e) => [local.lang, e]));
  const results = await Promise.all(jobs);
  const items = [], parts = [];
  for (const [lang, res] of results) {
    if (res instanceof Error) parts.push(`${lang} ${res.message}`); else { items.push(...res); parts.push(`${lang} ${res.length}`); }
  }
  // Only call it an error when every search failed.
  status.google = items.length || !parts.some((p) => p.includes('error')) ? parts.join(', ') : 'error: ' + parts.join(', ');
  return items;
}


// ---------- more news sources (any one working is enough) ----------

const WORDS_EN = ['accident', 'crash', 'fire', 'flood', 'storm', 'power outage', 'blackout', 'strike', 'protest', 'evacuation', 'explosion', 'earthquake', 'shooting', 'closed'];

const INCIDENT = /accident|crash|collision|derail|fire|blaze|explosion|blast|flood|storm|snow|hurricane|typhoon|tornado|heatwave|wildfire|earthquake|quake|tremor|tsunami|landslide|outage|blackout|power cut|without power|strike|walkout|protest|evacuat|shooting|stabbing|attack|police|closed|closure|cancel|delay|disrupt|emergency|warning|alert|wypadek|pożar|powódź|awaria|strajk|burza|ewakuac|acidente|incêndio|greve|inundação|tempestade|corte de energia|accidente|incendio|huelga|inundación|tormenta|apagón|unfall|brand|feuer|streik|hochwasser|sturm|stromausfall|accident|incendie|grève|inondation|tempête|panne|incidente|sciopero|alluvione|blackout|事故|火災|地震|停電|台風|大雨|運休|避難/i;

// RSS/Atom reader shared by the feeds below.
function parseFeed(xml, sourceName, idPrefix) {
  const blocks = [...xml.matchAll(/<(item|entry)[\s>]([\s\S]*?)<\/\1>/g)].map((m) => m[2]);
  return blocks.map((b) => {
    const get = (tag) => decode((b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1]);
    const link = get('link') || ((b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '');
    const when = new Date(get('pubDate') || get('updated') || get('published') || get('dc:date'));
    const desc = get('description') || get('summary') || '';
    return { id: idPrefix + link, kind: 'news', title: get('title'), url: link, source: get('source') || sourceName,
      detail: desc.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 280),
      time: isNaN(when) ? new Date().toISOString() : when.toISOString() };
  }).filter((it) => it.title);
}
async function fetchFeed(url, key, sourceName, idPrefix) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Nearu/0.1; +https://github.com)', accept: 'application/rss+xml, application/xml, text/xml, */*' } });
    if (!r.ok) { status[key] = `error ${r.status}`; return []; }
    const list = parseFeed(await r.text(), sourceName, idPrefix);
    status[key] = list.length;
    return list;
  } catch (e) { status[key] = 'error: ' + e.message; return []; }
}
const recent = (it) => Date.now() - new Date(it.time) < 2 * 864e5;

// Bing News search (free RSS, no key), a different provider from Google and GDELT.
// In the local language where there is one (Google already covers English), otherwise in English.
async function bingNews(place) {
  const local = place.local;
  const useLocal = local && local.lang !== 'en';
  const q = useLocal ? orQuery(local.name, local.words) : orQuery(place.name, WORDS_EN);
  const lang = useLocal ? local.lang : 'en-US';
  const list = await fetchFeed(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&setlang=${lang}&cc=${place.cc}&qft=interval%3d%227%22`, 'bing', 'Bing News', 'b:');
  return list.filter(recent).map((it) => ({ ...it, lang: useLocal ? local.lang : 'en' }));
}

// The main national news feed for the city's country, filtered to stories that mention the city and an incident.
const NATIONAL_FEEDS = {
  US: ['https://feeds.npr.org/1001/rss.xml', 'NPR'], GB: ['https://feeds.bbci.co.uk/news/uk/rss.xml', 'BBC News'],
  IE: ['https://www.rte.ie/feeds/rss/?index=/news/', 'RTÉ'], CA: ['https://www.cbc.ca/webfeed/rss/rss-topstories', 'CBC'],
  AU: ['https://www.abc.net.au/news/feed/51120/rss.xml', 'ABC News'], PL: ['https://tvn24.pl/najnowsze.xml', 'TVN24'],
  DE: ['https://www.tagesschau.de/xml/rss2', 'tagesschau'], FR: ['https://www.francetvinfo.fr/titres.rss', 'franceinfo'],
  NL: ['https://feeds.nos.nl/nosnieuwsalgemeen', 'NOS'], IT: ['https://www.ansa.it/sito/ansait_rss.xml', 'ANSA'],
  JP: ['https://www3.nhk.or.jp/rss/news/cat0.xml', 'NHK'], PT: ['https://www.rtp.pt/noticias/rss', 'RTP'],
  ES: ['https://www.rtve.es/api/noticias.rss', 'RTVE'],
};
async function nationalNews(place) {
  const f = NATIONAL_FEEDS[place.cc];
  if (!f) { status.national = 'no feed for ' + place.cc; return []; }
  const list = await fetchFeed(f[0], 'national', f[1], 'r:');
  const city = new RegExp(place.name.normalize('NFD').replace(/[̀-ͯ]/g, '').slice(0, Math.max(4, place.name.length - 2)), 'i');
  const plain = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const localName = place.local?.name && place.local.name !== place.name ? place.local.name.slice(0, Math.max(2, place.local.name.length - 1)) : null;
  const localWords = (place.local?.words || []).map((w) => w.toLowerCase());
  const mentionsCity = (s) => city.test(plain(s)) || (localName && s.includes(localName));
  const isIncident = (s) => INCIDENT.test(s) || localWords.some((w) => s.toLowerCase().includes(w));
  const kept = list.filter((it) => recent(it) && mentionsCity(it.title + ' ' + it.detail) && isIncident(it.title + ' ' + it.detail));
  status.national = `${kept.length} of ${list.length}`;
  return kept;
}

let gdacsCache = null;
// Official alerts: US National Weather Service for US cities, GDACS (UN/EU disaster alerts) everywhere.
async function officialAlerts(place) {
  const out = [];
  if (place.cc === 'US') {
    try {
      const r = await fetch(`https://api.weather.gov/alerts/active?point=${place.lat.toFixed(3)},${place.lon.toFixed(3)}`,
        { headers: { 'user-agent': 'Nearu/0.1 (loved-one area check)', accept: 'application/geo+json' } });
      const d = r.ok ? await r.json() : null;
      const feats = d?.features || [];
      status.nws = r.ok ? feats.length : `error ${r.status}`;
      for (const f of feats.slice(0, 5)) {
        const p = f.properties;
        out.push({ id: 'w:' + f.id, kind: 'official', title: p.headline || p.event, url: 'https://alerts.weather.gov',
          source: 'US National Weather Service', time: p.sent || p.effective, detail: (p.description || '').slice(0, 280),
          severity: p.severity });
      }
    } catch (e) { status.nws = 'error: ' + e.message; }
  }
  if (!gdacsCache || Date.now() - gdacsCache.at > 10 * 6e4) gdacsCache = { at: Date.now(), list: await fetchFeed('https://www.gdacs.org/xml/rss.xml', 'gdacs', 'GDACS', 'd:') };
  const gd = gdacsCache.list;
  const near = gd.filter((it) => recent(it) && new RegExp(place.country, 'i').test(it.title + ' ' + it.detail));
  status.gdacs = `${near.length} of ${gd.length}`;
  return [...out, ...near.map((it) => ({ ...it, kind: 'official' }))];
}

// Earthquakes near the city in the last day (USGS, free, no key)
async function quakes(place) {
  const since = new Date(Date.now() - 864e5).toISOString();
  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${place.lat}`
    + `&longitude=${place.lon}&maxradiuskm=${QUAKE_RADIUS_KM}&starttime=${since}&minmagnitude=3.5`;
  try {
    const d = await fetchJSON(url);
    status.quakes = (d?.features || []).length;
    return (d?.features || []).map((f) => ({
      id: 'q:' + f.id, kind: 'official', title: f.properties.title, url: f.properties.url,
      source: 'USGS', time: new Date(f.properties.time).toISOString(),
      detail: `Magnitude ${f.properties.mag}, ${f.properties.place}. Tsunami flag: ${f.properties.tsunami ? 'yes' : 'no'}.`,
      mag: f.properties.mag, km: f.geometry?.coordinates ? distanceKm(place, f.geometry.coordinates[1], f.geometry.coordinates[0]) : null,
    }));
  } catch (e) { status.quakes = 'error: ' + e.message; return []; }
}

function distanceKm(place, lat, lon) {
  const R = 6371, toR = (x) => x * Math.PI / 180;
  const a = Math.sin(toR(lat - place.lat) / 2) ** 2 + Math.cos(toR(place.lat)) * Math.cos(toR(lat)) * Math.sin(toR(lon - place.lon) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// ---------- dedupe ----------

// Several outlets often cover the same story. Keep one per similar headline.
function dedupe(items) {
  const seen = [];
  const words = (t) => new Set(String(t).toLowerCase().split(/\W+/).filter((w) => w.length > 3));
  return items.filter((it) => {
    const w = words(it.title);
    const dup = seen.some((s) => {
      let n = 0; w.forEach((x) => s.has(x) && n++);
      return n / Math.max(1, Math.min(w.size, s.size)) > 0.6;
    });
    if (!dup) seen.push(w);
    return !dup;
  });
}

// ---------- AI: translate, summarise, score ----------

const SYSTEM = `You help people check whether something has happened near a loved one who is travelling or living abroad.
For each item, decide if it describes a real, current incident in or near the given city that could matter to a visitor or resident:
accidents, fires, explosions, outages, severe weather, earthquakes, floods, transport disruption, strikes, protests, evacuations, violence.
Drop items that are not about that city, are opinion, sport, politics without disruption, celebrity news, or older than two days.
Keep every distinct incident as its own event. Only merge items that describe the very same incident.

Reply with JSON only, no prose: {"titles": {id: short English translation, for every item whose title is NOT in English}, "events":[{
 "ids": [item ids used],
 "type": one of "Transport","Power","Weather","Earthquake","Fire","Accident","Safety","Health","Other",
 "level": "low" | "medium" | "high"   (how likely it is to affect an ordinary visitor in the city right now),
 "title": short English headline, max 9 words,
 "summary": 1-2 calm, factual English sentences, no speculation,
 "why": short reason for the level, e.g. "One district · confirmed by operator",
 "impact": one calm, practical English sentence on how this could affect a person who is there, e.g. "If they rely on the metro, getting around may take longer, so a late reply could just mean they're in transit." Mention if it could stop them replying (no power, no signal, travelling),
 "keys": 1-3 search phrases in the LOCAL language (and one in English if useful),
 "where": the town or area where it actually happened, as precisely as the items say, e.g. "Przewodów" or "Setagaya". Use "" if the items don't say,
 "severity": "minor" | "moderate" | "serious" | "severe"   (how bad it is where it happens),
 "reach": "single place" | "one neighbourhood" | "several districts" | "whole city" | "whole region" | "whole country"   (how big an area is affected),
 "affectedCount": number of people, homes or passengers affected if the items give one (e.g. 3000), otherwise null. Never guess a number,
 "affectedUnit": "people" | "homes" | "passengers" | "",
 "scope": "city" (in the city or right next to it) | "region" (elsewhere in the surrounding region) | "country" (somewhere else in the country) | "nationwide" (changes daily life across the whole country, e.g. national strike, airspace closed) | "unknown"
}]}
Scoring: high = city-wide or close and serious (major quake, large blackout, attack, big transport shutdown);
medium = one district or one service affected, or planned disruption; low = minor or far away.
Where it happened matters most. An incident somewhere else in the country is "low", even if it is serious there, unless it changes daily life in the city itself (then say how).
The "impact" sentence must say where it happened compared with the city, and whether that changes anything for someone in the city. Example: "This happened near the border, far from Warsaw. It doesn't change daily life in the city, though it may be in the news for a while."
If unsure, choose the lower level. Never invent details that are not in the items.`;

// Without the AI (it failed, or the free allowance ran out), still show what we found, sorted by simple rules.
const TYPE_WORDS = [
  ['Power', /outage|blackout|power|electricity/i], ['Weather', /storm|flood|snow|wind|rain|heat|hurricane|typhoon|tornado/i],
  ['Transport', /train|subway|metro|flight|airport|road|traffic|bus|rail|strike|closed|cancel/i], ['Fire', /fire|blaze|smoke/i],
  ['Earthquake', /earthquake|quake|tremor/i], ['Accident', /crash|collision|accident|derail/i], ['Safety', /shoot|explosion|attack|protest|evacuat|police/i],
];
// A plain, practical line for each kind of event, used when the AI didn't write one.
const IMPACT = {
  Power: 'If they’re in the affected area, their phone may be running low or offline, so replies could be slow.',
  Weather: 'Plans and travel could be slower than usual, and they may be staying indoors until it passes.',
  Transport: 'Getting around may take longer. A late reply could just mean they’re delayed or in transit.',
  Fire: 'Streets nearby may be closed. Most people elsewhere in the city aren’t directly affected.',
  Accident: 'Roads or lines nearby may be closed for a while. Most people elsewhere in the city aren’t affected.',
  Earthquake: 'Phone networks are often busy after a quake, so messages may take a while to get through.',
  Safety: 'Police may close nearby streets. People usually avoid the area until it’s cleared.',
  Health: 'They may see extra health advice or restrictions where they are.',
};
function ruleEvents(items) {
  return items.slice(0, 8).map((it) => {
    let level = 'low', why = 'Headline only · not yet summarised';
    if (it.severity) { level = /extreme|severe/i.test(it.severity) ? 'high' : /moderate/i.test(it.severity) ? 'medium' : 'low'; why = `${it.severity} · official alert`; }
    if (it.mag != null) {
      level = it.mag >= 5.5 && it.km < 150 ? 'high' : it.mag >= 4.5 && it.km < 100 ? 'medium' : 'low';
      why = `Magnitude ${it.mag}, about ${it.km} km away · USGS`;
    }
    const type = it.mag != null ? 'Earthquake' : (TYPE_WORDS.find(([, re]) => re.test(it.title)) || ['Other'])[0];
    return { type, level, title: it.title, summary: it.detail || '', why, impact: IMPACT[type] || '', keys: [], src: it.source, url: it.url, time: it.time, sources: 1, from: [it.id] };
  });
}

async function analyse(env, place, items) {
  if (!items.length) return { events: [], ai: 'nothing to sort' };
  // Short ids are easier for a small model to copy back than long links.
  const list = items.map((it, i) => ({ id: 'n' + (i + 1), title: it.title, source: it.source, lang: it.lang, time: it.time, detail: it.detail }));
  const user = `City: ${place.name}, ${place.country}. Local language code: ${place.cc}.\nItems:\n${JSON.stringify(list)}`;
  let out;
  try {
    out = await env.AI.run(AI_MODEL, {
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
      max_tokens: 2000, temperature: 0.2,
    });
  } catch (e) { return { events: ruleEvents(items), ai: 'error: ' + e.message }; }
  const text = typeof out?.response === 'string' ? out.response : JSON.stringify(out?.response ?? '');
  const match = text.match(/\{[\s\S]*\}/);
  let parsed = null; if (match) { try { parsed = JSON.parse(match[0]); } catch {} }
  if (!parsed || !Array.isArray(parsed.events)) return { events: ruleEvents(items), ai: 'unreadable reply: ' + text.slice(0, 120) };
  const byId = Object.fromEntries(items.map((it, i) => ['n' + (i + 1), it]));
  const levels = ['low', 'medium', 'high'];
  const events = parsed.events.filter((e) => e.title && levels.includes(e.level)).map((e) => {
    const src = (e.ids || []).map((id) => byId[id]).filter(Boolean);
    const first = src[0] || {};
    return {
      type: e.type || 'Other', level: e.level, title: e.title, summary: e.summary || '', why: e.why || '', impact: e.impact || IMPACT[e.type] || '',
      keys: (e.keys || []).slice(0, 3), src: first.source || '', url: first.url || '',
      severity: ['minor', 'moderate', 'serious', 'severe'].includes(e.severity) ? e.severity : null,
      reach: String(e.reach || '').toLowerCase() || null,
      affectedCount: Number.isFinite(+e.affectedCount) && +e.affectedCount > 0 ? Math.round(+e.affectedCount) : null,
      affectedUnit: ['people', 'homes', 'passengers'].includes(e.affectedUnit) ? e.affectedUnit : '',
      where: String(e.where || '').slice(0, 60), scope: ['city', 'region', 'country', 'nationwide'].includes(e.scope) ? e.scope : 'unknown',
      time: first.time || new Date().toISOString(), sources: src.length, from: src.map((x) => x.id),
    };
  });
  const titles = {};
  for (const [id, en] of Object.entries(parsed.titles || {})) if (byId[id] && typeof en === 'string' && en.trim()) titles[byId[id].id] = en.trim().slice(0, 160);
  return { events, titles, ai: `ok: kept ${events.length} of ${items.length}` };
}

// ---------- where did it happen? ----------

// Look up where each serious event happened, measure the distance from the person's city, and
// lower the rating of anything far away. Only the top few are looked up, to stay inside free limits.
const MAX_PLACE_LOOKUPS = 2;
async function placeEvents(place, events) {
  let lookups = 0;
  const order = { high: 0, medium: 1, low: 2 };
  const ranked = [...events].sort((a, b) => order[a.level] - order[b.level]);
  for (const e of ranked) {
    const sameCity = !e.where || new RegExp(place.name.slice(0, 5), 'i').test(e.where);
    if (sameCity) { if (e.scope === 'unknown' && e.where) e.scope = 'city'; continue; }
    if (e.scope === 'nationwide') continue;
    if (lookups < MAX_PLACE_LOOKUPS && e.level !== 'low') {
      lookups++;
      try {
        const g = await geocode(e.where.split(',')[0].trim(), place.cc);
        if (g) e.km = distanceKm(place, g.lat, g.lon);
      } catch {}
    }
    const far = e.km != null ? e.km > 150 : e.scope === 'country';
    const near = e.km != null && e.km > 40 && e.km <= 150;
    if (far) { e.level = 'low'; e.distanceNote = `Far from ${place.name}`; }
    else if (near && e.level === 'high') e.level = 'medium';
  }
  for (const e of events) estimate(place, e);
  return events;
}

// A rough, explainable estimate of how likely the event is to touch an ordinary person in the city:
// the share of the city affected (from the number affected and the city's population, or from the area),
// reduced by distance. The rating then follows from that chance and how serious the event is.
const REACH_SHARE = { 'single place': 0.002, 'one neighbourhood': 0.04, 'several districts': 0.2, 'whole city': 0.85, 'whole region': 0.7, 'whole country': 0.6 };
const SEVERITY_RANK = { minor: 0, moderate: 1, serious: 2, severe: 3 };
function estimate(place, e) {
  if (!e.severity && !e.reach && !e.affectedCount) return;
  let share = REACH_SHARE[e.reach] ?? 0.04;
  if (e.affectedCount && place.pop) {
    const people = e.affectedCount * (e.affectedUnit === 'homes' ? 2.3 : 1);
    share = Math.min(share * 2, people / place.pop) || share;
  }
  if (e.scope !== 'nationwide') {
    if (e.km != null && e.km > 150) share *= 0.01;
    else if (e.km != null && e.km > 40) share *= 0.15;
    else if (e.km == null && e.scope === 'country') share *= 0.01;
    else if (e.km == null && e.scope === 'region') share *= 0.2;
  }
  share = Math.max(0, Math.min(0.95, share));
  e.chance = share < 0.01 ? 'very-unlikely' : share < 0.1 ? 'unlikely' : share < 0.4 ? 'possible' : 'likely';
  e.chancePct = Math.round(share * 1000) / 10;
  const sev = SEVERITY_RANK[e.severity] ?? 1;
  e.level = (share >= 0.4 && sev >= 2) || (share >= 0.1 && sev >= 3) ? 'high'
    : share >= 0.1 || (share >= 0.01 && sev >= 2) ? 'medium' : 'low';
}

// ---------- build one city ----------

async function buildCity(env, name) {
  const key = slug(name);
  const previous = await getJSON(env, `cities/${key}.json`, null);

  // Reuse the saved coordinates so we only look a city up on the map once.
  const place = previous?.lat != null
    ? { name: previous.city, lat: previous.lat, lon: previous.lon, country: previous.country, cc: previous.cc, tz: previous.tz, pop: previous.pop ?? null }
    : await geocode(name);
  if (!place) return null;
  // How the city is written locally, and which language its news is in. Looked up once, then saved.
  place.local = previous?.local || await localInfo(place, geocodeLocal);

  for (const k of Object.keys(status)) delete status[k];
  let [official, eq, nat, bing, more, wx, news] = await Promise.all([
    officialAlerts(place), quakes(place), nationalNews(place), bingNews(place), googleNews(place), weather(place), gdelt(place)]);

  // When a news source is busy this time, reuse what it gave last time (up to 6 hours old),
  // so one busy source never empties a city. Each source's last good list is saved with the city.
  const raw = { ...(previous?.raw || {}) };
  const keep = (key, list) => {
    const failed = typeof status[key] === 'string' && status[key].startsWith('error');
    if (!failed && list.length) { raw[key] = { at: Date.now(), items: list.slice(0, 25) }; return list; }
    if (failed && raw[key] && Date.now() - raw[key].at < 6 * 36e5) {
      status[key] += ` (showing results from ${Math.round((Date.now() - raw[key].at) / 6e4)} min ago)`;
      return raw[key].items;
    }
    return list;
  };
  news = keep('gdelt', news); more = keep('google', more); bing = keep('bing', bing);
  // Official sources first, so they survive the trim.
  const all = dedupe([...official, ...eq, ...nat, ...bing, ...more, ...news].map((it) => ({ ...it, title: fixText(decode(it.title)), detail: fixText(it.detail) })))
    .filter((it) => !it.time || Date.now() - new Date(it.time) < 2 * 864e5)
    .slice(0, MAX_HEADLINES);
  const items = all.slice(0, MAX_STORIES_PER_CITY);

  // Only ask the AI when stories appear that it hasn't seen yet.
  const seen = new Set(previous?.seen || []);
  const fresh = items.some((it) => !seen.has(it.id));
  let events = previous?.events || [];
  let seenNow = previous?.seen || [];
  let ai = previous?.diag?.ai || 'skipped: nothing new';
  let titlesEn = previous?.titlesEn || {};
  if (fresh || !previous) {
    const r = await analyse(env, place, items);
    events = await placeEvents(place, r.events); ai = r.ai; titlesEn = r.titles || {};
    // Only remember these stories as handled when the AI actually sorted them, so a failed run is retried.
    if (r.ai.startsWith('ok') || r.ai === 'nothing to sort') seenNow = items.map((it) => it.id);
    if (!r.ai.startsWith('ok')) console.log('AI', name, r.ai);
  }
  // Drop events older than two days.
  events = events.filter((e) => !e.time || Date.now() - new Date(e.time) < 2 * 864e5);

  const order = { high: 0, medium: 1, low: 2 };
  events.sort((a, b) => order[a.level] - order[b.level]);

  // Everything else that was found, so nothing pulled in is hidden. Newest first.
  const used = new Set(events.flatMap((e) => e.from || []));
  const others = all.filter((it) => !used.has(it.id)).map((it) => ({
    title: titlesEn[it.id] || it.title, original: titlesEn[it.id] ? it.title : undefined, src: it.source, url: it.url, time: it.time,
    type: it.mag != null ? 'Earthquake' : (TYPE_WORDS.find(([, re]) => re.test(it.title)) || ['Other'])[0],
  })).sort((a, b) => new Date(b.time) - new Date(a.time));

  const snapshot = {
    city: place.name, country: place.country, cc: place.cc, tz: place.tz, lat: place.lat, lon: place.lon, pop: place.pop ?? null, local: place.local,
    temp: wx.temp, sky: wx.sky, emergency: EMERGENCY[place.cc] || '112',
    events, others, raw, titlesEn, seen: seenNow, checkedAt: new Date().toISOString(),
    diag: { ...status, found: all.length, sorted: items.length, ai },
  };
  await putJSON(env, `cities/${key}.json`, snapshot); // one save per city per update
  return snapshot;
}

const publicView = ({ seen, lat, lon, raw, titlesEn, ...rest }) => ({ ...rest, events: (rest.events || []).map(({ from, ...e }) => e) });

// ---------- watch list ----------

const getWatch = (env) => getJSON(env, 'watchlist', {});

// ---------- entry points ----------

export default {
  // Any error still answers with CORS headers, so the app can show a clear message instead of failing silently.
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch (e) { console.log('Error', e.message); return json({ error: 'Server error', detail: e.message }, 500); }
  },
  scheduled,
};

async function handle(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (url.pathname === '/cities') {
      const w = await getWatch(env);
      return json(Object.values(w).map((c) => c.name));
    }

    if (url.pathname === '/city') {
      const name = (url.searchParams.get('name') || '').trim().slice(0, 80);
      const key = slug(name);
      if (!key) return json({ error: 'Add a city name' }, 400);

      const watch = await getWatch(env);
      const now = Date.now();
      let entry = watch[key];

      if (!entry) {
        if (Object.keys(watch).length >= MAX_CITIES) return json({ full: true }, 429);
        const place = await geocode(name);
        if (!place) return json({ notFound: true }, 404);
        entry = watch[key] = { name: place.name, lastSeen: now, checkedAt: 0 };
        await putJSON(env, 'watchlist', watch);
        // Build the first update in the background; the app shows "checking" until it lands.
        ctx.waitUntil(buildCity(env, name).then(async (s) => {
          if (!s) return;
          const w = await getWatch(env);
          if (w[key]) { w[key].checkedAt = Date.now(); await putJSON(env, 'watchlist', w); }
        }).catch((e) => console.log('First build failed', name, e.message)));
        return json({ tracked: true, pending: true, city: place.name });
      }

      // Note that someone is still looking, at most twice a day (saves are limited on the free plan).
      if (now - entry.lastSeen > 12 * 36e5) { entry.lastSeen = now; await putJSON(env, 'watchlist', watch); }

      const snap = await getJSON(env, `cities/${key}.json`, null);
      return snap ? json({ tracked: true, ...publicView(snap) }) : json({ tracked: true, pending: true, city: entry.name });
    }

    if (url.pathname === '/check' && req.method === 'POST') {
      const name = (url.searchParams.get('name') || '').trim().slice(0, 80);
      const key = slug(name);
      if (!key) return json({ error: 'Add a city name' }, 400);
      const watch = await getWatch(env);
      const now = Date.now();
      const entry = watch[key];
      const latest = async () => publicView(await getJSON(env, `cities/${key}.json`, {}) || {});

      // Checked moments ago: hand back what we have.
      if (entry && now - (entry.checkedAt || 0) < CHECK_NOW_GAP_MINUTES * 6e4) {
        return json({ tracked: true, wait: Math.floor((now - entry.checkedAt) / 6e4), ...(await latest()) }, 429);
      }
      // Daily cap so a busy day can't use up the free allowance.
      const today = new Date().toISOString().slice(0, 10);
      const count = await getJSON(env, 'check-count', { day: today, n: 0 });
      if (count.day !== today) { count.day = today; count.n = 0; }
      if (count.n >= CHECK_NOW_PER_DAY) return json({ tracked: true, limit: true, ...(await latest()) }, 429);
      if (!entry && Object.keys(watch).length >= MAX_CITIES) return json({ full: true }, 429);

      const snap = await buildCity(env, name);
      if (!snap) return json({ notFound: true }, 404);
      count.n++; await putJSON(env, 'check-count', count);
      watch[key] = { name: snap.city, lastSeen: now, checkedAt: Date.now() };
      await putJSON(env, 'watchlist', watch);
      return json({ tracked: true, ...publicView(snap) });
    }

    // What each source returns right now for a city, without using the AI. Open it in a browser to see what's failing.
    if (url.pathname === '/debug') {
      const name = (url.searchParams.get('name') || 'London').trim().slice(0, 80);
      const place = await geocode(name);
      if (!place) return json({ city: name, geocode: 'not found' });
      place.local = await localInfo(place, geocodeLocal);
      for (const k of Object.keys(status)) delete status[k];
      const [official, eq, nat, bing, more, news] = await Promise.all([
        officialAlerts(place), quakes(place), nationalNews(place), bingNews(place), googleNews(place), gdelt(place)]);
      const saved = await getJSON(env, `cities/${slug(name)}.json`, null);
      return json({ city: place.name, country: place.country, localName: place.local.name, newsLanguage: place.local.lang, sources: { ...status },
        headlines: [...official, ...nat, ...bing, ...more, ...news].slice(0, 10).map((i) => `${fixText(decode(i.title))} (${i.source})`), quakes: eq.map((q) => q.title),
        lastUpdate: saved ? { checkedAt: saved.checkedAt, events: saved.events.length, diag: saved.diag } : 'none yet',
        hasAI: !!env.AI, hasStorage: !!env.KV });
    }

    if (url.pathname === '/refresh' && req.method === 'POST') {
      if (!env.ADMIN_KEY || req.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ error: 'Not allowed' }, 403);
      const snap = await buildCity(env, url.searchParams.get('name') || '');
      return snap ? json(publicView(snap)) : json({ error: 'City not found' }, 404);
    }

    return json({ app: 'Nearu', version: 8, localLanguageCountries: localLanguageCountries(), countriesCovered: coveredCountries(), routes: ['/city?name=Lisbon', '/cities', '/check?name=Lisbon', '/debug?name=Lisbon'] });
}

async function scheduled(_event, env) {
    const watch = await getWatch(env);
    const now = Date.now();

    // Forget cities nobody has opened in a while.
    for (const [k, c] of Object.entries(watch)) {
      if (now - c.lastSeen > FORGET_AFTER_DAYS * 864e5) { delete watch[k]; await env.KV.delete(`cities/${k}.json`); }
    }

    // Update the cities that have waited longest, a few per run.
    const due = Object.entries(watch)
      .filter(([, c]) => now - (c.checkedAt || 0) > MIN_GAP_MINUTES * 6e4)
      .sort(([, a], [, b]) => (a.checkedAt || 0) - (b.checkedAt || 0))
      .slice(0, CITIES_PER_RUN);

    for (const [k, c] of due) {
      try { if (await buildCity(env, c.name)) c.checkedAt = Date.now(); }
      catch (e) { console.log('Failed', c.name, e.message); }
    }
    await putJSON(env, 'watchlist', watch);
}
