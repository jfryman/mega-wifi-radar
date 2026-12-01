// Holds web/static/js/proto.js to src/arframe.h, the way relay/contract_test.go holds the relay to it: every
// AR_* define and every AR_AT field must match, so a contract change that isn't mirrored here fails CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as P from '../static/js/proto.js';

const header = readFileSync(fileURLToPath(new URL('../../src/arframe.h', import.meta.url)), 'utf8');

function defines() {
  const out = {};
  for (const m of header.matchAll(/^#define\s+AR_(\w+)\s+(.+?)\s*(?:\/\*.*)?$/gm)) {
    if (m[1] === 'AT') continue;
    out[m[1]] = m[2];
  }
  return out;
}

// Evaluate a define's value: a string, a number, or an expression over other AR_ defines.
function value(raw, defs) {
  if (raw.startsWith('"')) return JSON.parse(raw);
  const expr = raw.replace(/AR_(\w+)/g, (_, n) => `(${value(defs[n], defs)})`).replace(/(\d+)LU\b/g, '$1');
  assert.match(expr, /^[\s\d()+*\-/xXa-fA-F]+$/, `can't evaluate ${raw}`);
  return Function(`"use strict"; return (${expr});`)();
}

test('every AR_ define matches proto.js', () => {
  const defs = defines();
  assert.ok(Object.keys(defs).length > 80, 'the header parsed');
  for (const [name, raw] of Object.entries(defs)) {
    if (P.NOT_USED.includes(name)) continue;
    assert.ok(name in P.AR, `AR_${name} is in arframe.h but not in proto.js (add it, or list it in NOT_USED)`);
    assert.deepEqual(P.AR[name], value(raw, defs), `AR_${name}`);
  }
  for (const name of Object.keys(P.AR)) assert.ok(name in defs, `proto.js has AR.${name}, arframe.h doesn't`);
  for (const name of P.NOT_USED) assert.ok(name in defs, `NOT_USED names AR_${name}, arframe.h doesn't have it`);
});

test('every AR_AT field offset matches LAYOUT', () => {
  const seen = {};
  for (const m of header.matchAll(/AR_AT\((\w+),\s*(\w+),\s*(\d+)\)/g)) {
    const [, s, f, off] = m;
    assert.ok(P.LAYOUT[s], `struct ${s} is not in LAYOUT`);
    assert.equal(P.LAYOUT[s][f], Number(off), `${s}.${f}`);
    (seen[s] ??= new Set()).add(f);
  }
  assert.ok(Object.keys(seen).length >= 12, 'the AR_AT table parsed');
  for (const [s, fields] of Object.entries(P.LAYOUT)) {
    for (const f of Object.keys(fields)) assert.ok(seen[s]?.has(f), `LAYOUT.${s}.${f} is not in arframe.h`);
  }
});

// The URL builders must send exactly the header's query keys, in its order.
test('request URLs carry the header\'s paths and query keys', () => {
  const q = { lat: 36.1245, lon: -86.6782, range: 25 };
  const cases = {
    FRAME: P.url.frame(q), DETAIL: P.url.detail(0xa1b2c3), TERRAIN: P.url.terrain(0xa1b2c3),
    TRACK: P.url.track(0xa1b2c3, 'k'), STRIP: P.url.strip('k', -8, 0, 8, 128), NOTICE: P.url.notice(7),
    WX: P.url.wx(q), MAP: P.url.map(q), LOG: P.url.log(q),
  };
  for (const [name, got] of Object.entries(cases)) {
    const u = new URL(got, 'http://relay');
    assert.equal(u.pathname, P.AR[`${name}_PATH`], `${name} path`);
    const want = [...P.AR[`${name}_QUERY`].matchAll(/[?&](\w+)=/g)].map((m) => m[1]);
    assert.deepEqual([...u.searchParams.keys()], want, `${name} query keys`);
    assert.equal(u.searchParams.get('v'), String(P.AR.VER));
  }
  assert.equal(new URL(P.url.frame(q), 'http://r').searchParams.get('lat'), '36.1245');
  assert.equal(new URL(P.url.detail(0x0a0b0c), 'http://r').searchParams.get('icao'), '0a0b0c');
  assert.equal(new URL(P.url.strip('k', -8, 0, 8, 128), 'http://r').searchParams.get('x'), '-8');
});

// Build each struct with a distinct value in every field at the header's own offsets, and decode it.
const offs = (s) => Object.fromEntries([...header.matchAll(new RegExp(`AR_AT\\(${s},\\s*(\\w+),\\s*(\\d+)\\)`, 'g'))]
  .map((m) => [m[1], Number(m[2])]));
const put = (dv, off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };

test('frame: decoded at the C offsets', () => {
  const H = offs('ar_hdr'), R = offs('ar_rec');
  const dv = new DataView(new ArrayBuffer(16 + 2 * 28));
  put(dv, H.magic, 'AR'); dv.setUint8(H.ver, P.AR.VER); dv.setUint8(H.count, 2); dv.setUint16(H.rec_size, 28);
  dv.setUint16(H.seq, 513); dv.setUint32(H.time, 1764612000); dv.setUint16(H.range_nm, 25);
  dv.setUint8(H.source, 1); dv.setUint8(H.hflags, P.AR.H_NOTICE | P.AR.H_WX);
  const o = 16 + 28;
  put(dv, o + R.icao, '\xa1\xb2\xc3'); dv.setUint8(o + R.flags, P.AR.F_EMERG); dv.setInt16(o + R.x, -321);
  dv.setInt16(o + R.y, 456); dv.setInt16(o + R.alt, -12); dv.setUint16(o + R.squawk, 0x7700); dv.setUint8(o + R.gs, 200);
  dv.setUint8(o + R.track, 64); dv.setInt8(o + R.vrate, -20); dv.setUint8(o + R.cat, 0x03);
  put(dv, o + R.cs, 'SWA271  '); put(dv, o + R.type, 'B738');
  const f = P.decodeFrame(dv.buffer);
  assert.deepEqual({ seq: f.seq, time: f.time, range: f.range, source: f.source, hflags: f.hflags, count: f.count },
    { seq: 513, time: 1764612000, range: 25, source: 1, hflags: 12, count: 2 });
  assert.deepEqual(f.recs[1], { icao: 0xa1b2c3, flags: 2, x: -321, y: 456, alt: -12, squawk: 0x7700, gs: 200,
    track: 64, vrate: -20, cat: 3, cs: 'SWA271', type: 'B738' });
});

test('frame: rejects what the cart rejects', () => {
  const mk = (edit) => { const dv = new DataView(new ArrayBuffer(16)); put(dv, 0, 'AR'); dv.setUint8(2, P.AR.VER);
    dv.setUint16(4, 28); edit(dv); return dv.buffer; };
  assert.equal(P.decodeFrame(mk(() => {})).count, 0);
  assert.throws(() => P.decodeFrame(mk((d) => d.setUint8(2, P.AR.VER + 1))), /contract v/);
  assert.throws(() => P.decodeFrame(mk((d) => d.setUint8(0, 0x58))), /magic/);
  assert.throws(() => P.decodeFrame(mk((d) => d.setUint16(4, 24))), /record size/);
  assert.throws(() => P.decodeFrame(mk((d) => d.setUint8(3, 1))), /length/);
});

test('detail, track, notice, log: decoded at the C offsets', () => {
  const D = offs('ar_detail');
  let dv = new DataView(new ArrayBuffer(P.AR.DETAIL_SIZE));
  put(dv, 0, 'AD'); dv.setUint8(2, P.AR.VER); dv.setUint8(D.dflags, 0x7f); put(dv, D.icao, '\x01\x02\x03');
  dv.setInt16(D.geom_alt, 1400); dv.setInt16(D.sel_alt, 1600); dv.setUint16(D.sel_hdg, 270); dv.setUint16(D.qnh, 10132);
  dv.setUint16(D.year, 2023); put(dv, D.reg, 'N8868L  '); put(dv, D.type, 'B38M'); dv.setUint16(D.seen, 3);
  put(dv, D.desc, 'BOEING 737 MAX 8'.padEnd(32)); put(dv, D.owner, 'SOUTHWEST AIRLINES CO'.padEnd(32));
  assert.deepEqual(P.decodeDetail(dv.buffer), { dflags: 0x7f, icao: 0x010203, cat: 0, geomAlt: 1400, selAlt: 1600,
    selHdg: 270, qnh: 10132, year: 2023, reg: 'N8868L', type: 'B38M', seen: 3, desc: 'BOEING 737 MAX 8',
    owner: 'SOUTHWEST AIRLINES CO' });

  const K = offs('ar_track');
  dv = new DataView(new ArrayBuffer(P.AR.TRACK_SIZE));
  put(dv, 0, 'AK'); dv.setUint8(2, P.AR.VER); dv.setUint8(K.kflags, P.AR.K_FOUND); dv.setInt32(K.x, 64 * 256 + 128);
  dv.setInt32(K.y, -256); dv.setInt32(K.z, 10 * 256); dv.setInt16(K.vx, 512); dv.setInt16(K.vy, -256); dv.setInt16(K.vz, 64);
  dv.setUint16(K.heading, 16384); dv.setInt8(K.bank, -12); dv.setUint8(K.age, 2); dv.setInt16(K.alt, 314);
  dv.setUint16(K.gs, 263); dv.setInt16(K.vrate, -1280); put(dv, K.cs, 'SWA692  ');
  assert.deepEqual(P.decodeTrack(dv.buffer), { kflags: 1, x: 64.5, y: -1, z: 10, vx: 2, vy: -1, vz: 0.25, heading: 0.25,
    bank: -12, age: 2, alt: 314, gs: 263, vrate: -1280, cs: 'SWA692' });

  const N = offs('ar_notice');
  dv = new DataView(new ArrayBuffer(P.AR.NOTICE_SIZE));
  put(dv, 0, 'AN'); dv.setUint8(2, P.AR.VER); dv.setUint8(N.nflags, P.AR.N_ICAO); dv.setUint16(N.id, 65535);
  put(dv, N.icao, '\xad\x47\x47'); dv.setUint8(N.secs, 15); dv.setUint8(N.kind, P.AR.NK_DOORBELL);
  dv.setUint8(N.chime, P.AR.NC_DOORBELL);
  put(dv, N.text, 'DING DONG!'.padEnd(24) + 'FRONT DOOR'.padEnd(24) + ''.padEnd(24));
  assert.deepEqual(P.decodeNotice(dv.buffer), { nflags: 1, id: 65535, icao: 0xad4747, secs: 15, kind: 2, chime: 2,
    lines: ['DING DONG!', 'FRONT DOOR', ''] });

  const L = offs('ar_log'), C = offs('ar_log_rec'), R = offs('ar_log_rare');
  dv = new DataView(new ArrayBuffer(P.AR.LOG_SIZE));
  put(dv, 0, 'AL'); dv.setUint8(2, P.AR.VER); dv.setUint8(L.month, 10); dv.setUint8(L.mday, 28); dv.setUint16(L.aircraft, 31);
  dv.setUint16(L.types, 18); dv.setUint8(L.peak_hour, 12); dv.setUint8(L.peak_n, 31); dv.setUint8(L.nrare, 1);
  dv.setUint16(L.since, 785);
  put(dv, 16 + C.cs, 'JIA5446 '); put(dv, 16 + C.type, 'CRJ9'); dv.setUint16(16 + C.value, 502);
  const ro = 16 + 16 * 3;
  put(dv, ro + R.cs, 'G26622  '); put(dv, ro + R.type, 'H60 '); dv.setUint16(ro + R.minute, 600);
  dv.setUint8(ro + R.rflags, P.AR.R_MIL);
  const log = P.decodeLog(dv.buffer);
  assert.deepEqual({ ...log, highest: 0, longest: 0 }, { lflags: 0, month: 10, mday: 28, aircraft: 31, types: 18,
    peakHour: 12, peakN: 31, since: 785, fastest: { cs: 'JIA5446', type: 'CRJ9', value: 502 }, highest: 0, longest: 0,
    rare: [{ cs: 'G26622', type: 'H60', minute: 600, rflags: 1 }] });
});

test('weather cells: 2 bits each, west first, high bits first', () => {
  const dv = new DataView(new ArrayBuffer(P.AR.WX_SIZE));
  put(dv, 0, 'AW'); dv.setUint8(2, P.AR.VER); dv.setUint16(4, 4660); dv.setUint16(6, 25);
  dv.setUint8(8, 0b01101100);                       // row 0: cells 0..3 = 1, 2, 3, 0
  dv.setUint8(8 + 7 * 25 + 6, 0b00110000);          // row 25: cell 25 = 3
  const wx = P.decodeWx(dv.buffer);
  assert.equal(wx.id, 4660);
  assert.deepEqual([...wx.levels.slice(0, 5)], [1, 2, 3, 0, 0]);
  assert.equal(wx.levels[25 * 26 + 25], 3);
});

test('video map: classes follow the header counts; terrain and strips split in two', () => {
  const dv = new DataView(new ArrayBuffer(P.AR.MAP_HDR + 12));
  put(dv, 0, 'AM'); dv.setUint8(2, P.AR.VER); dv.setUint16(4, 10); dv.setUint8(6, 1); dv.setUint8(7, 1); dv.setUint8(8, 1);
  [10, 20, 30, 40, 1, 2, 3, 4, 5, 6, 7, 8].forEach((v, i) => dv.setUint8(P.AR.MAP_HDR + i, v));
  const m = P.decodeMap(dv.buffer);
  assert.deepEqual(m.segs.map((s) => s.cls), [0, 1, 2]);
  assert.deepEqual(m.segs[0], { x1: 10, y1: 20, x2: 30, y2: 40, cls: 0 });
  assert.throws(() => P.decodeMap(dv.buffer.slice(0, P.AR.MAP_HDR + 8)), /length/);

  const T = offs('ar_terrain');
  const t = new DataView(new ArrayBuffer(P.AR.TERRAIN_SIZE));
  put(t, 0, 'AT'); t.setUint8(2, P.AR.VER); t.setUint16(T.n, 128); t.setUint16(T.cell_m, 750); t.setUint16(T.level_cm, 4687);
  t.setInt16(T.base_m, -12); t.setUint8(T.hmax, 40); t.setUint16(T.pal + 2 * 15, 0x0EEE); put(t, T.key, '36.1,-86.6,750');
  t.setUint8(P.AR.TERRAIN_HDR + 5, 33); t.setUint8(P.AR.TERRAIN_HDR + 128 * 128 + 5, 9);
  const p = P.decodeTerrain(t.buffer);
  assert.deepEqual({ cellM: p.cellM, levelCm: p.levelCm, baseM: p.baseM, hmax: p.hmax, key: p.key, pal15: p.pal[15] },
    { cellM: 750, levelCm: 4687, baseM: -12, hmax: 40, key: '36.1,-86.6,750', pal15: 0x0EEE });
  assert.equal(p.h[5], 33); assert.equal(p.c[5], 9); assert.equal(p.h.length, 16384);
  const s = P.decodeStrip(new Uint8Array(2 * 8 * 128).fill(7), 8, 128);
  assert.equal(s.hgt.length, 1024); assert.equal(s.col.length, 1024);
});

test('notice ids wrap', () => {
  assert.equal(P.newer(5, 4), true); assert.equal(P.newer(4, 4), false);
  assert.equal(P.newer(2, 65534), true); assert.equal(P.newer(65534, 2), false);
});
