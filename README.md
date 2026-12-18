# Green Control (website)

A static website for the putting-green project. It combines the Flutter phone app (`archive/flutter_app`) and the computer-vision putt tracker (`archive/opencv`) into one site that runs in the browser, with no backend and no API keys:

- **Control**: the 3D simulated green, hold-to-move EXT/RET buttons for actuators A1–A3, MISS, RESET, FLATTEN and speaker mute. Talks to the PSoC 6 over **Web Bluetooth**.
- **Stats**: board status and the EEPROM putt totals (putts, makes, misses, make %), with Reset stats.
- **Replay Putt**: the camera putt tracker (calibration, run view and projector view). When it sees a putt end it tells the main board over BLE, and the load cell's make/miss result is sent back to the tracker.

Everything the site needs is in `public/`. There is no build step.

## Browser support (read this first)

The camera works in every modern browser. **Bluetooth (Web Bluetooth) does not**:

| Device | Browser | BLE to the PSoC 6 |
| --- | --- | --- |
| Android phone/tablet | Chrome, Edge, Samsung Internet | ✅ |
| Windows, macOS, ChromeOS, Linux | Chrome, Edge, Opera | ✅ |
| iPhone / iPad | Safari, or Chrome/Edge/Firefox on iOS (they all use Safari's engine) | ❌ Apple does not support Web Bluetooth |
| iPhone / iPad | Bluefy (free App Store browser with Web Bluetooth) | ✅ usually works |
| Any | Firefox | ❌ |

When BLE isn't available, the site says so (Bluetooth button message and a note on the Stats page) and the camera tracker and green simulator still work.

Web Bluetooth also needs **HTTPS**, which Cloudflare provides, or `http://localhost` for local testing.

Differences from the iPhone app:
- Tapping the Bluetooth button opens the **browser's own device chooser** (filtered to the main board's service) instead of the app's list. Choose `ECE453 Main`.
- The browser does not reconnect on its own after a page reload. Tap the Bluetooth button again.
- Leaving the page (switching apps, locking the screen, hiding the tab) stops any moving actuator and any Flatten, as backgrounding the app did.

## Deploy to Cloudflare

### Option A: Git integration (recommended: redeploys on every push)
1. Push this folder to a GitHub or GitLab repository.
2. In the Cloudflare dashboard: **Workers & Pages → Create → Pages → Connect to Git**, then pick the repository.
3. Build settings: **Framework preset** `None`, **Build command** empty, **Build output directory** `public`.
4. Save and Deploy. The site goes live at `https://<project>.pages.dev`, and you can add a custom domain under **Custom domains**.

### Option B: Direct upload (no Git)
1. **Workers & Pages → Create → Pages → Upload assets**.
2. Name the project, then drag in the **contents** of `public/` (or the `green-control-site.zip` built from it).

### Option C: Command line
```bash
npx wrangler pages deploy public --project-name green-control
```

`public/_headers` sets the security headers Cloudflare serves, including a `Permissions-Policy` that allows Bluetooth and the camera on this site only, and a Content-Security-Policy.

## Run locally

Needs Node.js 18 or newer. There are no dependencies to install.

```bash
npm start
```

Open http://localhost:8788/ in Chrome. `tools/serve.mjs` applies the same headers as `public/_headers`.

## Tests

```bash
npm test
```

Unit tests for the BLE status/command packets and the actuator position estimate, ported from the Flutter tests.

```bash
node tests/e2e/run.mjs
```

A browser test in Chromium (needs Playwright) against a simulated main board (`tests/e2e/fake-board.js`). It covers connect, the flatten prompt, hold-to-move start/stop, mute, MISS, stats, the tracker's putt-ended → board → result round trip, Flatten stopped by RESET, a dropped link and unsupported browsers. The fake board rejects overlapping GATT operations, as Chrome does.

## Project layout

```
public/                  ← the website (deploy this folder)
  index.html             app shell: Control / Stats / Replay Putt
  css/app.css            Material 3 look of the Flutter app
  js/app.js              screens and logic (port of lib/main.dart)
  js/ble.js              Web Bluetooth service (port of lib/ble/actuator_ble_service.dart)
  js/protocol.js         GATT UUIDs, status parsing, command packets
  js/green-estimate.js   open-loop actuator position estimate (port of lib/green/green_estimate.dart)
  js/icons.js            Material icons (Apache-2.0, see js/ICONS-LICENSE.txt)
  green/index.html       3D simulated green (unchanged from the app)
  tracker/index.html     camera putt tracker (unchanged from the app; = opencv/index_proj.html + app hooks)
  _headers               Cloudflare response headers
  manifest.webmanifest   lets Android/desktop install it as an app
tests/                   unit tests and the browser test
tools/serve.mjs          local preview server
archive/                 the original Flutter app and OpenCV repo, for reference (not deployed)
```

The green and tracker pages run in same-origin iframes and talk to the shell with `postMessage`, as they did in the Flutter web build:
- shell → green: `green:{"h":[A3,A2,A1 inches],"known":[…]}`
- tracker → shell: `putt-ended`; shell → tracker: `putt-result:made|miss|unknown`

`archive/opencv/putt_tracker.py` is the desktop Python/OpenCV prototype of the tracker. It can't run in a browser, and `tracker/index.html` is its JavaScript replacement, so it is kept only for reference.

## Phone BLE contract (unchanged)

| Item | Value |
| --- | --- |
| Advertised board name | `ECE453 Main` (scan response) |
| Main Board service UUID | `55E75452-E2E1-498A-B8C8-314B46610002` |
| Read-only Status characteristic UUID | `55E75452-E2E1-498A-B8C8-314B46610003` |
| Writable Command characteristic UUID | `55E75452-E2E1-498A-B8C8-314B46610004` |
| Status packet | 16 bytes, format version 1 (8-byte packets from older firmware still parse, without stats) |
| Command packet | 3 bytes: `[version, opcode, argument]`, written with response |

Status flags (byte 1): bit 0 sensor connected, bit 1 sensor ready, bit 2 ball dispense pending, bit 3 actuators locked / putt in progress, bit 4 putt totals loaded, bit 5 speaker muted, bits 6–7 latest result (0 none, 1 made, 2 missed). Bytes 8–11 putts made and 12–15 putts missed, unsigned 32-bit little-endian.

Opcodes: start extend `1`, start retract `2`, stop `3`, reset/cancel putt `4`, manual miss `5`, reset stats `6`, putt ended `7`, speaker mute `8`. Actuator IDs A1=`1`, A2=`2`, A3=`3`. Reset, miss, reset stats and putt ended use `0`, and mute uses `1`/`0`.

The site polls Status once a second (four times a second during a putt) and serialises every GATT read and write, because Web Bluetooth allows only one operation at a time.

The firmware needs no changes for the website. **Firmware tip:** Web Bluetooth's chooser finds the board by its advertised service UUID or its name `ECE453 Main`, so keep at least one of them in the advertisement or scan response.

### Safety
The command characteristic accepts unauthenticated BLE writes, so any nearby BLE client that discovers the service can send actuator and reset commands. The PSoC 6 enforces the game lock and the 5.5 s maximum run time. The website, like the app, is not a safety interlock. Hosting the site publicly doesn't change this: a visitor can only reach a board that is within Bluetooth range of their own device.

## Tuning

Actuator timings (stroke time, duty, board limit, flatten buffer) are at the top of `public/js/green-estimate.js`. If the real stroke takes a different time, change `extendStrokeSeconds` and `retractStrokeSeconds`. Tracker calibration and projector settings are at the top of the script in `public/tracker/index.html`, as before.
