// Ambient mode, the cart's (src/ambient.c, lode/ui/ambient.md): left alone, the radar tours flights by itself.
// It picks one, shows its details, rides along in the cockpit, comes back, waits, picks another. Any input hands
// control back, and that input does nothing else. Kiosk mode is this with no wait (lode/web/web-client.md).
// Pure state machine: main.js acts on what tick() returns.
import { AR } from './proto.js';

export const RADAR_SECS = 60;       // on the radar between rides (the first ride starts at once)
export const DETAILS_SECS = 8;      // the detail pop-up before the ride
export const RIDE_SECS = 75;        // the cockpit ride
export const RETRY_SECS = 10;       // nothing to pick: look again
export const KIOSK_IDLE_SECS = 5;   // kiosk mode: how soon after an input the tour starts again
const NEAR = 10 * 32;               // 10 nm in frame units

// Higher is better; -1 = not a candidate. Emergencies first (nearest), then low traffic near home (the lower
// the better: terrain close up), then the nearest. Ground, stale and unknown-altitude traffic make poor rides.
export function score(r) {
  if (r.flags & (AR.F_GROUND | AR.F_STALE | AR.F_ALT_UNK)) return -1;
  const d = Math.trunc(Math.hypot(r.x, r.y));
  if (r.flags & AR.F_EMERG) return 0x30000 - d;
  if (d < NEAR) return 0x20000 - Math.max(0, r.alt);
  return 0x10000 - d;
}

// The best candidate; the aircraft of the last ride only if nothing else qualifies.
export function pick(recs, last) {
  let best = null, bs = -1, again = null;
  for (const r of recs) {
    const s = score(r);
    if (s < 0) continue;
    if (r.icao === last) again = r;
    else if (s > bs) { bs = s; best = r; }
  }
  return best || again;
}

export class Ambient {
  // idleSecs: seconds without input before a tour starts; null = off.
  constructor(idleSecs = null, now = 0) {
    this.idleSecs = idleSecs;
    this.state = 'off';
    this.idleSince = now;
    this.next = 0;              // when the current state ends
    this.icao = null;           // the flight being shown
    this.last = null;           // the last ride
  }

  get active() { return this.state !== 'off'; }
  setIdle(idleSecs, now) { this.idleSecs = idleSecs; this.idleSince = now; }

  // An input happened. True: it ended the tour and must do nothing else (the caller closes what the tour opened).
  input(now) {
    this.idleSince = now;
    if (this.state === 'off') return false;
    this.state = 'off';
    return true;
  }

  // Call every frame on the radar (not during a ride). recs: the live traffic's newest records.
  // Returns null, or { act: 'panel' | 'details' | 'cockpit' | 'stop', icao }.
  tick(now, recs) {
    if (this.idleSecs === null) {
      if (this.state === 'off') return null;
      this.state = 'off';
      return { act: 'stop' };
    }
    switch (this.state) {
      case 'off':
        if (now - this.idleSince < this.idleSecs) return null;
        this.state = 'radar';
        this.next = now;                    // the first ride: at once
        return { act: 'panel' };
      case 'radar': {
        if (now < this.next) return null;
        const r = pick(recs, this.last);
        if (!r) { this.next = now + RETRY_SECS; return null; }
        this.icao = r.icao;
        this.state = 'details';
        this.next = now + DETAILS_SECS;
        return { act: 'details', icao: r.icao };
      }
      case 'details':
        if (now < this.next) return null;
        this.state = 'ride';
        this.last = this.icao;
        return { act: 'cockpit', icao: this.icao, secs: RIDE_SECS };
      default:
        return null;
    }
  }

  // The ride is over: by its time or a failure (byUser false: carry on with the tour), or by an input.
  rideEnded(now, byUser) {
    if (byUser) { this.state = 'off'; this.idleSince = now; return; }
    if (this.state !== 'ride') return;
    this.state = 'radar';
    this.next = now + RADAR_SECS;
  }
}
