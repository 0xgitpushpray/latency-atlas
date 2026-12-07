// Fetches the latest Kraków mesh pings, IPv4 and IPv6, from RIPE Atlas and writes the site's data files.
//   node scripts/collect.mjs
// Env:
//   PAGES_URL  where the live site is served; its data/history.json is extended each run.
//              Defaults to https://<owner>.github.io/<repo>/ from GITHUB_REPOSITORY.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import {
  API,
  HISTORY_S,
  MEASUREMENTS,
  ORIGIN_ANCHOR_ID,
  compactAnchors,
  fetchLatest,
  summarise,
} from '../lib/atlas.js';

const OUT = new URL('../data/', import.meta.url);

const RETRY_DELAYS_MS = [5_000, 20_000, 60_000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// RIPE Atlas occasionally answers 502/504 under load; retry those and network errors.
async function fetchWithRetry(url, options = {}) {
  const headers = { 'User-Agent': 'latency-atlas collector', ...options.headers };
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...options, headers });
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) throw err;
    }
    if (res && res.status < 500 && res.status !== 429) return res;
    if (attempt >= RETRY_DELAYS_MS.length) return res;
    console.warn(`${url} answered ${res ? res.status : 'a network error'}; retrying in ${RETRY_DELAYS_MS[attempt] / 1000}s`);
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}

async function getJson(url) {
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

async function allAnchors() {
  const rows = [];
  let next = `${API}/anchors/?page_size=500`;
  while (next) {
    const page = await getJson(next);
    rows.push(...page.results);
    next = page.next;
  }
  return rows;
}

function pagesUrl() {
  if (process.env.PAGES_URL) return process.env.PAGES_URL.replace(/\/?$/, '/');
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return null;
  const [owner, name] = repo.split('/');
  return name.toLowerCase() === `${owner.toLowerCase()}.github.io`
    ? `https://${name}/`
    : `https://${owner}.github.io/${name}/`;
}

async function previousHistory() {
  const base = pagesUrl();
  const sources = [
    base && (() => getJson(`${base}data/history.json`)),
    async () => JSON.parse(await readFile(new URL('history.json', OUT), 'utf8')),
  ].filter(Boolean);
  for (const load of sources) {
    try {
      const h = await load();
      if (Array.isArray(h.hours) && h.series) return h;
    } catch {
      // Not deployed yet, or no local copy: try the next source.
    }
  }
  return { hours: [], series: {} };
}

// Each family keeps its own series over the shared hours: `series` for IPv4 (the
// original field, so older pages still read it) and `series6` for IPv6.
const SERIES_KEY = { 4: 'series', 6: 'series6' };

function extendHistory(history, summaries) {
  const hour = Math.floor(summaries[4].collectedAt / 3600) * 3600;
  let { hours } = history;
  let at = hours.indexOf(hour);
  if (at === -1) {
    hours = [...hours, hour];
    at = hours.length - 1;
  }
  // Trim by time, not by count: scheduled runs often come hours apart, so 168 entries
  // can reach back weeks. Hours are appended in order, so everything kept is at the end.
  const cutoff = hour - HISTORY_S;
  const first = hours.findIndex((t) => t > cutoff);
  const drop = first === -1 ? hours.length : first;
  const next = { hours: hours.slice(drop) };
  for (const [af, key] of Object.entries(SERIES_KEY)) {
    next[key] = extendSeries(history[key] || {}, summaries[af], hours.length, at, drop);
  }
  return next;
}

function extendSeries(series, summary, length, at, drop) {
  const rtt = new Map((summary?.cities ?? []).map((c) => [c.id, c.rtt]));
  const trimmed = {};
  for (const id of new Set([...Object.keys(series), ...rtt.keys()])) {
    const row = (series[id] || []).slice(0, length);
    while (row.length < length) row.push(null);
    if (rtt.has(id)) row[at] = rtt.get(id);
    const kept = row.slice(drop);
    if (kept.some((v) => v != null)) trimmed[id] = kept;
  }
  return trimmed;
}

const trim = (results) =>
  results.map((r) => ({
    prb_id: r.prb_id,
    min: r.min,
    avg: r.avg,
    max: r.max,
    sent: r.sent,
    rcvd: r.rcvd,
    timestamp: r.timestamp,
  }));

const [anchorRows, results, results6] = await Promise.all([
  allAnchors(),
  fetchLatest(fetchWithRetry, 4),
  // IPv6 is the second view: if it fails, still publish IPv4 and let the page poll IPv6 live.
  fetchLatest(fetchWithRetry, 6).catch((err) => {
    console.warn(`IPv6 results unavailable: ${err.message}`);
    return null;
  }),
]);

const originRow = anchorRows.find((a) => a.id === ORIGIN_ANCHOR_ID);
if (!originRow) throw new Error(`Origin anchor ${ORIGIN_ANCHOR_ID} not found`);
const origin = {
  name: 'Kraków',
  cc: originRow.country,
  host: originRow.fqdn.replace('.anchors.atlas.ripe.net', ''),
  asn: originRow.as_v4,
  lon: originRow.geometry.coordinates[0],
  lat: originRow.geometry.coordinates[1],
};

const anchors = compactAnchors(anchorRows);
const trimmed = trim(results);
const summary = summarise(trimmed, anchors, origin, 4);
if (!summary.collectedAt) throw new Error('No results in the latest collection');

let trimmed6 = results6 && trim(results6);
let summary6 = trimmed6 && summarise(trimmed6, anchors, origin, 6);
if (summary6 && !summary6.collectedAt) {
  console.warn('IPv6 collection came back empty; publishing IPv4 only.');
  trimmed6 = summary6 = null;
}

const history = extendHistory(await previousHistory(), { 4: summary, 6: summary6 });

// v2 adds results6 and measurement6 beside the IPv4 fields, which keep their v1 names.
await mkdir(OUT, { recursive: true });
await writeFile(
  new URL('latest.json', OUT),
  JSON.stringify({
    v: 2,
    generatedAt: Math.floor(Date.now() / 1000),
    measurement: MEASUREMENTS[4],
    measurement6: MEASUREMENTS[6],
    origin,
    anchors,
    results: trimmed,
    results6: trimmed6,
  }),
);
await writeFile(new URL('history.json', OUT), JSON.stringify(history));

const line = (s, af) => `IPv${af}: ${s.answered}/${s.total} anchors in ${s.cities.length} cities at ${new Date(s.collectedAt * 1000).toISOString()}`;
console.log(
  [line(summary, 4), summary6 ? `${line(summary6, 6)}, ${summary6.ipv4Only} IPv4-only anchors left out` : 'IPv6: none']
    .concat(`history holds ${history.hours.length} hours`)
    .join('; '),
);
