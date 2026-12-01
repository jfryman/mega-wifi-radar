# Notices (`src/notice.c`, `src/chime.c`; relay `notice.go`, `radarnotice.go`, `mqtt.go`)

When a plane passes over the owner's house, the cart shows a short notice and plays a chime. Since 0.7.0 anything
else can too: a doorbell, an info line, an alert, published as **`radar/notice` JSON v1** (user contract:
`docs/notices.md`; below: *radar/notice*). The cart also raises the same box itself for an emergency squawk
(below: *Emergency alert*). Flyovers come from the owner's `atc-mqtt` service (FR24, 500 m geofence) on
`atc/status`; the relay subscribes to both topics on one connection, composes the text and serves it
([../relay/relay.md](../relay/relay.md)). Every notice is **live only**: no cart polling, or past its time, and the
relay drops it. Without a broker the relay never has a notice, and the cart behaves as before.

```mermaid
sequenceDiagram
  participant B as MQTT atc/status
  participant R as relay
  participant C as cart
  B->>R: entering_flights[]
  R->>R: match ICAO, compose 3 x 24 chars, ring (TTL 30 s)
  C->>R: /v1/frame?...&n=<last seen> (or /v1/track in cockpit mode)
  R-->>C: hflags AR_H_NOTICE (kflags AR_K_NOTICE)
  C->>R: /v1/notice?after=<last seen>
  R-->>C: struct ar_notice (84 B), id becomes "last seen"
  C->>C: chime_notice(chime); notice box styled by kind (radar) or ticker (cockpit)
```

## Decisions (owner, 2026-11-01)
A centred box on the radar (ToeJam & Earl style; a top banner came first), a ticker in cockpit mode (pages came
first), 24-character lines composed by the relay, one generic chime plus a KBNA easter egg (no public catalogue of
airport chimes exists), FM voice, a stdlib MQTT client with atc-mqtt's variable names, `n=` + a flag instead of an
extra poll. Shipped in 0.4.0.

## Decisions (owner, 2026-12-01: the radar/notice topic)
- A generic notice path, because "a doorbell event isn't an airplane alert": one versioned JSON contract on its own
  topic (`radar/notice`, configurable), kinds `aircraft|doorbell|info|alert` (unknown → `info`), chimes
  `flyover|doorbell|soft|alert|none`. homeatc's per-output templates will feed the radar through it (a "radar"
  output), like the Vestaboards; `atc/status` stays on until then (`RELAY_ATC_NOTICES=false` turns it off).
