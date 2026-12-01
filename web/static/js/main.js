// MegaWiFi Radar in a browser: the cartridge's radar, re-drawn. This file is the cart's main loop
// (src/main.c): one poll of the relay per sweep rotation, input, the panel, pop-ups, notices, ambient (kiosk)
// mode and the hand-over to cockpit mode. Lode: lode/web/web-client.md.
import { AR, url, ContractError, decodeFrame, decodeDetail, decodeNotice, decodeWx, decodeMap, decodeLog } from './proto.js';
import { Post } from './gl.js';
import { theme, THEME_COUNT } from './themes.js';
import { Traffic, EmergencyWatch, emergencyNotice, SWEEP_SECS, RANGES, ORDERS } from './traffic.js';
import { Ambient } from './ambient.js';
import { Governor, initialLevel } from './quality.js';
import { RadarView } from './radar.js';
import { Cockpit } from './cockpit.js';
import { Chime } from './chime.js';
import * as settings from './settings.js';
import * as ui from './ui.js';

const now = () => performance.now() / 1000;
const LOGBOOK = ORDERS.indexOf('LOGBOOK');
const NOTICE_WAIT_SECS = 30;        // a notice waits this long for the pop-up to close
const STALE_SECS = 15;
const CREDIT = 'ELEVATION DATA: AWS TERRAIN TILES';
const HINT = '←→ ZOOM   ↑↓ SELECT   ENTER DETAILS   Y COCKPIT   A/B TABS   X THEME   Z WEATHER   S SETUP   F FULL SCREEN';
const KEYS = [['← →', 'zoom out / in'], ['↑ ↓', 'previous / next aircraft'], ['A  B', 'next / previous tab'],
  ['ENTER or C', 'details (logbook tab: the full log)'], ['Y', 'cockpit view of the selected aircraft'],
  ['ESC or B', 'close, back to the radar'], ['X  Z', 'next theme, weather on / off'], ['F', 'full screen'],
  ['mouse', 'click an aircraft, double-click for details, wheel zooms']];

async function fetchBin(u, ms = 9000) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(u, { signal: ac.signal, cache: 'no-store' });
    if (!res.ok) throw Object.assign(new Error(`${u}: HTTP ${res.status}`), { status: res.status });
    return await res.arrayBuffer();
  } finally { clearTimeout(timer); }
}

