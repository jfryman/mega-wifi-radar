# Notices: `radar/notice` (JSON v1)

Anything on your network can pop a notice on the cartridge: a doorbell, a "laundry done", a smoke alarm, or a
plane drawn exactly like a flyover. Publish one JSON message to the relay's MQTT topic (`radar/notice` by
default); the relay checks it, cuts it to fit, and the cartridge shows it in the notice box over the radar
(or along the cockpit view's ticker) with the kind's icon, colour and chime.

**Notices are live only.** If no cartridge is on and polling the relay right now, or the message is older than
its `ttl_seconds`, the relay drops it. Nothing is queued for a cartridge that is off, and nothing is replayed when
one comes on: a doorbell from an hour ago is not news.

```mermaid
flowchart LR
  P[publisher<br/>Home Assistant, a flight feed, a script] -- JSON v1 --> B[(MQTT broker<br/>radar/notice)]
  B --> R[relay: check, clean, cut,<br/>live-only gate]
  R -- binary notice --> C[cartridge: box + icon + chime]
```

## The message (v1)

```json
{
  "v": 1,
  "kind": "doorbell",
  "title": "Ding dong!",
  "lines": ["Front door"],
  "chime": "doorbell",
  "seconds": 20,
  "ts": 1764612000,
  "ttl_seconds": 30,
  "dedupe_key": "doorbell-front-1764612000"
}
```

| Field | Type | Required | Meaning and limits |
|---|---|---|---|
| `v` | number | **yes** | Always `1`. Any other value (or none) is dropped as invalid |
| `kind` | string | no | `aircraft`, `doorbell`, `info`, `alert`. Missing or unknown kinds show as `info` (case doesn't matter) |
| `title` | string | yes, unless `kind` is `aircraft` with an `aircraft` object | The first row. **At most 22 characters** (the cartridge puts the kind's icon and a space in front); longer is cut |
| `lines` | array of strings | no | Up to **2** rows under the title, **at most 24 characters** each; more lines are dropped, longer ones cut |
| `chime` | string | no | `flyover`, `doorbell`, `soft`, `alert`, `none`. Missing or unknown: the kind's own (below) |
| `seconds` | number | no | How long the box stays up: 3-60, rounded and clamped. Missing: the kind's own |
| `ts` | number | no | When it happened, Unix seconds (fractions allowed). Missing: when the relay received it. More than 5 s in the future (a wrong clock) counts as now |
| `ttl_seconds` | number | no | It's news for this long after `ts`: default **30**, at most 300. The relay drops it if `now − ts > ttl_seconds` |
| `dedupe_key` | string | no | A second notice with the same key within the first one's life (`ts + ttl_seconds`) is dropped. At most 128 characters |
| `aircraft` | object | no | `kind: aircraft` only (below) |

Unknown fields are ignored, so a publisher may add its own. The whole message must be valid JSON; anything the
relay can't use is dropped and counted (`dropped_invalid`).

### Characters

The box shows upper-case ASCII: space, `A-Z`, `0-9` and ``!"#$%&'()*+,-./:;<=>?@[\]^_``. The relay
upper-cases letters, folds common typography (curly quotes, dashes, `…`, accented letters: `Café` → `CAFE`),
turns `{}` into `()`, `|` into `/`, `~` into `-`, squeezes runs of white space (tabs and newlines included) to one
space, drops control characters, and shows anything else (emoji, other scripts) as `?`.

### Kinds

| `kind` | On the radar | Default chime | Default seconds |
|---|---|---|---|
| `aircraft` | The flyover look: no icon, cyan title blinking for 2 s, `C DETAILS` when the plane is on the scope | `flyover` (the KBNA easter egg at home) | 15 |
| `doorbell` | Bell icon, green title blinking for 2 s | `doorbell` (ding-dong) | 20 |
| `info` | "i" icon, white title, no blink: quiet | `none` | 15 |
| `alert` | "!" icon, **red border and red title blinking the whole time** (the emergency styling) | `alert` (the hi-lo caution tone) | 20 |

<p align="center">
<img src="img/notice-doorbell.png" width="260" alt="Doorbell notice: a bell icon, DING DONG! in green, FRONT DOOR, SOMEONE IS AT THE DOOR">
<img src="img/notice-info.png" width="260" alt="Info notice: an i icon, LAUNDRY DONE in white, THE WASHER HAS FINISHED">
<img src="img/notice-alert.png" width="260" alt="Alert notice: a ! icon, SMOKE ALARM in red in a red border, KITCHEN DETECTOR, CHECK THE HOUSE NOW">
</p>

Colours follow the radar's theme (the cyan, green, white and red text colours). In the cockpit view the status
slot reads `OVERHEAD!`, `DOORBELL!`, `NOTICE` or `ALERT!` and the rows scroll along the ticker. **B** closes the
box. Setup's **SOUND** row OFF silences every chime.

### Aircraft

`kind: aircraft` can carry the plane instead of (or as well as) text:

```json
{"v": 1, "kind": "aircraft", "ts": 1764612000, "dedupe_key": "flyover-550e8400",
 "aircraft": {"callsign": "SWA1234", "icao": "a1b2c3", "type": "B738", "airline": "Southwest Airlines",
              "origin": "BNA", "destination": "MDW", "altitude_ft": 1800, "ground_speed_kt": 160,
              "track": 20, "lat": 36.1301, "lon": -86.6750}}
```

| Field | Meaning |
|---|---|
| `callsign` | The ADS-B callsign (`SWA1234`, not `WN1234`) |
| `icao` | The 24-bit address as 6 hex digits: the surest way to find the plane on the scope (C opens its details) |
| `type`, `airline`, `origin`, `destination` | As in [flyover.md](flyover.md) (`aircraft_type`, `airline`, `origin`, `destination`) |
| `altitude_ft`, `ground_speed_kt`, `track`, `lat`, `lon` | As `altitude_feet`, `ground_speed_knots`, `heading`, `latitude`, `longitude` there |

With **no `title` and no `lines`**, the relay writes the three rows exactly as it writes a flyover (`LOOK UP!
SWA1234` / `SOUTHWEST   B738` / `BNA > MDW 1,800FT 160KT`, `MAYDAY!` when the plane squawks an emergency), so a
publisher moving flyovers to this topic loses nothing. With a title, the title and lines are shown as given, and
the aircraft object only finds the plane for `C DETAILS`. Without `icao`, the plane is matched by callsign, else
by position (as for flyovers).

## Delivery rules

The relay passes every notice, from any source (this topic, `atc/status` flyovers, the logbook's rare
sightings), through one gate:

1. **Retained messages are dropped** (`dropped_retained`): a message the broker kept and hands over when the
   relay (re)subscribes is old by definition. Publish with retain off. (A retained publish that reaches a relay
   already subscribed arrives as a live message and is treated as one: that's MQTT.)
2. **Stale** (`dropped_stale`): `now − ts > ttl_seconds`.
3. **No cartridge** (`dropped_no_cart`): no cartridge has asked the relay for a radar frame or a cockpit track in
   the last 10 s (`RELAY_NOTICE_CART_LIVE`). The radar polls every sweep (about 4 s), the cockpit view every 2 s.
4. **Duplicate** (`deduped`): its `dedupe_key` was seen within that notice's life.
5. **Rate**: at most one notice every 5 s (`RELAY_NOTICE_MIN_GAP`). One arriving sooner waits for the gap; a newer
   one replaces it (`superseded`), and it's dropped as stale if its life runs out first.

A notice that passes waits until its `ts + ttl_seconds` for the cartridge to fetch it (at its next poll), then
disappears. A cartridge switched on later never sees it.

## Relay settings

| Variable | Flag | Default | |
|---|---|---|---|
| `RADAR_NOTICE_TOPIC` | `-notice-topic` | `radar/notice` | The topic to read; `off` (or the flag set empty) turns it off. MQTT wildcards work |
| `RELAY_ATC_NOTICES` | `-atc-notices` | `true` | Also read atc-mqtt flyovers on `MQTT_TOPIC` (`atc/status`); `false` once flyovers come through `radar/notice` |
| `RELAY_NOTICE_CART_LIVE` | `-notice-cart-live` | `10s` | A cartridge counts as on if it polled this recently (a frame or track request with `n=`; other clients leave `n=` out) |
| `RELAY_NOTICE_MIN_GAP` | `-notice-min-gap` | `5s` | At most one notice per this |

The broker settings (`MQTT_BROKER_HOST`, `MQTT_USERNAME`, `MQTT_PASSWORD`...) are shared with flyovers
([flyover.md](flyover.md#configure-the-relay)); both topics share one connection. The user needs read access to
`radar/notice`: if the broker refuses it, the relay logs `broker refused the subscription to "radar/notice"` and
carries on with `atc/status`.

**Counters:** `GET /v1/stats` on the relay returns `{"notices": {"accepted": ..., "delivered": ...,
"dropped_stale": ..., "dropped_no_cart": ..., "dropped_invalid": ..., "dropped_retained": ..., "deduped": ...,
"superseded": ...}}` since it started (`delivered` = fetched by a cartridge). Every decision is also logged:

```
radar notice 41207 (kind 2, chime 2, accepted): DING DONG!              |FRONT DOOR              |
radar notice 0 (kind 1, chime 0, dropped: no cart polling): LAUNDRY DONE ...
radar notice: radar/notice: dropped: v=2: this relay reads v=1
```

## Publishing one

`scripts/radar-notice` builds the JSON and publishes it (with `mosquitto_pub`, or the Mosquitto image if that
isn't installed):

```sh
export MQTT_BROKER_HOST=broker.example.lan MQTT_USERNAME=radar MQTT_PASSWORD=change-me
scripts/radar-notice -k doorbell --key front-door "Ding dong!" "Front door"
scripts/radar-notice -k alert -s 30 "Smoke alarm" "Kitchen"
scripts/radar-notice --print -k info "Laundry done" "The washer has finished"   # just print the JSON
```

Or by hand: `mosquitto_pub -h broker.example.lan -t radar/notice -q 1 -m '{"v":1,"kind":"info","title":"Hello"}'`.

### Home Assistant: a doorbell

An automation with the MQTT integration's `mqtt.publish` action (Home Assistant's own broker works). Replace
the trigger's entity with your doorbell's:

```yaml
alias: Doorbell on the radar
triggers:
  - trigger: state
    entity_id: binary_sensor.front_door_doorbell
    to: "on"
actions:
  - action: mqtt.publish
    data:
      topic: radar/notice
      qos: 1
      retain: false
      payload: >-
        {{ {"v": 1, "kind": "doorbell", "title": "Ding dong!",
            "lines": ["Front door"],
            "ts": as_timestamp(now()) | int, "ttl_seconds": 30,
            "dedupe_key": "doorbell-" ~ (as_timestamp(now()) | int // 30)} | to_json }}
```

`to_json` escapes the strings; the `dedupe_key` bucket keeps a doorbell pressed five times in a row to one notice
per 30 s. The same pattern works for any sensor: a washer's power dropping (`kind: info`), a smoke or leak
detector (`kind: alert`).

## Versioning

`v` is this message format's version. A relay only reads the versions it knows and drops the rest, so a
publisher can move to a future `v: 2` only once the relay does. Within v1, new optional fields may be added;
existing ones keep their meaning. (The relay ↔ cartridge binary contract is versioned separately, see
[relay.md](relay.md): a relay and a cartridge from different releases refuse to talk and say so on screen.)

Related: [flyover.md](flyover.md) (the atc-mqtt flyover feed), [relay.md](relay.md) (all relay settings and
its HTTP API), [usage.md](usage.md) (the notice box on screen).
