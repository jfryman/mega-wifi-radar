# Web client (web/)

The cartridge re-imagined for a browser: same relay, same binary contract, same screens, rendered with WebGL 2.
Runs on a desktop and on the office kiosk (Raspberry Pi 4, Chromium, 1080p TV). Deployed in the ox cluster as
`mwradar-web` (infra/argocd-ox), image `ghcr.io/jfryman/mega-wifi-radar-web` built by the `web` job in
`.github/workflows/build.yml` (`edge` from main, semver + `latest` on v* tags, `pr-N` built but not pushed).

## Server (web/main.go)
- Small Go server (stdlib plus OpenTelemetry for the traces, its own module in `go.work`): serves the client (embedded, `WEB_STATIC=dir` serves a
  working tree instead), `/config.json` (version, home), `/healthz`, and reverse-proxies the cart's read-only relay
  routes (`/v1/frame detail terrain track strip notice wx map log`) to `RELAY_URL`. Nothing else of the relay is
  reachable (no `/v1/stats`, no MQTT side). No auth: LAN-only, like other `*.app.frykin.com` apps.
- One home by default: `HOME_ICAO/HOME_LAT/HOME_LON` (KBNA). Requests that carry a home (`frame wx map log`) must
  match it to 4 decimals, or 403, because every home the relay sees becomes a logbook home for 30 days
  (lode/relay/logbook.md). `WEB_ANY_HOME=true` lifts that: dev relays only.
- The release (`git describe`, `-X main.version`) is the cache validator: a kiosk that reloads picks up a new image.
- Traces (`web/tracing.go`, off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set; the standard `OTEL_*` settings apply): one span per
  request whose caller's `traceparent` asks for it, one for the request passed on to the relay. They hold method, route pattern
  (`GET /v1/frame`), status and the relay's host; never the path as asked, the query (it carries the home's position), a header or an
  error's text (`tracing_test.go`). A collector that is gone changes nothing but one log line in ten minutes. The binary grows from 7 to 15 MB.
- Distroless static image, multi-arch (amd64, arm64), cross-compiled on the build host.

## Contract
- `static/js/proto.js` mirrors `src/arframe.h` (paths, queries, sizes, flags) and decodes the binary replies.
  `test/contract.test.mjs` parses `src/arframe.h` and fails on any drift, like `relay/contract_test.go`;
  `test/themes.test.mjs` does the same for `src/theme.c`. A contract change (`AR_VER` bump) therefore breaks the
  web tests until proto.js follows: web and cart ship from the same tag.
- The web client polls `/v1/frame` and `/v1/track` with `n=` like the cart, so the relay counts an open page as a
  cart polling: notices go through while a browser (e.g. the kiosk) has the page open, even with the Genesis off.
  That is intended (the page shows notices and chimes); the Pixoo screen still doesn't send `n=`.

## Screens
Parity with the cart (each mirrors the cart's lode page): radar scope + side panel with the four list orders and
the LOGBOOK tab/page (ui/traffic-list.md, ui/logbook.md), detail pop-up (ui/detail-popup.md), notices with the
radar box, cockpit ticker and FM-style chimes incl. the KBNA egg (ui/notices.md), cockpit view (ui/cockpit.md),
ambient tours (ui/ambient.md), weather overlay and video map (ui/weather.md, ui/video-maps.md), setup screen.
Keys follow the pad: ←→ zoom, ↑↓ select, A/B tabs, ENTER/C details, Y cockpit, ESC/B back, X theme, Z weather,
S setup, F full screen; mouse: click selects, double-click details, wheel zooms.

## Radar
`radar.js`: one fragment shader draws the phosphor disc (rings, sweep + afterglow, weather); the video map as
anti-aliased lines; blips and trails as instanced sprites lit as the sweep passes; tags on a 2D canvas above.
One relay poll per sweep rotation, like the cart.

## Cockpit
`cockpit.js` + `camera.js`: the cart's data exactly (terrain patch, a track every 2 s, strips as it moves) in the
same wrapping 128 x 128 buffer, drawn as a lit 3D height field with fog, banking sky, stars and city lights.

## Rendering
`gl.js` (programs, targets), post chain (bloom + CRT) on HIGH only. Needs WebGL 2; without it the page says so.

## Quality
`quality.js`: levels LOW (0.5 scale, 30 fps, no post), MEDIUM, HIGH. Start: software GL → LOW, small ARM → MEDIUM,
else HIGH; it only ever steps down when frames miss (stepping up oscillates under vsync). `?quality=` pins it.

## Settings and URL parameters
The setup screen's settings live in localStorage; URL parameters override and lock them, so a kiosk playlist
entry configures the page without storage: `kiosk`, `icao`, `lat`+`lon`, `theme`, `range`, `tags` (ALL/SEL/OFF),
`tab` (list order), `wx`, `map`, `sound`, `ambient` (off/1/5/15/always), `quality` (LOW/MEDIUM/HIGH).

## Kiosk
`?kiosk` = no chrome, ambient ALWAYS (tours with no wait). Chromium flags for the Pi: `--kiosk
--autoplay-policy=no-user-gesture-required` (chimes without a click) `--ignore-gpu-blocklist
--enable-gpu-rasterization`. To add it to the office kiosk: a playlist entry with
`https://radar.app.frykin.com/?kiosk&sound=1` (the office TV playlist: infra/argocd-ox lode observability/office-tv.md).

## Develop
`make web-test` (go vet/test + `node --test test/*.test.mjs` in web/; a bare directory fails on Node 22), `make web-run` (serves the working tree on :8081 against
`RELAY_URL`, default the dev relay of `make relay-start`).
