# Practices

## Workflow
- Git: commit at checkpoints (a working step, a settled decision, a lode refresh). Never commit `src/dev_config.h` (it holds Wi-Fi credentials).
- Explore and design first, then implement. Record each decision in the lode before writing code.
- Every script and build step must run on **macOS and Arch Linux (Omarchy)**, never Windows-only.
  Use Podman/Docker for toolchains that aren't packaged natively on both.
- The relay is Go: stdlib plus one dependency, a pure-Go SQLite for the logbook (`modernc.org/sqlite`, owner's call
  2026-11-02; keep CGO off). Add others only with the owner's say-so. It builds natively on both OSes (`go test ./...`, `go run .` in `relay/`) or as its own container (`make relay-run`); it doesn't use the SGDK image.
- Develop rendering in emulators against the **fake source**. Test networking only on the real cart.
- Test on the cart against **recorded traffic** when it matters what's flying: `make replay` (default: SCX3003
  landing on BNA 20R) serves a recording through the dev relay, looping, so a landing or any scenario can be
  flown on demand and repeated; the relay log is the record of terrain loads and fixes to analyse afterwards.
  New scenarios: `make record` + `relay -cut` into `relay/testdata/arrivals/` ([relay/recordings.md](relay/recordings.md)).
  Owner, 2026-11-02: keep this as a permanent test method.
- Every user-visible change adds a bullet under `## X.Y.Z (Unreleased)` in `CHANGELOG.md`, in the same commit
  (format: [build/ci-release.md](build/ci-release.md)).
- A change to what the player sees or does also updates its manual section in `print/manual/` and, if the
  screen changed, `print/shots.txt` + `make print-shots`, in the same commit ([print/print-assets.md](print/print-assets.md)).
  A new feature also gets a line in the README's "What it does", and a changed screen its `docs/img/` image.
- Contract changes (frame/detail layout, constants, HTTP paths/queries, mDNS strings) start in `src/arframe.h` with an
  `AR_VER` bump; then the relay, then the mapping in `relay/contract_test.go`, then `make contract-lock`. `make contract` (run before every ROM build) and CI enforce it
  ([architecture/contract.md](architecture/contract.md)).
- The relay is part of the cartridge: extend it whenever a cart feature needs it. Relay vX requires cart vX; both
  ship from the same tag. Any contract change bumps `AR_VER`, and mismatches are caught at build time and on screen.
- Printed pieces copy Sega's 1989 *style*, never its marks: no SEGA logo, Genesis wordmark or seal.
- Promo media (video, voice, music, thumbnails) never goes in git: `promo/short/` renders into `out/promo/work/`.
  ElevenLabs takes aren't reproducible, so the pipeline never overwrites one ([promo/youtube-short.md](promo/youtube-short.md)).

## Hard rules for 68k code
- No floats. Use `fix16`/`fix32` and lookup tables. Do geographic projection off-console.
- Never touch the VDP from the user task (`mw_process()` context).
- Never call a blocking `mw_*` function in the radar loop. Blocking calls belong to start-up/setup screens only.
- State shared between the supervisor and SGDK's user task is a data race the compiler can't see.
  With LTO, loops in either task need `__asm__ volatile ("" ::: "memory")` or `volatile` accesses,
  or gcc hoists the loads (see [net/net-layer.md](net/net-layer.md)).
- Soft reset (`main(FALSE)`) keeps RAM and doesn't reload initialised data. Test every hardware path
  from a **cold** power-on, and reset statics at the top of `main` when it matters.
- V-Int code: no sprintf, no SGDK text/sprite helpers, no 32-bit multiply/divide/modulo; grep the disassembly for `jsr __`. See [ui/radar-renderer.md](ui/radar-renderer.md).
- Respect the sprite budget: 80 total, 20 per scanline.
- The YM2612 sits in the Z80's window (`$A04000`): hold the Z80 bus (`Z80_getAndRequestBus` / `Z80_releaseBus`)
  around every write, or they're silently lost. SGDK's `YM2612_writeReg` doesn't take it ([ui/notices.md](ui/notices.md)).
- Respect the RAM budget: `scripts/ram-check` (run by `make release`/`sim`) needs ≥ 8 KiB of heap at start-up. After
  RAM-affecting changes, boot the **cart** ROM in MAME (`scripts/sim out/rom.bin 2,5` → 787 at the gate); the emulator
  build has less static RAM and can't catch it ([build/ram-budget.md](build/ram-budget.md)).
- ROM size ≤ 4 MiB unless there is a reason to go bigger (emulators and tools assume 4 MiB).

## SGDK library must match Rev.C
The UART clock and baud rate are compiled into `libmd.a`. Editing our own sources alone does nothing.

```c
/* inc/ext/mw/16c550.h, as patched for Rev.C */
#define UART_CLK  20000000LU   /* stock: 24000000LU */
#define UART_BR    1250000LU   /* stock: 1500000LU  -> divisor stays 1 */
```

```mermaid
flowchart LR
  P[patch 16c550.h + config.h] --> L[rebuild libmd.a] --> R[build ROM] --> F[flashkit-md write-rom]
```

The container build enforces this; see [build/container-build.md](build/container-build.md).

Related: [platform/sgdk-megawifi.md](platform/sgdk-megawifi.md), [platform/hardware.md](platform/hardware.md).
- Secret scan: `.github/workflows/gitleaks.yml` (port of infra/ci-templates `templates/gitleaks.yml`) fails a PR or push to main on new secrets, values redacted. False positives get a described `[[allowlists]]` entry in `.gitleaks.toml` (never a line number); a real secret gets removed and rotated.

## Internal read-only copy
The maintainer keeps a read-only copy of this repo on his internal GitLab. It pulls the default branch
and tags from here on a schedule, so his lode reader (lode-runner) can read this lode without leaving his
network. GitHub is the source of truth. Never push to the copy: a diverged copy is reset to GitHub.

## Canon
- `canon/` holds James's design docs, requirements and decisions; code + lode derive from it.
  Agents read and cite it, never edit it. enforced-by: Action `.github/workflows/canon-guard.yml` (copy of infra/ci-templates canon-guard) +
  CODEOWNERS `/canon/ @jfryman`. Conflict with canon: quote it in an issue/MR comment, James edits.
