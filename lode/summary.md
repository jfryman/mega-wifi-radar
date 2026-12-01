# Summary

**mega_wifi_radar** is a Sega Mega Drive / Genesis ROM (SGDK, C, 68000) that draws a live
ATC-style radar scope: range rings, a rotating sweep, aircraft blips with history trails, and
data tags (callsign, altitude, ground speed). It runs on the **MegaWiFi Rev.C** cartridge (github.com/jfryman/mw-cart)
(an ESP32-C3 talking to the 68k over a 16C550 UART at 1.25 Mbaud). Live ADS-B JSON (~40 KB for
25 nm around KORD) is far too big for the console's 64 KiB RAM, so the console receives a
**pre-digested compact binary frame**. This comes either from a relay service (option A) or from
a firmware extension (option B); see [architecture/data-path-options.md](architecture/data-path-options.md).
The rendering layer also runs against a fake in-ROM feed (`make sim`) for emulator work and manual screenshots.

Builds run in a hash-tagged container (m68k-elf gcc 13.2 + SGDK master `9a78a44` patched for
Rev.C); see [build/container-build.md](build/container-build.md). The ROM boots through a 787 departure splash narrated by the real boot steps in speech bubbles
([ui/boot-splash.md](ui/boot-splash.md)), with PSG engine and radio sound ([ui/boot-sound.md](ui/boot-sound.md)), then runs the full radar:
a V-Int renderer (thin-line sweep, blips, trails, tags, nine colour themes) fed once per sweep from the relay, a side
panel with tabs (traffic in four orders, the logbook; [ui/traffic-list.md](ui/traffic-list.md)), a detail pop-up per aircraft fed by the relay's
`/v1/detail` ([ui/detail-popup.md](ui/detail-popup.md)), **cockpit mode**: the view from one aircraft over real terrain,
Voxel Space drawn by the 68000 straight into VRAM from a relay terrain patch and live track
([ui/cockpit.md](ui/cockpit.md); low down it keeps one close-up scale and draws the runways; recorded arrivals
replay through the relay for testing on the cart, `make replay`, [relay/recordings.md](relay/recordings.md)), **flyover notices**: a box popping open over the scope (and an FM chime, with a KBNA easter egg) when a plane passes over the
owner's house, from the owner's `atc-mqtt` feed via the relay's MQTT subscription, and **notices from anything** (doorbell, info,
alert; each with its own icon, colour and chime) published as `radar/notice` JSON v1, delivered live only: never
queued for a cart that's off ([ui/notices.md](ui/notices.md)), **weather**: NEXRAD rain
as STARS-style stippled cells under the traffic, sampled by the relay from the Iowa Environmental Mesonet ([ui/weather.md](ui/weather.md)), a **video map** of the
runways in view and the home airport's extended centrelines ([ui/video-maps.md](ui/video-maps.md)), a **spotter's
logbook** the relay keeps all day in SQLite, shown as the panel's LOGBOOK tab ([ui/logbook.md](ui/logbook.md),
[relay/logbook.md](relay/logbook.md)),
and a setup screen (Wi-Fi, home airport, weather, map, sound, relay, controls, reset,
saved to ESP32 flash). The cart finds the relay itself over mDNS
(AUTO; [net/discovery.md](net/discovery.md)). A **web client** (`web/`, WebGL) shows the same screens from the same relay in a browser or on a kiosk,
deployed in the ox cluster ([web/web-client.md](web/web-client.md)). The data path is a relay (option A) serving the compact frame
([architecture/frame-format.md](architecture/frame-format.md)). The relay is part of the product: relay vX serves cart vX,
held together by `src/arframe.h`, its contract test and lock, and a runtime version check
([architecture/contract.md](architecture/contract.md)); see [plans/roadmap.md](plans/roadmap.md).
The project is public at github.com/jfryman/mega-wifi-radar (MIT). CI builds the cart and emulator ROMs and a multi-arch
relay image, and publishes releases on `v*` tags ([build/ci-release.md](build/ci-release.md)).
Printed extras (cartridge label, clamshell cover, manual) are generated with Typst from shared art and copy
([print/print-assets.md](print/print-assets.md)). A 90s-TV-style YouTube Short (youtube.com/shorts/zIt93wNQCUw) is rebuilt by
`promo/short/short.sh` from emulator footage and ElevenLabs takes kept outside git ([promo/youtube-short.md](promo/youtube-short.md)).

```mermaid
flowchart LR
  SRC[ADS-B API<br/>HTTPS JSON] --> DIG[Digester<br/>relay or ESP32 fw]
  DIG -- compact binary frame --> ESP[ESP32-C3]
  ESP -- LSD over UART 1.25M --> MD[68000 ROM<br/>radar renderer]
```
