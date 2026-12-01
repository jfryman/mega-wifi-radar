// The relay <-> client contract, as the web client reads it. The source of truth is src/arframe.h;
// web/test/contract.test.mjs parses that header and fails when AR or LAYOUT here drift from it.
// Everything is big-endian. Lode: lode/architecture/contract.md, lode/web/web-client.md.

export const AR = {
  VER: 9, REC_SIZE: 28, MAX_RECS: 96, HDR_SIZE: 16, FRAME_MAX: 16 + 96 * 28,
  SRC_ADSBFI: 1, SRC_ADSBLOL: 2, SRC_OPENSKY: 3,
  H_TRUNCATED: 0x01, H_UPSTREAM_ERR: 0x02, H_NOTICE: 0x04, H_WX: 0x08,
  F_GROUND: 0x01, F_EMERG: 0x02, F_STALE: 0x04, F_ALT_UNK: 0x08, F_GS_UNK: 0x10, F_TRK_UNK: 0x20, F_VR_UNK: 0x40,
  SQUAWK_NONE: 0xFFFF, CAT_NONE: 0xFF,
  FRAME_PATH: '/v1/frame', FRAME_QUERY: '?lat=%s&lon=%s&range=%u&max=%u&n=%u&w=%u&v=%u', HTTP_MISMATCH: 409,
  DETAIL_PATH: '/v1/detail', DETAIL_QUERY: '?icao=%02x%02x%02x&v=%u', DETAIL_SIZE: 96,
  D_FOUND: 0x01, D_GEOM_ALT: 0x02, D_SEL_ALT: 0x04, D_SEL_HDG: 0x08, D_QNH: 0x10, D_YEAR: 0x20, D_SEEN: 0x40,
  TERRAIN_PATH: '/v1/terrain', TERRAIN_QUERY: '?icao=%02x%02x%02x&v=%u',
  TN: 128, TERRAIN_HDR: 104, TERRAIN_SIZE: 104 + 2 * 128 * 128, LEVELS: 64, KEY_LEN: 56,
  T_FLAT: 0x01,
  TRACK_PATH: '/v1/track', TRACK_QUERY: '?icao=%02x%02x%02x&p=%s&n=%u&v=%u', TRACK_SIZE: 40,
  STRIP_PATH: '/v1/strip', STRIP_QUERY: '?p=%s&x=%d&y=%d&w=%u&h=%u&v=%u', STRIP_CELLS: 1024,
  K_FOUND: 0x01, K_GROUND: 0x02, K_EMERG: 0x04, K_ALT_UNK: 0x08, K_NOTICE: 0x10,
  NOTICE_PATH: '/v1/notice', NOTICE_QUERY: '?after=%u&v=%u', NOTICE_SIZE: 84, NOTICE_COLS: 24, NOTICE_TITLE: 22,
  N_ICAO: 0x01, N_EMERG: 0x02,
  NK_AIRCRAFT: 0, NK_INFO: 1, NK_DOORBELL: 2, NK_ALERT: 3,
  NC_NONE: 0, NC_FLYOVER: 1, NC_DOORBELL: 2, NC_SOFT: 3, NC_ALERT: 4,
  WX_PATH: '/v1/wx', WX_QUERY: '?lat=%s&lon=%s&range=%u&v=%u', WX_N: 26, WX_ROW: 7, WX_SIZE: 190,
  W_NONE: 0x01, W_OLD: 0x02,
  MAP_PATH: '/v1/map', MAP_QUERY: '?lat=%s&lon=%s&range=%u&v=%u', MAP_MAX: 160, MAP_HDR: 10,
  M_NONE: 0x01,
  LOG_PATH: '/v1/log', LOG_QUERY: '?lat=%s&lon=%s&v=%u', LOG_HDR: 16, LOG_RECS: 3, LOG_RARE: 8,
  LOG_SIZE: 16 + 16 * (3 + 8),
  L_NEW: 0x01,
  R_MIL: 0x01, R_FLAGGED: 0x02, R_TYPE: 0x04,
};

// The header's mDNS items: a browser can't do mDNS, so the web client never uses them (the server is told the
// relay's URL). Listed so the contract test knows they were left out on purpose.
export const NOT_USED = ['MDNS_SERVICE', 'MDNS_QUERY_ID', 'MDNS_SRC_PORT'];

