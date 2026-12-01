// The client's logic that mirrors the cart: track table and sweep hand-off, list orders, tag text, the
// emergency alert, ambient (kiosk) mode, the quality governor, the cockpit camera and terrain buffer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AR } from '../static/js/proto.js';
import * as T from '../static/js/traffic.js';
import * as A from '../static/js/ambient.js';
import { Governor, initialLevel, LEVELS, FLOOR_SCALE } from '../static/js/quality.js';
import { Camera, TerrainBuffer, fromHome, STRIP } from '../static/js/camera.js';

const rec = (icao, o = {}) => ({ icao, flags: 0, x: 0, y: 320, alt: 400, squawk: 0x1200, gs: 100, track: 0, vrate: 0,
  cat: 3, cs: `CS${icao}`, type: 'B738', ...o });
const frame = (...recs) => ({ recs });

test('a position shows when the sweep crosses its bearing; trails keep five', () => {
  const t = new T.Traffic();
  t.ingest(frame(rec(1, { x: 320, y: 0 })));                 // due east: bearing 0.25
  t.sweep(0, 0.01, 0);                                       // a new aircraft shows at once
  assert.equal(t.get(1).cur.x, 320);
  t.ingest(frame(rec(1, { x: 330, y: 0 })));
  assert.equal(t.sweep(0.01, 0.2, 1).length, 0, 'not crossed yet');
  assert.equal(t.get(1).cur.x, 320);
  assert.equal(t.sweep(0.2, 0.3, 2).length, 1);
  assert.equal(t.get(1).cur.x, 330);
  assert.deepEqual(t.get(1).trail, [{ x: 320, y: 0 }]);
  for (let i = 0; i < 8; i++) { t.ingest(frame(rec(1, { x: 340 + i, y: 0 }))); t.sweep(0.2, 0.3, 3 + i); }
  assert.equal(t.get(1).trail.length, T.TRAIL_N);
  assert.equal(t.get(1).trail[0].x, 346);
});

test('the sweep wraps past north; an aircraft missing from two polls is dropped as the sweep passes', () => {
  const t = new T.Traffic();
  t.ingest(frame(rec(1, { x: -1, y: 320 }), rec(2, { x: 320, y: 0 })));        // 1: just west of north
  t.sweep(0, 0.001, 0);
  t.ingest(frame(rec(1, { x: 1, y: 320 }), rec(2, { x: 320, y: 0 })));         // 1: just east of north
  assert.equal(t.sweep(0.99, 0.01, 1).length, 1);
  assert.equal(t.get(1).cur.x, 1);
  t.ingest(frame(rec(1)));
  assert.ok(t.get(2), 'one missed poll: still there');
  t.ingest(frame(rec(1)));
  assert.equal(t.get(2), null, 'two: dropped from the list');
  assert.equal(t.count, 1);
  assert.ok(t.tracks.has(2), 'still drawn until the sweep reaches it');
  t.sweep(0.2, 0.3, 2);
  assert.ok(!t.tracks.has(2));
});

test('list orders: emergencies first, ground lowest, unknown altitude last', () => {
  const t = new T.Traffic();
  t.ingest(frame(
    rec(1, { cs: 'DAL1', x: 0, y: 64, alt: 1200 }),
    rec(2, { cs: 'AAL2', x: 0, y: 128, alt: 0, flags: AR.F_GROUND }),
    rec(3, { cs: 'SWA3', x: 0, y: 192, alt: 0, flags: AR.F_ALT_UNK }),
    rec(4, { cs: 'UAL4', x: 0, y: 256, alt: 200 }),
    rec(5, { cs: 'ZZZ5', x: 0, y: 640, alt: 800, flags: AR.F_EMERG }),
  ));
  const names = (o) => t.list(o).map((x) => x.next.cs).join(' ');
  assert.equal(names('NEAREST'), 'ZZZ5 DAL1 AAL2 SWA3 UAL4');
  assert.equal(names('LOWEST'), 'ZZZ5 AAL2 UAL4 DAL1 SWA3');
  assert.equal(names('HIGHEST'), 'ZZZ5 DAL1 UAL4 AAL2 SWA3');
  assert.equal(names('A-Z'), 'ZZZ5 AAL2 DAL1 SWA3 UAL4');
  assert.equal(names('LOGBOOK'), names('NEAREST'));
});