- **Live only** (owner: "if the genesis is off, then it's fine if it misses alerts. We only send alerts when it's
  on"): the relay takes a notice only while a cart polled in the last `-notice-cart-live` (10 s) (a poll = a frame or track
  request with `n=`; other frame clients such as the Pixoo omit it and don't count, since 0.7.1), drops it at
  `ts + ttl_seconds` (default 30 s), never queues for an absent cart, never replays on reconnect, drops retained
  messages, dedupes by `dedupe_key` within the ttl, and lets at most one through per `-notice-min-gap` (5 s; the
  newest waiting one wins). The gate applies to every source: radar/notice, atc flyovers, logbook rare sightings.
- The relay never trusts the JSON: it cleans text to the box's charset and cuts it (title 22, two lines of 24),
  clamps numbers, and counts what it drops. Contract v9 adds `kind` + `chime` to `struct ar_notice` (AR_VER bump:
  an old cart and a new relay refuse each other with 409 / `RELAY VER?`, the repo's lock-step rule).

## radar/notice JSON v1 (relay `radarnotice.go`, user doc `docs/notices.md`)
```json
{"v":1,"kind":"doorbell","title":"Ding dong!","lines":["Front door"],"chime":"doorbell","seconds":20,
 "ts":1764612000,"ttl_seconds":30,"dedupe_key":"doorbell-front-1764612000",
 "aircraft":{"callsign":"SWA1234","icao":"a1b2c3","type":"B738","airline":"...","origin":"BNA","destination":"MDW",
             "altitude_ft":1800,"ground_speed_kt":160,"track":20,"lat":36.13,"lon":-86.67}}
```
- `v` must be 1. `title` ≤ `AR_NOTICE_TITLE` (22: the cart's icon + a space go in front), `lines` ≤ 2 × 24.
  Charset 0x20-0x5F (letters upper-cased, typography folded, `{}|~\`` mapped, rest `?`, whitespace squeezed).
- Defaults by kind (chime, secs): aircraft (flyover, 15), info (none, 15), doorbell (doorbell, 20), alert (alert, 20).
  `seconds` clamps 3-60; `ttl_seconds` default 30, max 300; `ts` missing = receive time, > 5 s ahead = now.
- `kind: aircraft` with an `aircraft` object and no text → `composeNotice` (the flyover's own three lines, matched
  to the scope); with text → shown as given, the object only sets `icao` (explicit, or by `source.match`).
- Unknown fields are ignored (publishers may add their own); a new `v` needs a relay that reads it.
- Counters: `GET /v1/stats` → `{"notices":{accepted, delivered (first fetch per id), dropped_stale, dropped_no_cart,
  dropped_invalid, dropped_retained, deduped, superseded}}`; each decision is logged.

## Kinds on the cart (`notice.c` `show`, contract v9 `ar_notice.kind` / `.chime`)
| kind | icon (text byte, `radar.c` `icon_tiles`) | title palette | blink | border |
|---|---|---|---|---|
| `AR_NK_AIRCRAFT` | none (title 24 wide) | PAL2 cyan (PAL3 with `AR_N_EMERG`) | 2 s | PAL1 (PAL3 with EMERG) |
| `AR_NK_INFO` | `RADAR_ICON_INFO` (i in a disc) | PAL0 white | none | PAL1 |
| `AR_NK_DOORBELL` | `RADAR_ICON_BELL` | PAL1 green | 2 s | PAL1 |
| `AR_NK_ALERT` | `RADAR_ICON_ALERT` (! in a triangle) | PAL3 red | the whole `secs` | PAL3 red |
- Icons are 3 tiles after the weather tiles (`t_icon`), drawn in colour 15 on the fill (14) like the opaque font;
  box text bytes 1..3 map to them. `radar_box_open(text, pal, frame)` takes the border palette; a colour change
  while open sets `box_redraw` (the V-Int redraws the open rectangle, then the text). RAM: +12 B static (9,906 B heap).
- A kind newer than the cart draws as info; an unknown chime plays nothing (`chime_notice`). Chimes: flyover =
  `chime_play` (generic / KBNA), doorbell = bell E5 → C5 (24 frames apart, rings ~1.5 s), soft = one quiet G5 bell
  (`softbell`, TLs +10), alert = the hi-lo. Cockpit status slot: `OVERHEAD!` / `NOTICE` / `DOORBELL!` / `ALERT!`.
- The emergency alert (`alert.c`) is `AR_NK_ALERT` + `AR_NC_ALERT` now: its headlines are ≤ 22 characters.

## Contract (v4, kind + chime since v9, [../architecture/contract.md](../architecture/contract.md))
- `n=` on `/v1/frame` and `/v1/track` = the last notice id seen (0 = none yet). The relay sets the flag when a
  live notice is newer (ids are u16 from a random start, wrap, never 0: newer means `(s16)(id - seen) > 0`).
- `/v1/notice?after=` → `struct ar_notice` (84 B): `"AN"`, ver, `nflags` (`AR_N_ICAO`, `AR_N_EMERG`), `id`, `icao[3]`,
  `secs` (15), `kind` (`AR_NK_*`), `chime` (`AR_NC_*`), `text[72]` = 3 lines of `AR_NOTICE_COLS` (24), upper-case
  ASCII. Id 0 = gone meanwhile.
- Stateless relay: what a cart has seen lives only in the cart (`feed_relay.c` `notice_seen`).

## Cart flow (`notice.c`, one notice at a time)
- `feed_fetch` / `feed_track` record the flag; `notice_check()` (after a radar poll; in cockpit mode in a strip's
  slot instead of a strip) fetches it, stores a copy, `chime_play()`. A newer notice replaces the current one.
- **Radar** (`notice_radar_tick`, every frame): pending + detail pop-up closed → `show()`: select the aircraft if
  matched (`select_it`), `radar_box_open(3 lines + hint, palettes)`. After `secs` it shrinks shut
  (`radar_box_close(FALSE)`); B does the same (`main.c` takes B before zoom); C selects the box's aircraft, removes
  the box at once (`close(TRUE)`: it'd be left on plane A under the pop-up) and opens the detail pop-up. Pending
  notices wait while the pop-up is open, up to `WAIT_SECS` (30). Cockpit entry and setup remove it at once.
- **Cockpit** (`hud_notice` in `cockpit.c`): status slot `OVERHEAD!` (amber), and a **ticker** on row 26 (the credit
  row, amber): the three lines joined (space runs squeezed, three spaces between lines) scroll in from the right and
  across once, then the credit comes back (`secs` doesn't apply: a pass takes (len + 38) × 7 / 60 s, ~10 s). The window
  plane can't scroll, so it steps a character every `TICKER_FRAMES` (7, ~8.5 a second; 5 was a bit fast on the cart) by `vtimer`: even speed at 16-22 fps, and
  the row is only redrawn when the position changes. Riding the notice's aircraft: `OVER HOME!` / `YOU ARE OVER HOME!`
  as the first line. (Owner's call, 2026-11-01: a scrolling ticker, not pages.)

```
rows 11-17, cols 1-26 (centre 14, 14), on plane A; the side panel (window) stays clear of it
 .------------------------.    rounded 2-px border, PAL1 colour 15 on opaque black (9 tiles: corners, edges, fill)
 | LOOK UP!   SWA2011     |    PAL2 (red if AR_N_EMERG), blinks PAL0 for 2 s
 | SOUTHWEST   B737       |    PAL0
 | 1,250FT 160KT          |    PAL0
 |                        |
 | C DETAILS     B DISMISS|    PAL1 ("C DETAILS" only with AR_N_ICAO)
 '------------------------'
```

## Renderer: the notice box (`radar.c`, owner's choice 2026-11-01: centred, ToeJam & Earl style)
The window plane can only cover screen edges, so the box is drawn on **plane A** (which holds only text: tags, ring
labels, compass; trail dots are on plane B). The V-Int's `box_tick()`:
- **Animation:** `box_target` (0 shut, 4 open) vs `box_cur`; one step per `BOX_FRAMES` (2): rectangles 4×3, 12×5,
  20×7, 26×7 around the centre, shut in reverse. A step writes the union of the old and new rectangles (`box_rows`:
  new cells get frame tiles, cells left behind get 0), rows 0-3 one frame and 4-6 the next (V-Int budget).
  Emulator snapshots can land between the two halves; at 60 fps it reads as growing (~⅛ s each way).
- **Text** once open: one row a frame with the opaque font (`box_text_dirty` bits); `radar_box_pal` re-colours a row.
- **Tags:** opening marks the open rectangle in `grid` (`box_occupy(1)`) and erases tags inside it (dirty → re-placed
  outside, since `grid_free` sees the cells taken). Fully shut: `box_occupy(-1)`, `draw_labels()` (the compass W/E and
  a ring label sit inside it), `req_retag`. A zoom wipes `grid` and redraws labels: the rescale path then re-occupies
  and redraws the box.
- **Sprites:** blips touching the current rectangle are skipped (high priority: they'd draw over plane A).
- The detail pop-up's window is plain on/off again (`radar_popup`); nothing else shares it.

## Chime (`chime.c`)
- `chime_play()` (main loop) picks the tune: home airport **KBNA → "Music City"** (steel-guitar patch, an original
  lick E4 G4 A4, B4 grace → C5, A4 C5, held E5, ~2 s) — an easter egg for the owner's home; every other airport →
  **generic** (FM bell, C5 E5 G5 C6 a note per 9 frames, ringing ~45). No public catalogue of airport chimes with
  notes exists (searched 2026-11-01), so there's no per-airport table. `settings.sound` = `SOUND_OFF` silences it (and the boot sound, [boot-sound.md](boot-sound.md)).
- Loads the patch on FM channels 1-4 with interrupts off; `chime_tick()` keys notes on/off by `vtimer`. It runs
  from the radar V-Int, the cockpit loop and `ui_pad()` (setup's preview: switching SOUND on plays it).
- Patches: `struct fm_patch` = FB/ALG + 4 × (DT/MUL, TL, RS/AR, D1R, D2R, D1L/RR), OP1..OP4 at register offsets
  0, 8, 4, 12. Pitch: F-number table for block 4 (A4 = 1083), block = octave.
- **Lesson (2026-11-01): the YM2612 is in the Z80's window (`$A04000`).** The 68000 must hold the Z80 bus
  (`Z80_getAndRequestBus` / `Z80_releaseBus`) around every write, or the writes vanish: the first build was silent.
  SGDK's null Z80 driver never touches the chip, so no sound driver is needed. In the V-Int, `chime_tick` only takes
  the bus when a note is due; its divisions compile to 16-bit ops (no `jsr __`).

```c
static const struct tune generic = { &bell, 4, { { 0, 45, 12 }, { 9, 45, 16 }, { 18, 45, 19 }, { 27, 60, 24 } } };
/* { start frame, length frames, semitones above C4 } */
```

## Emergency alert (`alert.c`, cart only)
The cart raises its own notice when an aircraft squawks an emergency: no relay or contract involvement.
```mermaid
flowchart LR
  I[traffic_ingest] -->|AR_F_EMERG: emerg++ to 2; clear: 0| T[(track.emerg)]
  P[poll: after notice_check] --> A[alert_check: first track with emerg == 2,<br/>60 s since the last alert]
  T --> A
  A --> C[compose ar_notice: 3 lines] --> L[notice_local] --> B[the notice box, as a flyover]
  A --> S[chime_alert: hi-lo A5 E5 x3]
  A -->|emerg = 3 until the flag clears| T
```
- **Debounce:** the flag on 2 polls in a row (`track.emerg`, in a padding byte after `trail_n`: no RAM). One alert
  per episode (3 = alerted, back to 0 when the flag clears); at most one alert a minute (`GAP_SECS`), a second
  emergency waits for the next poll after that.
- **Text** (24 cols): `SQUAWK 7700 EMERGENCY` / `SQUAWK 7600 RADIO FAIL` / `SQUAWK 7500 HIJACK` / `EMERGENCY`;
  `AAL2910   3.8 NM SE` (callsign, distance, 8-point bearing from home); `33,000FT 400KT` (`ON GROUND`, `ALT ?`).
  `nflags = AR_N_ICAO | AR_N_EMERG` (red blinking headline; C opens the aircraft's details), shown 20 s.
- **Priority:** `notice.c` marks a local notice (`local`); `notice_check()` doesn't fetch a flyover while one is
  pending or showing (the relay keeps flyovers 30 s, longer than the alert's 20 s). `notice_current()` drops a
  local notice, so cockpit mode never shows one (its HUD speaks of flyovers, and it doesn't ingest frames).
- **Tone:** `beep` patch (algorithm 7, only OP1 sounding, TL 8, feedback 4) about as loud as the chime
  (-26 dB vs -22 dB peak in MAME's mix).

## Verifying
- Emergency alert: `make sim SIM_FLAGS=-DFAKE_EMERG` makes the fake feed's third aircraft squawk 7700 from its
  second frame (a RAM copy of the frame, that build only); the box opens ~10 s after the radar starts (two
  polls), about 30 s into `scripts/sim`.
- Kinds: `make sim SIM_FLAGS=-DFAKE_NOTICE_KINDS` makes the fake notices come every 25 s in turn aircraft,
  doorbell, info, alert; in MAME (`scripts/sim out/sim.bin 44,69,94,119`) each box is open at those seconds
  (`docs/img/notice-*.png`). Sound (2026-12-01, `SIM_WAV`): flyover at ~38.5 s, doorbell E5 → C5 at ~64 s, info
  silent, alert hi-lo at ~115.5 s.
- Relay: `go test ./...` covers every gate rule (radarnotice_test.go): parse/defaults, invalid, sanitize, aircraft
  no-loss, no cart / stale / expiry, dedupe, rate + supersede, retained, router + two-topic SUBSCRIBE.
  By hand: `make mqtt-start relay-start`, a cart (or `curl .../v1/frame?...&n=0&v=9`) polling, then
  `scripts/radar-notice -k doorbell "Ding dong!" "Front door"` and `curl localhost:8080/v1/stats`.
- `make sim`: the fake feed raises a notice about the nearest airborne aircraft 20 s after the first frame, then
  every 90 s (`feed_fake.c`). `print/shots.txt` `notice | 34` is the manual's shot (the box open).
- Sound: `SIM_WAV=out/x.wav scripts/sim out/sim.bin 36` records MAME's mix. The pitch check (2026-11-01) took, at
  each scheduled onset, the spectrum after minus before and scored semitone candidates by their first 4
  harmonics, rejecting candidates with no energy at the fundamental (the bell's ×2 partial, the guitar's strong
  2nd harmonic) and skipping the subtraction for a re-struck pitch. Both tunes: every note right.
- Relay end to end: `make mqtt-start relay-start mqtt-pub`, then `curl '/v1/frame?...&n=0&v=4'` (hflags 0x04) and
  `curl '/v1/notice?after=0&v=9' | xxd`.

Related: [../relay/relay.md](../relay/relay.md), [screen-layout.md](screen-layout.md),
[detail-popup.md](detail-popup.md), [cockpit.md](cockpit.md), [config-screen.md](config-screen.md).