// Field offsets, exactly the header's AR_AT(struct, field, offset) table.
export const LAYOUT = {
  ar_hdr: { magic: 0, ver: 2, count: 3, rec_size: 4, seq: 6, time: 8, range_nm: 12, source: 14, hflags: 15 },
  ar_rec: { icao: 0, flags: 3, x: 4, y: 6, alt: 8, squawk: 10, gs: 12, track: 13, vrate: 14, cat: 15, cs: 16, type: 24 },
  ar_detail: { magic: 0, ver: 2, dflags: 3, icao: 4, cat: 7, geom_alt: 8, sel_alt: 10, sel_hdg: 12, qnh: 14, year: 16,
    reg: 18, type: 26, seen: 30, desc: 32, owner: 64 },
  ar_terrain: { magic: 0, ver: 2, tflags: 3, n: 4, cell_m: 6, level_cm: 8, base_m: 10, hmax: 12, rsv: 13, pal: 14,
    key: 46, pad: 102 },
  ar_track: { magic: 0, ver: 2, kflags: 3, x: 4, y: 8, z: 12, vx: 16, vy: 18, vz: 20, heading: 22, bank: 24, age: 25,
    alt: 26, gs: 28, vrate: 30, cs: 32 },
  ar_notice: { magic: 0, ver: 2, nflags: 3, id: 4, icao: 6, secs: 9, kind: 10, chime: 11, text: 12 },
  ar_wx: { magic: 0, ver: 2, wflags: 3, id: 4, range_nm: 6, cells: 8 },
  ar_map: { magic: 0, ver: 2, mflags: 3, range_nm: 4, runways: 6, centres: 7, ticks: 8, rsv: 9 },
  ar_log: { magic: 0, ver: 2, lflags: 3, month: 4, mday: 5, aircraft: 6, types: 8, peak_hour: 10, peak_n: 11,
    nrare: 12, rsv: 13, since: 14 },
  ar_log_rec: { cs: 0, type: 8, value: 12, rsv: 14 },
  ar_log_rare: { cs: 0, type: 8, minute: 12, rflags: 14, rsv: 15 },
  ar_seg: { x1: 0, y1: 1, x2: 2, y2: 3 },
};

export class ContractError extends Error {}

const view = (buf) => (buf instanceof DataView ? buf
  : ArrayBuffer.isView(buf) ? new DataView(buf.buffer, buf.byteOffset, buf.byteLength) : new DataView(buf));

function str(dv, off, n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    const c = dv.getUint8(off + i);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trimEnd();
}

function magic(dv, want, size, exact = true) {
  if (exact ? dv.byteLength !== size : dv.byteLength < size) {
    throw new ContractError(`${want}: ${dv.byteLength} bytes, want ${size}`);
  }
  if (str(dv, 0, 2) !== want) throw new ContractError(`bad magic, want ${want}`);
  if (dv.getUint8(2) !== AR.VER) throw new ContractError(`${want}: contract v${dv.getUint8(2)}, this client is v${AR.VER}`);
}

const icao24 = (dv, off) => (dv.getUint8(off) << 16) | (dv.getUint8(off + 1) << 8) | dv.getUint8(off + 2);
export const hex6 = (icao) => icao.toString(16).padStart(6, '0');

// A traffic frame: the same checks the cart makes (magic, version, record size, exact length).
export function decodeFrame(buf) {
  const dv = view(buf), H = LAYOUT.ar_hdr, R = LAYOUT.ar_rec;
  if (dv.byteLength < AR.HDR_SIZE) throw new ContractError('frame: short');
  if (str(dv, H.magic, 2) !== 'AR') throw new ContractError('frame: bad magic');
  const ver = dv.getUint8(H.ver);
  if (ver !== AR.VER) throw new ContractError(`frame: contract v${ver}, this client is v${AR.VER}`);
  const count = dv.getUint8(H.count), recSize = dv.getUint16(H.rec_size);
  if (recSize !== AR.REC_SIZE) throw new ContractError(`frame: record size ${recSize}`);
  if (AR.HDR_SIZE + count * recSize !== dv.byteLength) throw new ContractError('frame: length mismatch');
  const recs = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = AR.HDR_SIZE + i * recSize;
    recs[i] = {
      icao: icao24(dv, o + R.icao), flags: dv.getUint8(o + R.flags),
      x: dv.getInt16(o + R.x), y: dv.getInt16(o + R.y), alt: dv.getInt16(o + R.alt),
      squawk: dv.getUint16(o + R.squawk), gs: dv.getUint8(o + R.gs), track: dv.getUint8(o + R.track),
      vrate: dv.getInt8(o + R.vrate), cat: dv.getUint8(o + R.cat),
      cs: str(dv, o + R.cs, 8), type: str(dv, o + R.type, 4),
    };
  }
  return {
    ver, count, seq: dv.getUint16(H.seq), time: dv.getUint32(H.time), range: dv.getUint16(H.range_nm),
    source: dv.getUint8(H.source), hflags: dv.getUint8(H.hflags), recs,
  };
}