test('tag and panel text match the cart', () => {
  assert.deepEqual(T.tagLines(rec(1, { cs: 'SWA271', alt: 64, gs: 87 })), ['SWA271', '016 174']);
  assert.deepEqual(T.tagLines(rec(1, { cs: 'N1', flags: AR.F_GROUND, gs: 4 })), ['N1', 'GND  08']);
  assert.deepEqual(T.tagLines(rec(1, { cs: 'N1', flags: AR.F_ALT_UNK | AR.F_GS_UNK })), ['N1', '---  00']);
  assert.equal(T.band(rec(1, { alt: 399 })), 'low');
  assert.equal(T.band(rec(1, { alt: 400 })), 'mid');
  assert.equal(T.band(rec(1, { alt: 720 })), 'high');
  assert.equal(T.band(rec(1, { alt: 900, flags: AR.F_EMERG })), 'emerg');
  assert.equal(T.listDist(rec(1, { x: 0, y: 16 })), '0.5');
  assert.equal(T.listDist(rec(1, { x: 0, y: 448 })), ' 14');
  assert.equal(T.thousands(-1280), '-1,280'); assert.equal(T.thousands(33000), '33,000');
  assert.equal(T.category(0x03), 'A3 LARGE'); assert.equal(T.category(0x11), 'B1 GLIDER'); assert.equal(T.category(0xFF), '--');
  assert.equal(T.squawk(0x7700), '7700 EMERGENCY'); assert.equal(T.squawk(0x1234), '1234'); assert.equal(T.squawk(0xFFFF), '--');
  assert.equal(T.trackDeg(rec(1, { track: 64 })), '090');
  assert.equal(T.bearing(0, 10), 0); assert.equal(T.bearing(10, 0), 0.25); assert.equal(T.bearing(-10, 0), 0.75);
});

test('emergency alert: two polls in a row, once per episode, one a minute', () => {
  const t = new T.Traffic(), w = new T.EmergencyWatch();
  const e = rec(7, { cs: 'AAL2910', x: 86, y: -86, alt: 1320, gs: 200, squawk: 0x7700, flags: AR.F_EMERG });
  t.ingest(frame(e));
  assert.equal(w.check(t, 0), null, 'one poll is not enough');
  t.ingest(frame(e));
  assert.equal(w.check(t, 5).icao, 7);
  t.ingest(frame(e));
  assert.equal(w.check(t, 100), null, 'once per episode');
  assert.deepEqual(T.emergencyNotice(e).lines, ['SQUAWK 7700 EMERGENCY', 'AAL2910   3.8 NM SE', '33,000FT 400KT']);
  const n = T.emergencyNotice(rec(1, { squawk: 0x7600, flags: AR.F_EMERG | AR.F_GROUND | AR.F_GS_UNK }));
  assert.deepEqual([n.lines[0], n.lines[2], n.kind, n.chime], ['SQUAWK 7600 RADIO FAIL', 'ON GROUND', AR.NK_ALERT, AR.NC_ALERT]);
  for (const l of n.lines) assert.ok(l.length <= AR.NOTICE_COLS);
});

test('ambient picks: emergencies, then low and near, then nearest; never the last ride if another qualifies', () => {
  const near = rec(1, { x: 0, y: 100, alt: 200 }), nearLow = rec(2, { x: 0, y: 300, alt: 80 });
  const far = rec(3, { x: 0, y: 900, alt: 80 }), emerg = rec(4, { x: 0, y: 2000, alt: 1400, flags: AR.F_EMERG });
  const ground = rec(5, { x: 0, y: 10, flags: AR.F_GROUND }), stale = rec(6, { x: 0, y: 10, flags: AR.F_STALE });
  assert.equal(A.pick([near, nearLow, far, ground, stale], null).icao, 2);
  assert.equal(A.pick([near, nearLow, far, emerg], null).icao, 4);
  assert.equal(A.pick([near, nearLow], 2).icao, 1);
  assert.equal(A.pick([nearLow], 2).icao, 2, 'only the last ride is left');
  assert.equal(A.pick([ground, stale], null), null);
  assert.equal(A.pick([far, rec(8, { x: 0, y: 700, alt: 1400 })], null).icao, 8);
});

