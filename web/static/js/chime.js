// Notice chimes on Web Audio: the cart's tunes (src/chime.c, lode/ui/notices.md) on small FM voices like its
// YM2612 patches. Browsers start audio only after a user gesture; the kiosk's Chromium is started with
// --autoplay-policy=no-user-gesture-required (lode/web/web-client.md "Kiosk").
import { AR } from './proto.js';

const C4 = 261.63;
const hz = (semi) => C4 * 2 ** (semi / 12);

// { at seconds, length seconds, semitones above C4 }. The cart's frame counts / 60.
const GENERIC = [[0, 0.75, 12], [0.15, 0.75, 16], [0.30, 0.75, 19], [0.45, 1.0, 24]];              // C5 E5 G5 C6
// KBNA: "Music City", the cart's easter egg: E4 G4 A4, a B4 grace into C5, A4 C5, a held E5.
const KBNA = [[0, 0.3, 4], [0.16, 0.3, 7], [0.32, 0.35, 9], [0.56, 0.09, 11], [0.64, 0.35, 12], [0.92, 0.25, 9],
  [1.08, 0.3, 12], [1.28, 0.95, 16]];
const DOORBELL = [[0, 1.2, 16], [0.4, 1.5, 12]];                                                    // E5 -> C5
const SOFT = [[0, 1.0, 19]];                                                                        // one quiet G5
const ALERT = [[0, 0.16, 21], [0.18, 0.16, 16], [0.36, 0.16, 21], [0.54, 0.16, 16], [0.72, 0.16, 21], [0.90, 0.16, 16]];

// ratio: modulator / carrier frequency; index: modulation depth at the attack, in carrier frequencies.
const PATCH = {
  bell: { ratio: 3.5, index: 2.2, decay: 0.9, vol: 0.20 },
  steel: { ratio: 1, index: 3.0, decay: 0.5, vol: 0.22 },
  soft: { ratio: 3.5, index: 1.0, decay: 1.1, vol: 0.09 },
  beep: { ratio: 1, index: 0.4, decay: 4, vol: 0.16 },
};

export class Chime {
  constructor() { this.ctx = null; this.on = true; }

  // Call from a user gesture (and once at load, for a kiosk that allows autoplay).
  unlock() {
    try {
      this.ctx ??= new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch (e) { /* no audio device: stay silent */ }
  }

  note(t, len, freq, p) {
    const ac = this.ctx, car = ac.createOscillator(), mod = ac.createOscillator(), idx = ac.createGain(), amp = ac.createGain();
    car.frequency.value = freq; mod.frequency.value = freq * p.ratio;
    idx.gain.setValueAtTime(freq * p.index, t);
    idx.gain.exponentialRampToValueAtTime(Math.max(1, freq * p.index * 0.05), t + len * 0.8);
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(p.vol, t + 0.006);
    amp.gain.setTargetAtTime(0, t + 0.02, (len * p.decay) / 4);
    mod.connect(idx).connect(car.frequency);
    car.connect(amp).connect(ac.destination);
    car.start(t); mod.start(t);
    car.stop(t + len * 1.6 + 0.3); mod.stop(t + len * 1.6 + 0.3);
  }

  tune(notes, patch) {
    if (!this.on || !this.ctx || this.ctx.state !== 'running') return false;
    const t0 = this.ctx.currentTime + 0.03;
    for (const [at, len, semi] of notes) this.note(t0 + at, len, hz(semi), PATCH[patch]);
    return true;
  }

  // A notice's chime (AR_NC_*). An unknown one plays nothing, as on the cart.
  play(chime, homeIcao) {
    switch (chime) {
      case AR.NC_FLYOVER: return homeIcao === 'KBNA' ? this.tune(KBNA, 'steel') : this.tune(GENERIC, 'bell');
      case AR.NC_DOORBELL: return this.tune(DOORBELL, 'bell');
      case AR.NC_SOFT: return this.tune(SOFT, 'soft');
      case AR.NC_ALERT: return this.tune(ALERT, 'beep');
      default: return false;
    }
  }
}
