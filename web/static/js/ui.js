// The DOM side: side panel (traffic list in four orders, the logbook), the detail pop-up, the logbook page, the
// notice box, the cockpit HUD and the setup screen. The rows and their wording are the cart's (lode/ui/*.md);
// a wider screen only adds two list columns (type, altitude). Lode: lode/web/web-client.md "Screens".
import { AR, hex6 } from './proto.js';
import { css } from './themes.js';
import { ORDERS, thousands, listDist, distNM, category, squawk, trackDeg, degrees3, bearing } from './traffic.js';

export const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export function applyTheme(t, q) {
  const st = document.documentElement.style;
  for (const [k, c] of [['hi', t.textHigh], ['low', t.textLow], ['mid', t.textMid], ['emerg', t.textEmerg], ['bg', t.bg],
    ['ring', t.ring], ['sel', t.select]]) st.setProperty(`--${k}`, css(c));
  st.setProperty('--dim', css(t.textHigh.map((v, i) => v * 0.5 + t.bg[i] * 0.5)));
  document.body.classList.toggle('light', t.light);
  document.body.classList.remove('q0', 'q1', 'q2');
  document.body.classList.add(`q${q}`);
}

// ---------------------------------------------------------------- side panel

export function panelHead(s) {
  $('p-icao').textContent = s.icao;
  $('p-range').textContent = `RNG  ${s.range}NM`;
  $('p-count').textContent = `${s.count} AC`;
  const net = $('p-net');
  net.textContent = s.net;
  net.className = s.netBad ? 'bad' : s.auto ? 'auto' : '';
}
export function panelClock() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  $('p-time').textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`;
}
export function panelFoot(theme, tags, wx) {
  $('p-modes').innerHTML = `<span>${esc(theme)}</span><span>${esc(tags)}</span>`;
  $('p-data').textContent = wx ? 'Data: adsb.fi  IEM' : 'Data: adsb.fi';
}

function tabHead(sort) {
  const pips = ORDERS.map((_, i) => (i === sort ? '<b>■</b>' : '□')).join('');
  $('p-tab').innerHTML = `<span>${ORDERS[sort]} ${sort + 1}/${ORDERS.length}</span><span class="pips">${pips}</span>`;
}

let scrollTop = 0;
// The traffic list: as many rows as fit, scrolled to keep the selection on screen. onPick(icao, dbl).
export function panelList(sort, list, selected, onPick) {
  tabHead(sort);
  const box = $('p-rows');
  const rowH = parseFloat(getComputedStyle(box).lineHeight) || 20;
  const fit = Math.max(3, Math.floor(box.clientHeight / rowH));
  const sel = list.findIndex((t) => t.icao === selected);
  if (sel >= 0) scrollTop = Math.min(Math.max(scrollTop, sel - fit + 1), sel);
  scrollTop = Math.max(0, Math.min(scrollTop, list.length - fit));
  box.innerHTML = list.slice(scrollTop, scrollTop + fit).map((t) => {
    const r = t.next, alt = r.flags & AR.F_GROUND ? 'GND' : r.flags & AR.F_ALT_UNK ? '---' : String(Math.max(0, r.alt) >> 2).padStart(3, '0');
    const cls = `row${t.icao === selected ? ' sel' : ''}${r.flags & AR.F_EMERG ? ' emerg' : ''}`;
    return `<div class="${cls}" data-icao="${t.icao}"><span>${esc(r.cs)}</span><span class="t">${esc(r.type.padEnd(4))}</span>`
      + `<span class="t">${alt}</span><span>${listDist(r)}</span></div>`;
  }).join('');
  for (const el of box.children) {
    el.onclick = () => onPick(Number(el.dataset.icao), false);
    el.ondblclick = () => onPick(Number(el.dataset.icao), true);
  }
  const above = scrollTop, below = Math.max(0, list.length - scrollTop - fit);
  $('p-more').textContent = above || below ? `${above ? `▲${above} ` : ''}${below ? `▼${below} ` : ''}MORE` : '';
}

// The LOGBOOK tab: today's summary. log: decoded ar_log, null while loading, false when the fetch failed.
export function panelLogbook(sort, log, icao) {
  tabHead(sort);
  $('p-more').textContent = '';
  const box = $('p-rows');
  if (!log) { box.innerHTML = `<div class="row head">${log === null ? 'LOADING' : 'NO LOG'}</div>`; return; }
  const row = (a, b = '', cls = '') => `<div class="row ${cls}" style="cursor:default"><span>${esc(a)}</span><span>${esc(b)}</span></div>`;
  const rec = (r) => (r.cs ? row(r.cs, String(r.value)) : row('--'));
  box.innerHTML = [
    row(`${log.mday} ${MONTHS[log.month - 1] || ''} ${icao}`, '', 'sel'),
    row(`${log.aircraft} AC`), row(`${log.types} TYPES`),
    row(log.since ? `SINCE ${hhmm(log.since)}` : `PEAK ${log.peakHour}H`, log.since ? '' : String(log.peakN), 'head'),
    row('FASTEST KT', '', 'head'), rec(log.fastest),
    row('HIGHEST FL', '', 'head'), rec(log.highest),
    row('LONGEST MIN', '', 'head'), rec(log.longest),
    row(log.rare.length ? `RARE ${log.rare.length}` : 'NO RARES', '', 'head'),
    ...log.rare.slice(0, 4).map((r) => row(r.cs, r.type, r.rflags & AR.R_MIL ? 'sel' : '')),
    row('ENTER: FULL LOG', '', 'head'),
  ].join('');
}

// ---------------------------------------------------------------- pop-up (details, logbook page)

export function popupShow(html, rect) {
  const p = $('popup');
  p.innerHTML = html;
  p.style.left = `${rect.cx}px`; p.style.top = `${rect.cy}px`;
  if (p.hidden) { p.hidden = false; p.style.animation = 'none'; void p.offsetWidth; p.style.animation = ''; }
}
export const popupHide = () => { $('popup').hidden = true; };

// The detail pop-up. d: decoded ar_detail, 'loading' or 'missing'.
export function detailHTML(t, d, homeIcao) {
  const r = t.next, have = typeof d === 'object' && d && (d.dflags & AR.D_FOUND);
  const emerg = r.flags & AR.F_EMERG;
  const kv = (l, v, cls = '') => `<label>${l}</label><span class="${cls}">${esc(v)}</span>`;
  const ft = (v) => `${thousands(v * 25)} FT`;
  const id = have
    ? `<div>${esc(d.reg.padEnd(8))} ${esc(d.type.padEnd(4))}${d.dflags & AR.D_YEAR ? `  BUILT ${d.year}` : ''}</div>`
      + `<div>${esc(d.desc) || '&nbsp;'}</div><div class="low">${esc(d.owner) || '&nbsp;'}</div>`
    : `<div class="low">${d === 'missing' ? 'NO DETAILS FROM THE RELAY' : 'LOADING DETAILS...'}</div><div>&nbsp;</div><div>&nbsp;</div>`;
  const vr = r.flags & AR.F_VR_UNK ? '--' : r.vrate > -2 && r.vrate < 2 ? 'LEVEL' : `${r.vrate > 0 ? '+' : ''}${thousands(r.vrate * 64)} FPM`;
  const qnh = have && (d.dflags & AR.D_QNH);
  return `<div class="title${emerg ? ' emerg' : ''}"><span>${esc(r.cs)}</span><span>${hex6(r.icao).toUpperCase()}</span></div>`
    + `<div class="sep"></div>${id}<div class="gap"></div><div class="kv">`
    + kv('ALTITUDE', r.flags & AR.F_GROUND ? 'ON GROUND' : r.flags & AR.F_ALT_UNK ? '--' : ft(r.alt))
    + kv('VERT SPEED', vr)
    + kv('GPS ALT', have && (d.dflags & AR.D_GEOM_ALT) ? ft(d.geomAlt) : '--')
    + kv('SEL ALT', have && (d.dflags & AR.D_SEL_ALT) ? ft(d.selAlt) : '--')
    + kv('SEL HDG', have && (d.dflags & AR.D_SEL_HDG) ? String(d.selHdg).padStart(3, '0') : '--')
    + kv('ALTIMETER', qnh ? `${(d.qnh * 0.002953).toFixed(2)} IN HG` : '--')
    + kv('QNH', qnh ? `${(d.qnh / 10).toFixed(1)} HPA` : '--')
    + '</div><div class="gap"></div><div class="kv">'
    + kv('SPEED', r.flags & AR.F_GS_UNK ? '--' : `${r.gs * 2} KT`)
    + kv('TRACK', trackDeg(r))
    + kv('SQUAWK', squawk(r.squawk), emerg ? 'emerg' : '')
    + kv('CATEGORY', category(r.cat))
    + '</div><div class="gap"></div><div class="kv">'
    + kv('DISTANCE', `${distNM(r).toFixed(1)} NM`)
    + kv('BEARING', `${degrees3(bearing(r.x, r.y))} FROM ${homeIcao}`)
    + kv('STATUS', `${r.flags & AR.F_GROUND ? 'ON GROUND' : 'AIRBORNE'}${r.flags & AR.F_STALE ? ', STALE' : ''}`, r.flags & AR.F_STALE ? 'low' : '')
    + kv('LAST SEEN', have && (d.dflags & AR.D_SEEN) ? `${d.seen} S AGO` : '--')
    + '</div><div class="foot"><span>Y COCKPIT</span><span>▲▼ NEXT</span><span>ENTER/ESC CLOSE</span></div>';
}

// The full logbook page. log as in panelLogbook.
export function logHTML(log, icao) {
  if (!log) return `<div class="title"><span>TODAY AT ${esc(icao)}</span></div><div class="sep"></div><div class="low">${log === null ? 'LOADING...' : 'NO LOG FROM THE RELAY'}</div>`;
  const rec = (l, r, f) => (r.cs ? `<tr><td class="low">${l}</td><td>${esc(r.cs)}</td><td>${esc(r.type)}</td><td>${f(r.value)}</td></tr>` : `<tr><td class="low">${l}</td><td>--</td></tr>`);
  const why = (f) => (f & AR.R_MIL ? 'MIL' : f & AR.R_FLAGGED ? 'FLAG' : 'TYPE');
  const dur = (m) => (m >= 60 ? `${Math.floor(m / 60)}H${String(m % 60).padStart(2, '0')}` : `${m}M`);
  return `<div class="title"><span>TODAY AT ${esc(icao)}</span><span>${log.mday} ${MONTHS[log.month - 1] || ''}</span></div><div class="sep"></div>`
    + `<div class="kv"><label>AIRCRAFT</label><span>${log.aircraft}   ${log.types} TYPES</span>`
    + `<label>BUSIEST</label><span>${String(log.peakHour).padStart(2, '0')}:00   ${log.peakN} NEW</span>`
    + `<label>LOGGED FROM</label><span>${log.since ? hhmm(log.since) : 'MIDNIGHT'}</span></div><div class="gap"></div>`
    + `<div class="low">RECORDS</div><table>${rec('FASTEST', log.fastest, (v) => `${v}KT`)}${rec('HIGHEST', log.highest, (v) => `FL${String(v).padStart(3, '0')}`)}${rec('LONGEST', log.longest, dur)}</table>`
    + `<div class="gap"></div><div class="low">RARE TODAY</div>`
    + (log.rare.length ? `<table>${log.rare.map((r) => `<tr><td>${hhmm(r.minute)}</td><td class="${r.rflags & AR.R_MIL ? 'mid' : ''}">${esc(r.cs)}</td><td>${esc(r.type)}</td><td class="low">${why(r.rflags)}</td></tr>`).join('')}</table>` : '<div>NONE YET</div>')
    + '<div class="foot"><span>&nbsp;</span><span>ENTER/ESC CLOSE</span></div>';
}

// ---------------------------------------------------------------- notice box

const ICONS = {
  [AR.NK_INFO]: '<svg viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 1a7 7 0 100 14A7 7 0 008 1zm-1 3h2v2H7zm0 3h2v5H7z"/></svg>',
  [AR.NK_DOORBELL]: '<svg viewBox="0 0 16 16"><path d="M8 1a1 1 0 011 1v.6A4.5 4.5 0 0112.5 7v3l1.5 2v1H2v-1l1.5-2V7A4.5 4.5 0 017 2.6V2a1 1 0 011-1zM6.5 14h3a1.5 1.5 0 01-3 0z"/></svg>',
  [AR.NK_ALERT]: '<svg viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 1l7.5 13.5h-15zm-1 5v4h2V6zm0 5.2v1.8h2v-1.8z"/></svg>',
};
// Returns the box's rectangle (CSS px), so tags can move out from under it.
export function noticeShow(n, rect, canDetail) {
  const el = $('notice'), kind = ICONS[n.kind] !== undefined || n.kind === AR.NK_AIRCRAFT ? n.kind : AR.NK_INFO;
  el.className = `k${kind}${n.nflags & AR.N_EMERG ? ' emerg' : ''}${kind === AR.NK_ALERT ? ' alert' : ''}${kind !== AR.NK_INFO ? ' blink' : ''}`;
  $('n-icon').innerHTML = ICONS[kind] || '';
  $('n-l0').textContent = n.lines[0];
  $('n-l1').textContent = n.lines[1] || ' ';
  $('n-l2').textContent = n.lines[2] || ' ';
  $('n-hint').innerHTML = `<span>${canDetail ? 'ENTER DETAILS' : ''}</span><span>ESC DISMISS</span>`;
  el.style.left = `${rect.cx}px`; el.style.top = `${rect.cy}px`;
  el.hidden = false;
  const b = el.getBoundingClientRect();
  return { x: b.left - 6, y: b.top - 6, w: b.width + 12, h: b.height + 12 };
}
export const noticeBlinkOff = () => $('notice').classList.remove('blink');
export function noticeHide(now) {
  const el = $('notice');
  if (el.hidden) return;
  if (now) { el.hidden = true; return; }
  el.classList.add('shut');
  setTimeout(() => { if (el.classList.contains('shut')) el.hidden = true; }, 160);
}

// ---------------------------------------------------------------- cockpit HUD

export function hudShow(on) { $('hud').hidden = !on; document.body.classList.toggle('cockpit', on); }
// h: Cockpit.hud; o: { status, note (bool), back, credit, ticker (bool), homeIcao }.
export function hud(h, o) {
  $('h-status').textContent = o.status; $('h-status').className = o.note ? 'note' : '';
  $('h-back').textContent = o.back;
  const cr = $('h-credit');
  cr.textContent = o.credit; cr.className = o.ticker ? 'ticker' : '';
  if (!h) { $('h-cs').textContent = o.cs || ''; $('h-ident').textContent = ''; for (const id of ['h-alt', 'h-gs', 'h-vs', 'h-hdg', 'h-bank', 'h-from']) $(id).textContent = '--'; return; }
  $('h-cs').textContent = h.cs; $('h-cs').className = h.emerg ? 'emerg' : '';
  $('h-ident').textContent = h.ident;
  $('h-alt').textContent = typeof h.alt === 'number' ? thousands(h.alt) : h.alt;
  $('h-gs').textContent = h.gs;
  $('h-vs').textContent = thousands(Math.round(h.vs / 10) * 10);
  $('h-hdg').textContent = degrees3(h.hdg);
  $('h-bank').textContent = h.bank ? `${h.bank < 0 ? 'L' : 'R'}${Math.abs(h.bank)}` : '0';
  $('h-from-l').textContent = `FROM ${o.homeIcao}`;
  $('h-from').textContent = h.from ? `${degrees3(h.from.brg)}°  ${h.from.nm.toFixed(1)} NM` : '--';
  $('h-fps').textContent = `${h.fps.toFixed(0)} FPS`;
}

// ---------------------------------------------------------------- setup, hint, toast

// rows: [{ label, value, err }], cur: the highlighted row; onRow(i, dir): a click on a row (dir 1).
export function setupShow(rows, cur, keys, onRow) {
  const el = $('setup');
  el.innerHTML = '<h1>SETUP</h1>' + rows.map((r, i) => `<div class="opt${i === cur ? ' cur' : ''}" data-i="${i}"><label>${r.label}</label>`
    + `<span><b>${esc(r.value)}</b>${r.err ? `  <span class="err">${esc(r.err)}</span>` : ''}</span></div>`).join('')
    + `<div class="keys">${keys.map(([k, v]) => `<span>${esc(k)}</span><span>${esc(v)}</span>`).join('')}</div>`;
  for (const o of el.querySelectorAll('.opt')) o.onclick = () => onRow(Number(o.dataset.i), 1);
  el.hidden = false;
}
export const setupHide = () => { $('setup').hidden = true; };

let toastTimer = 0;
export function toast(text, secs = 3) {
  const el = $('toast');
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, secs * 1000);
}
export const hint = (text) => { $('hint').textContent = text; };
export function fatal(text) { const el = $('fatal'); el.textContent = text; el.hidden = false; }