test('ambient tour: idle -> details -> ride -> radar -> next; an input ends it and is swallowed', () => {
  const recs = [rec(1, { x: 0, y: 100, alt: 200 }), rec(2, { x: 0, y: 200, alt: 300 })];
  const a = new A.Ambient(60, 0);
  assert.equal(a.tick(59, recs), null);
  assert.deepEqual(a.tick(60, recs), { act: 'panel' });
  assert.deepEqual(a.tick(60.1, recs), { act: 'details', icao: 1 });
  assert.equal(a.tick(65, recs), null);
  assert.deepEqual(a.tick(60.1 + A.DETAILS_SECS, recs), { act: 'cockpit', icao: 1, secs: A.RIDE_SECS });
  a.rideEnded(150, false);
  assert.equal(a.state, 'radar');
  assert.equal(a.tick(150 + A.RADAR_SECS - 1, recs), null);
  assert.deepEqual(a.tick(150 + A.RADAR_SECS, recs), { act: 'details', icao: 2 }, 'not the last ride again');
  assert.equal(a.input(220), true, 'swallowed');
  assert.equal(a.active, false);
  assert.equal(a.input(221), false, 'the next input is the user\'s');
  assert.equal(a.tick(250, recs), null);
  assert.deepEqual(a.tick(281, recs), { act: 'panel' });

  const empty = new A.Ambient(0, 0);
  empty.tick(0, []);
  assert.equal(empty.tick(1, []), null);
  assert.equal(empty.next, 1 + A.RETRY_SECS, 'nothing to pick: look again');
  const ride = new A.Ambient(0, 0);
  ride.tick(0, recs); ride.tick(0, recs); ride.tick(A.DETAILS_SECS, recs);
  ride.rideEnded(20, true);
  assert.equal(ride.state, 'off', 'a button during the ride hands control back');
  const off = new A.Ambient(null, 0);
  assert.equal(off.tick(1e6, recs), null);
});

test('quality governor: drops after three slow seconds, never by itself back up, floors the scale', () => {
  const g = new Governor(2, true);
  const run = (fps, secs) => { let ch = 0; for (let i = 0; i < fps * secs; i++) ch += g.frame(1 / fps) ? 1 : 0; return ch; };
  assert.equal(run(60, 10), 0); assert.equal(g.level, 2);
  assert.equal(run(30, 2.5), 0, 'not yet');
  run(60, 5);
  assert.equal(run(30, 4), 1); assert.equal(g.level, 1);
  assert.equal(run(60, 30), 0); assert.equal(g.level, 1, 'stays down');
  run(20, 6); assert.equal(g.level, 0); assert.equal(g.q.fps, 30); assert.equal(g.q.scale, LEVELS[0].scale);
  assert.equal(run(28, 10), 0, 'near its cap is fine');
  run(12, 8); assert.equal(g.q.scale, FLOOR_SCALE);
  assert.equal(run(5, 20), 0, 'nothing left to drop');
  g.frame(30); assert.equal(g.frames, 0, 'a stall (hidden tab) is ignored');
  const pinned = new Governor(2, false);
  for (let i = 0; i < 400; i++) pinned.frame(0.1);
  assert.equal(pinned.level, 2);
  assert.equal(initialLevel({ renderer: 'ANGLE (Google, Vulkan 1.3 (SwiftShader Device))' }), 0);
  assert.equal(initialLevel({ renderer: 'V3D 4.2', cores: 4 }), 1);
  assert.equal(initialLevel({ renderer: 'NVIDIA GeForce', cores: 16, memory: 8 }), 2);
});

const fix = (o = {}) => ({ kflags: AR.K_FOUND, x: 64, y: 64, z: 40, vx: 0, vy: 1, vz: 0, heading: 0, bank: 0, age: 0,
  alt: 400, gs: 250, vrate: 0, cs: 'TEST', ...o });
const flat = () => 0;

test('camera: flies on the fix\'s velocity, blends a new fix in, snaps a big error', () => {
  const c = new Camera(); c.setScale(750, 46.875);
  c.fix(fix({ age: 2 }), 0);
  assert.equal(c.y, 66, 'placed where the aircraft is now, not where the fix was');
  for (let i = 0; i < 120; i++) c.step(1 / 60, flat);
  assert.ok(Math.abs(c.y - 68) < 1e-6);
  c.fix(fix({ y: 68.6, x: 64.3 }), 2);                     // the aircraft is 0.6 ahead, 0.3 right of the camera
  c.step(1 / 60, flat);
  assert.ok(c.y - 68 < 0.05, 'no jump');
  for (let i = 0; i < 89; i++) c.step(1 / 60, flat);
  assert.ok(Math.abs(c.y - (68.6 + 1.5)) < 1e-6 && Math.abs(c.x - 64.3) < 1e-6, 'the error is gone after 1.5 s');
  c.fix(fix({ x: 200, y: 200 }), 4);
  assert.equal(c.x, 200);
  c.fix({ ...fix({ x: 0 }), kflags: 0 }, 5);
  assert.equal(c.x, 200, 'a record without AR_K_FOUND is no fix');
  assert.equal(c.lost(10), false); assert.equal(c.lost(25), true);
});

