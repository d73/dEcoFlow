# dEcoFlow

A phone-browser dashboard for one EcoFlow DELTA Max. It shows the battery percentage and controls the AC outlets, 12 V DC outlets and front USB ports.

Open the dashboard, select the device by entering its serial number, and sign in with your EcoFlow app credentials. The page masks the selected serial. The dashboard uses runtime HTTPS sign-in and MQTT over secure WebSockets. Reloading, signing out or closing the tab ends the session. The app writes no credentials, serial, or telemetry to browser storage.

Battery readings become stale after 45 seconds. Each switch needs a current reported position. Only one change can be pending, and only fresh matching telemetry confirms it. A change that times out after 12 seconds shows the last reported position. Reconnecting requests fresh readings without replaying writes.

Timestamped telemetry ages from the device's observation time. To confirm a switch change, a timestamped observation must be later than the write. When the device omits timestamps, the dashboard uses receipt time and accepts live telemetry or a snapshot tied to a post-write request.

## Local checks

Use Node 24 and run:

```sh
npm ci
npm test
npm run build
node tests/check-dist.mjs
```

Run `node tests/mobile-browser.mjs <output-directory>` to exercise the built site against simulated HTTPS and MQTT and capture all six mobile states. On Windows the test uses installed Chrome. Elsewhere run `npx playwright install chromium` first. No EcoFlow account or device is used by the tests.

## Release

The site uses the `/dEcoFlow/` base path. After the operator enables GitHub Actions as the GitHub Pages source, dispatch the GitHub Pages workflow on `main`. It uploads only the verified `dist/` frontend. The first deployed check is to compare the battery percentage in the phone browser with the EcoFlow app.

The client protocol is based on the [EcoFlow exporter](https://github.com/berezhinskiy/ecoflow_exporter/blob/master/ecoflow_exporter.py) and the [DELTA Max definitions in hassio-ecoflow-cloud](https://github.com/tolwi/hassio-ecoflow-cloud/blob/main/custom_components/ecoflow_cloud/devices/internal/delta_max.py).