async function main() {
  const cfg = await fetch('config.json', { cache: 'no-store' }).then((r) => r.json())
    .catch(() => ({ version: 'dev', icao: 'KBNA', lat: 36.1245, lon: -86.6782, fixedHome: true }));
  const st = settings.load(), s = st.s;
  let airports = null;
  const loadAirports = async () => (airports ??= await fetch('airports.json').then((r) => r.json()).catch(() => []));

  // home: the browser's own choice, else the server's default
  // (a server with a fixed home, the default, passes nothing else on to the relay: see web/main.go)
  const home = { icao: cfg.icao, lat: cfg.lat, lon: cfg.lon };
  if (cfg.fixedHome) Object.assign(s, { icao: cfg.icao, lat: cfg.lat, lon: cfg.lon });
  else if (s.icao && s.lat !== null && s.lon !== null) Object.assign(home, { icao: s.icao, lat: s.lat, lon: s.lon });
  else if (s.icao && s.icao !== cfg.icao) {
    const a = (await loadAirports()).find((x) => x[0] === s.icao);
    if (a) Object.assign(home, { icao: a[0], lat: a[1], lon: a[2] });
  } else if (s.lat !== null && s.lon !== null) Object.assign(home, { icao: s.icao || 'HOME', lat: s.lat, lon: s.lon });

  const canvas = ui.$('gl'), overlay = ui.$('overlay');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: true, powerPreference: 'high-performance' });
  if (!gl) { ui.fatal('MegaWiFi Radar needs WebGL 2, and this browser has none.\n\nOn a kiosk: start Chromium with --ignore-gpu-blocklist --enable-gpu-rasterization.'); return; }
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '';
  const startLevel = s.quality ? 3 - s.quality : initialLevel({ renderer, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory });
  const gov = new Governor(startLevel, s.quality === 0);

  const post = new Post(gl), view = new RadarView(gl, overlay), cockpit = new Cockpit(gl, fetchBin);
  const traffic = new Traffic(), watch = new EmergencyWatch(), chime = new Chime();
  const ambient = new Ambient(settings.ambientSecs(s.ambient), now());
  chime.on = s.sound;

  const S = {
    s, home, cfg, renderer, mode: 'radar', theme: theme(s.theme), selected: null, reselect: null,
    net: 'CONNECTING', netBad: false, freshAt: now(), polling: false, sweep: 0, sweepT0: now(), lastT: now(),
    popup: null, detail: 'loading', detailIcao: null, detailTimer: 0, tourPopup: false,
    log: null, logAt: -1e9,
    noticeSeen: 0, pending: null, notice: null, keepOut: null, ticker: null, fetchingNotice: false,
    wxId: 0, wxRange: 0, wxRetry: 0, wxShown: false, mapRange: 0, mapRetry: 0,
    setup: null, rideAuto: false, rideIcao: null, rideCs: '', hudAt: 0, clockAt: 0, zoomTimer: 0,
    w: 0, h: 0, rect: { cx: 0, cy: 0, r: 1 },
  };
  document.body.classList.toggle('kiosk', st.kiosk);
  const query = () => ({ lat: home.lat, lon: home.lon, range: s.range });
  const save = () => settings.save(s, st, cfg.fixedHome);

  // ------------------------------------------------------------ layout and quality

  function resize() {
    const q = gov.q, w = window.innerWidth, h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, q.dpr);
    // the quality's render scale is the canvas's own resolution: the browser stretches it, no full-size pass
    canvas.width = Math.max(2, Math.round(w * dpr * q.scale)); canvas.height = Math.max(2, Math.round(h * dpr * q.scale));
    const odpr = Math.min(window.devicePixelRatio || 1, q.level === 0 ? 1 : 2);
    overlay.width = Math.round(w * odpr); overlay.height = Math.round(h * odpr);
    const p = ui.$('panel').getBoundingClientRect();
    const side = p.top < 1 && p.left > 1;                         // the panel beside the scope, or under it
    const aw = side ? p.left : w, ah = side ? h : p.top;
    S.w = w; S.h = h;
    S.rect = { cx: aw / 2, cy: ah / 2, r: Math.max(40, Math.min(aw, ah) / 2 - Math.max(10, Math.min(aw, ah) * 0.022)) };
    view.layout(w, h, S.rect);
    for (const id of ['popup', 'notice']) { ui.$(id).style.left = `${S.rect.cx}px`; ui.$(id).style.top = `${S.rect.cy}px`; }
    if (S.mode === 'radar') panel();
  }
  function applyTheme() {
    S.theme = theme(s.theme);
    ui.applyTheme(S.theme, gov.level);
    ui.panelFoot(S.theme.name, settings.TAGS[s.tags], s.wx && S.wxShown);
    view.dirty = true;
  }

  // ------------------------------------------------------------ panel, selection, pop-ups

  function panel() {
    const age = Math.round(now() - S.freshAt);
    const net = !S.netBad && age > STALE_SECS ? `STALE ${age}s` : S.net;
    ui.panelHead({ icao: home.icao, range: s.range, count: traffic.count, netBad: S.netBad || age > STALE_SECS,
      net: ambient.active && net === 'NET OK' ? 'NET OK  AUTO' : net, auto: ambient.active });
    if (s.sort === LOGBOOK) ui.panelLogbook(s.sort, S.log, home.icao);
    else ui.panelList(s.sort, traffic.list(ORDERS[s.sort]), S.selected, (icao, dbl) => { if (!input()) { select(icao); if (dbl) openDetail(); } });
    ui.panelFoot(S.theme.name, settings.TAGS[s.tags], s.wx && S.wxShown);
  }

  function select(icao) {
    if (S.selected === icao) return;
    S.selected = icao;
    view.dirty = true;
    panel();
    if (S.popup === 'detail') {
      if (icao === null) return closePopup();
      S.detail = S.detailIcao === icao ? S.detail : 'loading';
      drawDetail();
      clearTimeout(S.detailTimer);                              // fetch once the selection has been still a moment
      S.detailTimer = setTimeout(fetchDetail, 250);
    }
  }
  function moveSel(d) {
    const list = traffic.list(ORDERS[s.sort]);
    if (!list.length) return;
    const i = list.findIndex((t) => t.icao === S.selected);
    select(list[i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + d))].icao);
  }

  function drawDetail() {
    const t = traffic.get(S.selected);
    if (!t) return closePopup();
    ui.popupShow(ui.detailHTML(t, S.detail, home.icao), S.rect);
  }
  async function fetchDetail() {
    const icao = S.selected;
    if (S.popup !== 'detail' || icao === null) return;
    try {
      const d = decodeDetail(await fetchBin(url.detail(icao)));
      if (S.selected !== icao) return;
      if (d.icao === icao) { S.detail = d; S.detailIcao = icao; } else if (S.detailIcao !== icao) S.detail = 'missing';
    } catch (e) {
      if (S.selected !== icao) return;
      if (S.detailIcao !== icao || typeof S.detail !== 'object') S.detail = 'missing';    // a failed refresh keeps the last good one
    }
    if (S.popup === 'detail') drawDetail();
  }
  function openDetail() {
    if (S.selected === null || !traffic.get(S.selected)) moveSel(0);
    if (S.selected === null) return;
    hideNotice(true);
    S.popup = 'detail'; S.detail = 'loading'; S.detailIcao = null;
    drawDetail();
    fetchDetail();
  }
  function openLog() {
    hideNotice(true);
    S.popup = 'log';
    ui.popupShow(ui.logHTML(S.log, home.icao), S.rect);
    fetchLog(true);
  }
  function closePopup() { S.popup = null; S.tourPopup = false; clearTimeout(S.detailTimer); ui.popupHide(); }

  async function fetchLog(force) {
    if (!force && now() - S.logAt < 60) return;
    S.logAt = now();
    try { S.log = decodeLog(await fetchBin(url.log(query()))); } catch (e) { S.log = S.log || false; }
    if (s.sort === LOGBOOK && S.mode === 'radar') panel();
    if (S.popup === 'log') ui.popupShow(ui.logHTML(S.log, home.icao), S.rect);
  }

  // ------------------------------------------------------------ the poll: once per sweep rotation

  async function poll(flush) {
    if (S.polling || S.mode !== 'radar') return;
    S.polling = true;
    const t = now(), range = s.range;
    try {
      const f = decodeFrame(await fetchBin(url.frame({ ...query(), n: S.noticeSeen, w: S.wxId })));
      if (S.mode !== 'radar' || range !== s.range) return;
      traffic.ingest(f);
      if (flush) traffic.flush(now());
      S.net = 'NET OK'; S.netBad = false;
      if (!(f.hflags & AR.H_UPSTREAM_ERR)) S.freshAt = now();
      if (S.reselect !== null && traffic.get(S.reselect)) { S.selected = S.reselect; S.reselect = null; }
      if (S.selected !== null && !traffic.get(S.selected)) select(null);     // it left the feed
      if (f.hflags & AR.H_NOTICE) fetchNotice();
      const e = watch.check(traffic, t);
      if (e && !S.notice && !S.pending) { const n = emergencyNotice(e.next); chime.play(n.chime, home.icao); S.pending = { n, at: t }; }
      wxCheck(!!(f.hflags & AR.H_WX));
      mapCheck();
      if (s.sort === LOGBOOK || S.popup === 'log') fetchLog(false);
      if (S.popup === 'detail') { drawDetail(); fetchDetail(); }
      view.dirty = true;
    } catch (e) {
      S.net = e.status === AR.HTTP_MISMATCH || e instanceof ContractError ? 'RELAY VER?' : 'ERR HTTP';
      S.netBad = true;
    } finally {
      S.polling = false;
      if (S.mode === 'radar') panel();
    }
  }

  async function wxCheck(flag) {
    if (!s.wx || (S.wxRange === s.range && !flag) || now() < S.wxRetry) return;
    const range = s.range;
    try {
      const w = decodeWx(await fetchBin(url.wx(query())));
      if (range !== s.range) return;
      S.wxId = w.id; S.wxRange = range;
      S.wxShown = !(w.wflags & AR.W_NONE) && w.id !== 0;
      view.setWx(S.wxShown ? w.levels : null);
      ui.panelFoot(S.theme.name, settings.TAGS[s.tags], s.wx && S.wxShown);
    } catch (e) { S.wxRetry = now() + 60; }
  }
  async function mapCheck() {
    if (!s.map || S.mapRange === s.range || now() < S.mapRetry) return;
    const range = s.range;
    try {
      const m = decodeMap(await fetchBin(url.map(query())));
      if (range !== s.range) return;
      S.mapRange = range;
      view.setMap(m.segs);
    } catch (e) { S.mapRetry = now() + 60; }
  }
  // The scope changed scale or place: drop what was drawn for the old one and fetch again.
  function rescale() {
    S.wxRange = 0; S.mapRange = 0; S.wxRetry = 0; S.mapRetry = 0;
    view.setWx(null); view.setMap(null);
    view.dirty = true;
    clearTimeout(S.zoomTimer);
    S.zoomTimer = setTimeout(() => { poll(true); }, S.polling ? 400 : 120);
  }
  function zoom(d) {
    if (S.popup) return;
    const i = RANGES.indexOf(s.range), j = Math.max(0, Math.min(RANGES.length - 1, i + d));
    if (i === j) return;
    s.range = RANGES[j];
    for (const t of [...traffic.tracks.values()]) if (Math.hypot(t.next.x, t.next.y) > s.range * 32) traffic.tracks.delete(t.icao);
    traffic.count = traffic.live().length;
    save(); rescale(); panel();
  }

  // ------------------------------------------------------------ notices

  async function fetchNotice() {
    if (S.fetchingNotice || S.notice?.n.local || S.pending?.n.local) return;
    S.fetchingNotice = true;
    try {
      const n = decodeNotice(await fetchBin(url.notice(S.noticeSeen)));
      if (n.id === 0) return;                                  // gone meanwhile
      S.noticeSeen = n.id;
      chime.play(n.chime, home.icao);
      if (S.mode === 'cockpit') startTicker(n);
      else S.pending = { n, at: now() };
    } catch (e) { /* the flag will still be set on the next poll */ } finally { S.fetchingNotice = false; }
  }
  function hideNotice(atOnce) {
    if (!S.notice) return;
    S.notice = null; S.keepOut = null;
    ui.noticeHide(atOnce);
    view.dirty = true;
  }
  function noticeTick(t) {
    if (S.pending && t - S.pending.at > NOTICE_WAIT_SECS) S.pending = null;
    if (S.pending && !S.popup && !S.setup) {
      const n = S.pending.n;
      S.pending = null;
      const known = (n.nflags & AR.N_ICAO) && traffic.get(n.icao);
      if (known) select(n.icao);
      S.keepOut = ui.noticeShow(n, S.rect, !!known);
      S.notice = { n, until: t + (n.secs || 15), blinkUntil: n.kind === AR.NK_ALERT ? Infinity : t + 2 };
      view.dirty = true;
    }
    if (S.notice) {
      if (t > S.notice.blinkUntil) { ui.noticeBlinkOff(); S.notice.blinkUntil = Infinity; }
      if (t > S.notice.until) hideNotice(false);
    }
  }
  // Cockpit mode: the status slot and a ticker across the credit row, once.
  function startTicker(n) {
    const word = { [AR.NK_AIRCRAFT]: 'OVERHEAD!', [AR.NK_DOORBELL]: 'DOORBELL!', [AR.NK_ALERT]: 'ALERT!' }[n.kind] || 'NOTICE';
    const lines = n.lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (n.kind === AR.NK_AIRCRAFT && (n.nflags & AR.N_ICAO) && n.icao === S.rideIcao) lines[0] = 'YOU ARE OVER HOME!';
    S.ticker = { word, text: lines.join('   '), at: now() };
  }

  // ------------------------------------------------------------ cockpit mode

  async function enterCockpit(icao, rideSecs) {
    if (S.mode !== 'radar' || icao === null) return;
    const t = traffic.get(icao);
    closePopup(); hideNotice(true); S.pending = null; S.ticker = null;
    S.mode = 'cockpit'; S.rideAuto = !!rideSecs; S.rideIcao = icao; S.rideCs = t ? t.next.cs : '';
    ui.hudShow(true);
    drawHud(true);
    const ok = await cockpit.enter(icao, now(), {
      home, rideSecs, noticeSeen: () => S.noticeSeen, onNotice: fetchNotice,
      onEnd: (reason, byUser) => exitCockpit(reason, byUser),
    });
    if (!ok && S.mode === 'cockpit' && S.rideIcao === icao && !cockpit.active) exitCockpit(`NO COCKPIT VIEW FOR ${S.rideCs || 'THAT AIRCRAFT'}`, false);
  }
  function exitCockpit(reason, byUser) {
    if (S.mode !== 'cockpit') return;
    cockpit.leave();
    S.mode = 'radar'; S.ticker = null;
    ui.hudShow(false);
    if (S.rideAuto) ambient.rideEnded(now(), byUser); else ambient.input(now());   // B after your own ride is activity
    if (reason && reason !== 'time' && reason !== 'user') ui.toast(reason);
    traffic.clear();                                            // as radar_up: start clean, show the first frame at once
    S.reselect = S.rideIcao; S.selected = null;
    S.sweepT0 = now(); S.sweep = 0;
    resize();
    poll(true);
  }
  function drawHud(force) {
    const t = now();
    if (!force && t - S.hudAt < 0.1) return;
    S.hudAt = t;
    let credit = CREDIT, ticker = false;
    if (S.ticker) {
      const width = 64, pos = Math.floor((t - S.ticker.at) * 8.5);
      if (pos > S.ticker.text.length + width) S.ticker = null;
      else { credit = (' '.repeat(width) + S.ticker.text + ' '.repeat(width)).slice(pos, pos + width); ticker = true; }
    }
    const loading = !cockpit.hud;
    ui.hud(cockpit.hud, {
      cs: S.rideCs, homeIcao: home.icao, credit, ticker,
      status: S.ticker ? S.ticker.word : loading ? 'LOADING TERRAIN' : S.rideAuto ? 'LIVE  AUTO' : 'LIVE', note: !!S.ticker,
      back: S.rideAuto ? 'ANY KEY: RADAR' : 'ESC  BACK TO RADAR',
    });
  }

  // ------------------------------------------------------------ setup

  const setupRows = () => [
    cfg.fixedHome ? { label: 'HOME', value: home.icao, err: '', step: () => {} }
      : { label: 'HOME', value: S.setup.icao + (S.setup.icao.length < 4 ? '_' : ''), err: S.setup.err, step: () => {} },
    { label: 'THEME', value: S.theme.name, step: (d) => { s.theme = (s.theme + d + THEME_COUNT) % THEME_COUNT; applyTheme(); } },
    { label: 'TAGS', value: settings.TAGS[s.tags], step: (d) => { s.tags = (s.tags + d + 3) % 3; view.dirty = true; } },
    { label: 'WEATHER', value: s.wx ? 'ON' : 'OFF', step: () => toggleWx() },
    { label: 'MAP', value: s.map ? 'ON' : 'OFF', step: () => { s.map = !s.map; if (s.map) { S.mapRange = 0; mapCheck(); } else view.setMap(null); } },
    { label: 'SOUND', value: s.sound ? 'ON' : 'OFF', step: () => { s.sound = !s.sound; chime.on = s.sound; if (s.sound) chime.play(AR.NC_FLYOVER, home.icao); } },
    { label: 'AMBIENT', value: settings.AMBIENT[s.ambient], step: (d) => { s.ambient = (s.ambient + d + 5) % 5; ambient.setIdle(settings.ambientSecs(s.ambient), now()); } },
    { label: 'QUALITY', value: `${settings.QUALITY[s.quality]}${s.quality ? '' : ` (${gov.q.name})`}`, step: (d) => {
      s.quality = (s.quality + d + 4) % 4;
      gov.set(s.quality ? 3 - s.quality : initialLevel({ renderer, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory }), s.quality === 0);
      resize(); applyTheme();
    } },
  ];
  function drawSetup() {
    ui.setupShow(setupRows(), S.setup.cur, [...KEYS, ['', `v${cfg.version}   ${renderer.slice(0, 44)}`]], (i, d) => { S.setup.cur = i; setupRows()[i].step(d); save(); drawSetup(); });
  }
  function toggleSetup() {
    if (S.setup) { S.setup = null; ui.setupHide(); panel(); return; }
    closePopup(); hideNotice(true);
    S.setup = { cur: 0, icao: home.icao.length === 4 ? home.icao : '', err: '' };
    loadAirports();
    drawSetup();
  }
  async function setupKey(k) {
    const rows = setupRows(), su = S.setup;
    if (k === 'Escape' || k === 'Enter') return toggleSetup();
    if (k === 'ArrowUp' || k === 'ArrowDown') su.cur = (su.cur + (k === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length;
    else if (k === 'ArrowLeft' || k === 'ArrowRight') { rows[su.cur].step(k === 'ArrowLeft' ? -1 : 1); save(); }
    else if (su.cur === 0 && !cfg.fixedHome && (k === 'Backspace' || /^[a-zA-Z0-9]$/.test(k))) {
      su.icao = k === 'Backspace' ? su.icao.slice(0, -1) : (su.icao + k.toUpperCase()).slice(0, 4);
      su.err = '';
      if (su.icao.length === 4) {
        const a = (await loadAirports()).find((x) => x[0] === su.icao);
        if (!a) su.err = 'UNKNOWN AIRPORT';
        else if (a[0] !== home.icao) {
          Object.assign(home, { icao: a[0], lat: a[1], lon: a[2] });
          Object.assign(s, { icao: a[0], lat: a[1], lon: a[2] });
          su.err = a[3];
          traffic.clear(); S.selected = null; S.log = null; S.logAt = -1e9; S.wxId = 0;
          save(); rescale();
        } else su.err = a[3];
      }
    } else if (k === 's' && (su.cur !== 0 || cfg.fixedHome)) return toggleSetup();
    if (S.setup) drawSetup();
  }
  function toggleWx() {
    s.wx = !s.wx;
    if (s.wx) { S.wxRange = 0; S.wxRetry = 0; wxCheck(true); } else { view.setWx(null); S.wxShown = false; }
    ui.panelFoot(S.theme.name, settings.TAGS[s.tags], s.wx && S.wxShown);
    save();
  }

  // ------------------------------------------------------------ input

  // Every input goes through here first. True: it ended an ambient tour (or a ride) and does nothing else.
  function input() {
    chime.unlock();
    const t = now();
    if (S.mode === 'cockpit') {
      if (S.rideAuto) { cockpit.end('user', true); return true; }
      return false;
    }
    if (!ambient.input(t)) return false;
    if (S.tourPopup) closePopup();
    panel();
    return true;
  }
  function tab(d) {
    s.sort = (s.sort + d + ORDERS.length) % ORDERS.length;
    if (s.sort === LOGBOOK) fetchLog(true);
    save(); panel();
  }
  function back() {
    if (S.popup) return closePopup();
    if (S.notice) return hideNotice(false);
    return false;
  }
  function confirm() {
    if (S.popup) return closePopup();
    if (S.notice) {
      const n = S.notice.n, known = (n.nflags & AR.N_ICAO) && traffic.get(n.icao);
      hideNotice(true);
      if (known) { select(n.icao); openDetail(); }
      return undefined;
    }
    return s.sort === LOGBOOK ? openLog() : openDetail();
  }
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

  const act = {
    zoom, tab, back, confirm, moveSel, select, openDetail, openLog, closePopup, toggleSetup, toggleWx, enterCockpit, poll,
    cockpit: () => { if (S.selected === null || !traffic.get(S.selected)) moveSel(0); return enterCockpit(S.selected, 0); },
    leaveCockpit: () => cockpit.end('user', true),
    theme: (d = 1) => { s.theme = (s.theme + d + THEME_COUNT) % THEME_COUNT; applyTheme(); save(); },
    notice: (n) => { chime.play(n.chime, home.icao); if (S.mode === 'cockpit') startTicker(n); else S.pending = { n, at: now() }; },
    quality: (level, auto = false) => { gov.set(level, auto); resize(); applyTheme(); },
  };

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (input()) { e.preventDefault(); return; }
    if (S.setup) { e.preventDefault(); setupKey(k); return; }
    if (S.mode === 'cockpit') {
      if (['Escape', 'Backspace', 'b', 'B', 'Enter'].includes(k)) { e.preventDefault(); act.leaveCockpit(); } else if (k === 'f') fullscreen();
      return;
    }
    const map = {
      ArrowLeft: () => zoom(1), ArrowRight: () => zoom(-1), ArrowUp: () => moveSel(-1), ArrowDown: () => moveSel(1),
      a: () => tab(1), ']': () => tab(1), Tab: () => tab(e.shiftKey ? -1 : 1), '[': () => tab(-1),
      b: () => { if (back() === false) tab(-1); }, Escape: back, Backspace: back,
      Enter: confirm, c: confirm, ' ': confirm, y: act.cockpit, v: act.cockpit,
      x: () => act.theme(1), t: () => act.theme(1), z: toggleWx, w: toggleWx, s: toggleSetup, f: fullscreen,
    };
    const fn = map[k.length === 1 ? k.toLowerCase() : k];
    if (fn) { e.preventDefault(); fn(); }
  });
  canvas.addEventListener('click', (e) => {
    if (input() || S.setup) return;
    if (S.mode === 'cockpit') return act.leaveCockpit();
    if (S.popup) return closePopup();
    const icao = view.hitTest(e.clientX, e.clientY, traffic, s.range);
    if (icao !== null) select(icao);
    return undefined;
  });
  canvas.addEventListener('dblclick', (e) => {
    if (S.mode !== 'radar' || S.setup) return;
    const icao = view.hitTest(e.clientX, e.clientY, traffic, s.range);
    if (icao !== null) { select(icao); openDetail(); }
  });
  let wheelAt = 0;
  window.addEventListener('wheel', (e) => {
    if (input() || S.setup || S.mode !== 'radar' || now() - wheelAt < 0.25) return;
    wheelAt = now();
    zoom(e.deltaY > 0 ? 1 : -1);
  }, { passive: true });
  ui.$('popup').addEventListener('click', () => { if (!input()) closePopup(); });
  ui.$('notice').addEventListener('click', () => { if (!input()) confirm(); });
  ui.$('p-tab').addEventListener('click', () => { if (!input()) tab(1); });
  ui.$('p-modes').addEventListener('click', () => { if (!input()) act.theme(1); });
  ui.$('p-icao').addEventListener('click', () => { if (!input()) toggleSetup(); });
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.mode === 'radar') { S.lastT = now(); poll(true); } });

  // ------------------------------------------------------------ the frame

  // HIGH draws into the post chain's target; the other levels straight onto the canvas.
  function begin(q, depth) {
    if (q.post) { post.resize(canvas.width, canvas.height, depth); post.begin(); return; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  let last = now();
  function frame(ms) {
    requestAnimationFrame(frame);
    const t = ms / 1000, q = gov.q;
    if (q.fps < 60 && t - last < 1 / q.fps - 0.004) return;       // LOW draws every other display frame
    const dt = t - last;
    last = t;
    if (gov.frame(dt)) { resize(); applyTheme(); }

    if (S.mode === 'cockpit') {
      if (!cockpit.update(t, Math.min(dt, 0.25))) return;
      begin(q, true);
      const o = cockpit.draw(canvas.width, canvas.height, t, q.grain);
      if (q.post) post.end(canvas.width, canvas.height, o);
      drawHud(false);
      return;
    }

    // the sweep: positions change as it passes; one poll as it crosses north
    const a1 = ((t - S.sweepT0) / SWEEP_SECS) % 1;
    if (dt > SWEEP_SECS) traffic.flush(t);
    if (traffic.sweep(S.sweep, a1, t).length) view.dirty = true;
    if (a1 < S.sweep) poll(false);
    S.sweep = a1;

    if (!S.setup) {
      const a = ambient.tick(t, traffic.live().map((x) => x.next));
      if (a) {
        if (a.act === 'details') { hideNotice(true); select(a.icao); openDetail(); S.tourPopup = true; }
        else if (a.act === 'cockpit') enterCockpit(a.icao, a.secs);
        panel();
      }
    }
    noticeTick(t);
    if (t - S.clockAt >= 0.5) { S.clockAt = t; ui.panelClock(); if (Math.round(t - S.freshAt) > STALE_SECS) panel(); }
    if (S.theme.leader && Math.floor(t / 2) !== Math.floor((t - dt) / 2)) view.dirty = true;     // the type line alternates

    begin(q, false);
    const st_ = { theme: S.theme, sweep: a1, now: t, time: t, traffic, range: s.range, selected: S.selected, q, wx: s.wx,
      map: s.map, tags: settings.TAGS[s.tags], keepOut: S.keepOut };
    view.draw(canvas.width, canvas.height, st_);
    if (q.post) post.end(canvas.width, canvas.height, { bloom: S.theme.light ? 0 : 0.95, knee: 0.3, lines: S.theme.light ? 0.03 : 0.07,
      vignette: 0.55, crt: S.theme.light ? 0 : 1 });
    view.drawOverlay(st_, false);
  }

  // ------------------------------------------------------------ go

  ui.hint(HINT);
  applyTheme();
  resize();
  ui.panelClock();
  chime.unlock();                                   // works at once where autoplay is allowed (the kiosk)
  if (st.kiosk) {
    const lock = () => navigator.wakeLock?.request('screen').catch(() => {});
    lock();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) lock(); });
    // a kiosk never reloads by hand: pick a new release up by itself
    setInterval(async () => {
      const c = await fetch('config.json', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (c && c.version !== cfg.version && S.mode === 'radar') location.reload();
    }, 600e3);
  }
  window.mwr = { S, act, gov, traffic, cockpit, ambient, view };     // for the console and the capture script
  await poll(true);
  if (s.sort === LOGBOOK) fetchLog(true);
  requestAnimationFrame(frame);
}

main().catch((e) => { console.error(e); ui.fatal(`MegaWiFi Radar could not start:\n\n${e.stack || e}`); });