test('camera: bank is rate limited, heading keeps turning, the ground holds the eye up', () => {
  const c = new Camera(); c.setScale(60, 3.75);
  c.fix(fix({ z: 100 }), 0);
  c.fix(fix({ y: 66, z: 100, bank: 30, heading: 0.01 }), 2);
  c.step(1, flat);
  assert.ok(Math.abs(c.bank - 15) < 1e-9, '15 degrees a second');
  assert.ok(c.heading > 0.009 && c.heading < 0.02, 'eased to the fix, still turning at its rate');
  const d = new Camera(); d.setScale(60, 3.75);
  d.fix(fix({ z: 1, vz: -5 }), 0);
  d.step(1, () => 10);
  assert.ok(Math.abs(d.z - (10 + 60 / 3 / 3.75)) < 1e-9, 'a third of a cell above the ground');
  assert.ok(Math.abs(d.agl(() => 10) - 20) < 1e-9);
});

test('camera: on the ground it slows between fixes and never goes backwards', () => {
  const c = new Camera(); c.setScale(60, 3.75);
  const g = (o) => fix({ kflags: AR.K_FOUND | AR.K_GROUND, z: 0, vy: 1.2, ...o });   // 72 m/s
  c.fix(g({}), 0);
  for (let i = 0; i < 600; i++) c.step(1 / 60, flat);
  assert.ok(c.vy < 0.5 && c.vy * 60 >= 7.9, 'decays toward taxi speed, not below');
  const y = c.y;
  c.fix(g({ y: y - 1, age: 1, vy: 0 }), 10);               // a stale fix 60 m behind
  assert.equal(c.brake, true);
  for (let i = 0; i < 120; i++) { const before = c.y; c.step(1 / 60, flat); assert.ok(c.y >= before); }
  assert.ok(c.vy * 60 < 1, 'braked');
});

test('camera: when a patch no longer suits the height', () => {
  const c = new Camera();
  c.setScale(750, 46.875);                                  // picked for 3,750 m
  assert.equal(c.needsNewPatch(3000), false);
  assert.equal(c.needsNewPatch(1800), true, 'halved');
  assert.equal(c.needsNewPatch(7600), true, 'doubled');
  c.setScale(60, 3.75);
  assert.equal(c.needsNewPatch(20), false, 'approach scale is kept to the runway');
  assert.equal(c.needsNewPatch(900), true, 'until the climb-out');
  c.setScale(3000, 187.5);
  assert.equal(c.needsNewPatch(40000), false, 'the biggest cell there is');
  c.setScale(100, 6.25);
  assert.equal(c.needsNewPatch(300), false); assert.equal(c.needsNewPatch(200), true);
});

test('terrain buffer: strips stream into the wrapping maps ahead of the camera', () => {
  const b = new TerrainBuffer();
  const h = new Uint8Array(16384), col = new Uint8Array(16384);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) { h[y * 128 + x] = x; col[y * 128 + x] = 4 + (y & 7); }
  b.load({ h, c: col, levelCm: 4687, cellM: 750 });
  assert.equal(b.level(5.9, 7.2), 5);
  assert.equal(b.want(64, 64), null); assert.equal(b.want(71.9, 64), null);
  const east = b.want(72, 66);
  assert.deepEqual(east, { x: 128, y: 0, w: STRIP, h: 128, dx: STRIP, dy: 0 });
  const strip = { hgt: new Uint8Array(1024).fill(63), col: new Uint8Array(1024).fill(15) };
  strip.hgt[3 * 8 + 2] = 9;                                 // cell (130, 3)
  assert.equal(b.spread(east, strip), true);
  assert.deepEqual([b.wx, b.wy], [8, 0]);
  assert.equal(b.level(130, 3), 9); assert.equal(b.level(2, 3), 9, 'it overwrote the cells furthest behind');
  assert.equal(b.level(8, 0), 8, 'the rest is untouched');
  assert.equal(b.spread(east, strip), false, 'a strip for a window that has moved on is dropped');
  assert.deepEqual(b.want(72, 50), { x: 8, y: -8, w: 128, h: STRIP, dx: 0, dy: -STRIP }, 'south, with negative cells');
  assert.deepEqual(b.want(60, 64), { x: 0, y: 0, w: STRIP, h: 128, dx: -STRIP, dy: 0 });
});

test('from home: bearing and distance from the patch key', () => {
  const home = { lat: 36.1245, lon: -86.6782 };
  const at = fromHome('36.12450,-86.67820,750,4687,100,300', 750, 64, 64, home);
  assert.ok(at.nm < 0.01);
  const north = fromHome('36.12450,-86.67820,750,4687,100,300', 1852, 64, 74, home);
  assert.ok(Math.abs(north.nm - 10) < 0.01 && north.brg === 0);
  const east = fromHome('36.12450,-86.67820,750,4687,100,300', 1852, 69, 64, home);
  assert.ok(Math.abs(east.nm - 5) < 0.01 && Math.abs(east.brg - 0.25) < 1e-9);
  assert.equal(fromHome('garbage', 750, 0, 0, home), null);
});