export function decodeDetail(buf) {
  const dv = view(buf), D = LAYOUT.ar_detail;
  magic(dv, 'AD', AR.DETAIL_SIZE);
  return {
    dflags: dv.getUint8(D.dflags), icao: icao24(dv, D.icao), cat: dv.getUint8(D.cat),
    geomAlt: dv.getInt16(D.geom_alt), selAlt: dv.getInt16(D.sel_alt), selHdg: dv.getUint16(D.sel_hdg),
    qnh: dv.getUint16(D.qnh), year: dv.getUint16(D.year), reg: str(dv, D.reg, 8), type: str(dv, D.type, 4),
    seen: dv.getUint16(D.seen), desc: str(dv, D.desc, 32), owner: str(dv, D.owner, 32),
  };
}

// A terrain patch: header, then TN*TN height levels, then TN*TN palette indices (rows from the south).
export function decodeTerrain(buf) {
  const dv = view(buf), T = LAYOUT.ar_terrain;
  magic(dv, 'AT', AR.TERRAIN_SIZE);
  const n = dv.getUint16(T.n);
  if (n !== AR.TN) throw new ContractError(`terrain: ${n} cells a side`);
  const pal = [];
  for (let i = 0; i < 16; i++) pal.push(dv.getUint16(T.pal + 2 * i));
  const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  return {
    tflags: dv.getUint8(T.tflags), n, cellM: dv.getUint16(T.cell_m), levelCm: dv.getUint16(T.level_cm),
    baseM: dv.getInt16(T.base_m), hmax: dv.getUint8(T.hmax), pal, key: str(dv, T.key, AR.KEY_LEN),
    h: bytes.slice(AR.TERRAIN_HDR, AR.TERRAIN_HDR + n * n),
    c: bytes.slice(AR.TERRAIN_HDR + n * n, AR.TERRAIN_HDR + 2 * n * n),
  };
}

// A strip: w*h height levels, then w*h palette indices.
export function decodeStrip(buf, w, h) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.byteLength !== 2 * w * h) throw new ContractError(`strip: ${b.byteLength} bytes, want ${2 * w * h}`);
  return { w, h, hgt: b.subarray(0, w * h), col: b.subarray(w * h) };
}

export function decodeTrack(buf) {
  const dv = view(buf), K = LAYOUT.ar_track;
  magic(dv, 'AK', AR.TRACK_SIZE);
  return {
    kflags: dv.getUint8(K.kflags), x: dv.getInt32(K.x) / 256, y: dv.getInt32(K.y) / 256, z: dv.getInt32(K.z) / 256,
    vx: dv.getInt16(K.vx) / 256, vy: dv.getInt16(K.vy) / 256, vz: dv.getInt16(K.vz) / 256,
    heading: dv.getUint16(K.heading) / 65536, bank: dv.getInt8(K.bank), age: dv.getUint8(K.age),
    alt: dv.getInt16(K.alt), gs: dv.getUint16(K.gs), vrate: dv.getInt16(K.vrate), cs: str(dv, K.cs, 8),
  };
}

export function decodeNotice(buf) {
  const dv = view(buf), N = LAYOUT.ar_notice;
  magic(dv, 'AN', AR.NOTICE_SIZE);
  const lines = [];
  for (let i = 0; i < 3; i++) lines.push(str(dv, N.text + i * AR.NOTICE_COLS, AR.NOTICE_COLS));
  return {
    nflags: dv.getUint8(N.nflags), id: dv.getUint16(N.id), icao: icao24(dv, N.icao), secs: dv.getUint8(N.secs),
    kind: dv.getUint8(N.kind), chime: dv.getUint8(N.chime), lines,
  };
}

// Weather: levels[row * WX_N + col], row 0 at the north edge, col 0 at the west edge; 0..3.
export function decodeWx(buf) {
  const dv = view(buf), W = LAYOUT.ar_wx;
  magic(dv, 'AW', AR.WX_SIZE);
  const levels = new Uint8Array(AR.WX_N * AR.WX_N);
  for (let r = 0; r < AR.WX_N; r++) {
    for (let c = 0; c < AR.WX_N; c++) {
      const b = dv.getUint8(W.cells + r * AR.WX_ROW + (c >> 2));
      levels[r * AR.WX_N + c] = (b >> (6 - 2 * (c & 3))) & 3;
    }
  }
  return { wflags: dv.getUint8(W.wflags), id: dv.getUint16(W.id), range: dv.getUint16(W.range_nm), levels };
}

