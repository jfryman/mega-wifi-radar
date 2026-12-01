// Settings: the cart's setup screen, kept in the browser (localStorage), with URL parameters on top so a kiosk
// playlist entry can configure the page without touching storage. Pure but for load/save.
// Lode: lode/web/web-client.md "Settings and URL parameters".
import { RAW as THEMES } from './themes.js';
import { RANGES, ORDERS } from './traffic.js';
import { KIOSK_IDLE_SECS } from './ambient.js';

export const TAGS = ['ALL', 'SEL', 'OFF'];
export const AMBIENT = ['OFF', 'AFTER 1 MIN', 'AFTER 5 MIN', 'AFTER 15 MIN', 'ALWAYS'];
export const QUALITY = ['AUTO', 'HIGH', 'MEDIUM', 'LOW'];
export const ambientSecs = (i) => [null, 60, 300, 900, KIOSK_IDLE_SECS][i] ?? null;

export const DEFAULTS = { icao: '', lat: null, lon: null, theme: 0, range: 25, tags: 0, wx: true, map: true,
  sound: true, ambient: 0, quality: 0, sort: 0 };
const KEY = 'mwradar.settings.v1';

const bool = (v) => !/^(0|off|false|no)$/i.test(v);
const pick = (list, v) => {
  const i = /^\d+$/.test(v) ? Number(v) : list.findIndex((n) => n.toLowerCase().replace(/\s/g, '') === v.toLowerCase().replace(/[\s+_]/g, ''));
  return i >= 0 && i < list.length ? i : null;
};

// Merge stored settings and URL parameters over the defaults. Returns { s, kiosk, locked } where locked names
// the keys the URL fixed (they aren't saved).
export function resolve(stored, params) {
  const s = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (stored && typeof stored[k] === typeof DEFAULTS[k]) s[k] = stored[k];
  if (stored && typeof stored.lat === 'number' && typeof stored.lon === 'number') { s.lat = stored.lat; s.lon = stored.lon; }
  const locked = new Set(), set = (k, v) => { if (v !== null && v !== undefined && !Number.isNaN(v)) { s[k] = v; locked.add(k); } };
  const g = (k) => params.get(k);
  const kiosk = params.has('kiosk') && bool(g('kiosk') || '1');
  if (g('icao')) set('icao', g('icao').toUpperCase().slice(0, 4));
  if (g('lat') && g('lon')) { set('lat', Number(g('lat'))); set('lon', Number(g('lon'))); }
  if (g('theme')) set('theme', pick(THEMES.map((t) => t.name), g('theme')));
  if (g('range') && RANGES.includes(Number(g('range')))) set('range', Number(g('range')));
  if (g('tags')) set('tags', pick(TAGS, g('tags')));
  if (g('tab')) set('sort', pick(ORDERS, g('tab')));
  for (const k of ['wx', 'map', 'sound']) if (g(k)) set(k, bool(g(k)));
  if (g('ambient')) set('ambient', pick(['off', '1', '5', '15', 'always'], g('ambient')));
  if (g('quality')) set('quality', pick(QUALITY, g('quality')));
  if (kiosk && !locked.has('ambient')) set('ambient', AMBIENT.indexOf('ALWAYS'));
  if (!RANGES.includes(s.range)) s.range = 25;
  s.theme = ((s.theme % THEMES.length) + THEMES.length) % THEMES.length;
  return { s, kiosk, locked };
}

export function load(search = location.search) {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(KEY)); } catch (e) { /* private mode, bad JSON: defaults */ }
  return resolve(stored, new URLSearchParams(search));
}

// Save what the user chose; never what a URL parameter fixed, and nothing at all in kiosk mode.
export function save(s, { kiosk, locked }, fixedHome = false) {
  if (kiosk) return;
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { /* as above */ }
  for (const k of Object.keys(DEFAULTS)) if (!locked.has(k) && !(fixedHome && ['icao', 'lat', 'lon'].includes(k))) stored[k] = s[k];
  try { localStorage.setItem(KEY, JSON.stringify(stored)); } catch (e) { /* storage full or off: fine */ }
}