// A video map: segments in the scope's 208 px block (centre 104, 104; y down), in class order.
export function decodeMap(buf) {
  const dv = view(buf), M = LAYOUT.ar_map, S = LAYOUT.ar_seg;
  magic(dv, 'AM', AR.MAP_HDR, false);
  const runways = dv.getUint8(M.runways), centres = dv.getUint8(M.centres), ticks = dv.getUint8(M.ticks);
  const n = runways + centres + ticks;
  if (n > AR.MAP_MAX || dv.byteLength !== AR.MAP_HDR + 4 * n) throw new ContractError('map: length mismatch');
  const segs = [];
  for (let i = 0; i < n; i++) {
    const o = AR.MAP_HDR + 4 * i;
    segs.push({
      x1: dv.getUint8(o + S.x1), y1: dv.getUint8(o + S.y1), x2: dv.getUint8(o + S.x2), y2: dv.getUint8(o + S.y2),
      cls: i < runways ? 0 : i < runways + centres ? 1 : 2,
    });
  }
  return { mflags: dv.getUint8(M.mflags), range: dv.getUint16(M.range_nm), runways, centres, ticks, segs };
}

export function decodeLog(buf) {
  const dv = view(buf), L = LAYOUT.ar_log, C = LAYOUT.ar_log_rec, R = LAYOUT.ar_log_rare;
  magic(dv, 'AL', AR.LOG_SIZE);
  const recs = [], rare = [], nrare = Math.min(dv.getUint8(L.nrare), AR.LOG_RARE);
  for (let i = 0; i < AR.LOG_RECS; i++) {
    const o = AR.LOG_HDR + 16 * i;
    recs.push({ cs: str(dv, o + C.cs, 8), type: str(dv, o + C.type, 4), value: dv.getUint16(o + C.value) });
  }
  for (let i = 0; i < nrare; i++) {
    const o = AR.LOG_HDR + 16 * (AR.LOG_RECS + i);
    rare.push({ cs: str(dv, o + R.cs, 8), type: str(dv, o + R.type, 4), minute: dv.getUint16(o + R.minute),
      rflags: dv.getUint8(o + R.rflags) });
  }
  return {
    lflags: dv.getUint8(L.lflags), month: dv.getUint8(L.month), mday: dv.getUint8(L.mday),
    aircraft: dv.getUint16(L.aircraft), types: dv.getUint16(L.types), peakHour: dv.getUint8(L.peak_hour),
    peakN: dv.getUint8(L.peak_n), since: dv.getUint16(L.since), fastest: recs[0], highest: recs[1], longest: recs[2], rare,
  };
}

// Newer, for ids that wrap: (s16)(id - seen) > 0, as the cart and the relay compare them.
export const newer = (id, seen) => (((id - seen) << 16) >> 16) > 0;

// Request URLs: the header's printf formats, filled in. deg() prints degrees the way the cart does (4 decimals).
export const deg = (v) => v.toFixed(4);
export const url = {
  frame: (q) => `${AR.FRAME_PATH}?lat=${deg(q.lat)}&lon=${deg(q.lon)}&range=${q.range}&max=${q.max ?? AR.MAX_RECS}&n=${q.n ?? 0}&w=${q.w ?? 0}&v=${AR.VER}`,
  detail: (icao) => `${AR.DETAIL_PATH}?icao=${hex6(icao)}&v=${AR.VER}`,
  terrain: (icao) => `${AR.TERRAIN_PATH}?icao=${hex6(icao)}&v=${AR.VER}`,
  track: (icao, key, n = 0) => `${AR.TRACK_PATH}?icao=${hex6(icao)}&p=${key}&n=${n}&v=${AR.VER}`,
  strip: (key, x, y, w, h) => `${AR.STRIP_PATH}?p=${key}&x=${x}&y=${y}&w=${w}&h=${h}&v=${AR.VER}`,
  notice: (after) => `${AR.NOTICE_PATH}?after=${after}&v=${AR.VER}`,
  wx: (q) => `${AR.WX_PATH}?lat=${deg(q.lat)}&lon=${deg(q.lon)}&range=${q.range}&v=${AR.VER}`,
  map: (q) => `${AR.MAP_PATH}?lat=${deg(q.lat)}&lon=${deg(q.lon)}&range=${q.range}&v=${AR.VER}`,
  log: (q) => `${AR.LOG_PATH}?lat=${deg(q.lat)}&lon=${deg(q.lon)}&v=${AR.VER}`,
};
