# dEcoFlow

A phone-browser dashboard for one EcoFlow DELTA Max. It shows the battery percentage and controls the AC outlets, 12 V DC outlets and front USB ports.

For the local developer-key dashboard, run `npm ci` and `npm start` on the PC, then open [the local dashboard](http://127.0.0.1:4173/dEcoFlow/?local=1). It loads the AccessKey and SecretKey entries from `config/secrets/ecoflow.txt` on the server and discovers the original DELTA Max through EcoFlow’s Americas API. The three switches are AC, 12 V, and PDDC (front USB ports). The local address works on the PC hosting the app.

Sign in with your EcoFlow app credentials. The dashboard tries to discover your DELTA Max and masks its serial. The device menu supports manual entry if discovery fails. Once the dashboard receives a reading, it remembers that device for your account in this browser. Choose **Keep me signed in on this browser** to also save the EcoFlow session token. Signing out clears the saved session. The dashboard uses HTTPS for sign-in and MQTT over secure WebSockets. Passwords and broker credentials are used in memory.

Battery readings become stale after 45 seconds. Each switch needs a current reported position. Only one change can be pending, and only fresh matching telemetry confirms it. A change that times out after 12 seconds shows the last reported position. Reconnecting requests fresh readings without replaying writes.

Timestamped telemetry ages from the device's observation time. Each connection starts with the battery and all switches paused. A field resumes on an observation newer than the connection and its prior reading, or an untimestamped snapshot reply tied to a request from that connection. Afterward, untimestamped live updates can refresh a field while it is still fresh. A timestamped observation must be later than the write to confirm a switch change.

## Render Web Service

Deploy main as a Node Web Service with one instance. Use the repository root.

- Build command `npm ci --include=dev && npm run build`
- Start command `npm run render`
- Health check path `/healthz`

Set three case-sensitive variables in Render's Environment tab. Enter only the value in each value field.

- `AccessKey` and `SecretKey` are your EcoFlow Americas developer credentials.
- `DashboardPassword` is a separate random password using printable ASCII characters without spaces (no minimum beyond a nonempty value). Generate it in a password manager.

Keep these values private. Never prefix them with VITE_ or put them in the repo. No secret file, database or disk is needed on Render.

Open `https://YOUR-SERVICE.onrender.com/dEcoFlow/#PASSWORD` with PASSWORD replaced by the URL-encoded DashboardPassword. Use a unique random URL-safe password. No username is required. The fragment stays out of the initial HTTP request. The alternative `/dEcoFlow/?PASSWORD` can expose credentials in request logs. Keep links and QR codes private. Anyone with a copy can control all outlets.

After login the browser replaces the link with the clean dashboard URL. The secure HTTP-only cookie lasts up to 30 days. Sessions are held in memory on one instance. Reopen the link after a server restart or redeploy. Clear site data to sign out. Changing DashboardPassword and redeploying revokes all sessions and links.

### Direct curl control

Replace `password` with your URL-encoded `DashboardPassword`. Run only the command you want. It takes effect immediately without opening a browser.

**Turn AC on**

```sh
curl "https://decoflow-eqsf.onrender.com/dEcoFlow/?password&ac=on"
```

**Turn AC off**

```sh
curl "https://decoflow-eqsf.onrender.com/dEcoFlow/?password&ac=off"
```

In Windows PowerShell, use `curl.exe`. Keep the default curl user agent. Keep the full URL private because the password can appear in logs, shell history and process listings.

HTTP 202 means EcoFlow accepted the command. Verify the resulting state on the dashboard. HTTP 200 means the reported position already matched.

### AC links

Open `/dEcoFlow/?ac=on#PASSWORD` or `/dEcoFlow/?ac=off#PASSWORD` on the Render site to set the AC outlets automatically. Replace PASSWORD with the URL-encoded dashboard password. Only use these links when it is safe to switch power immediately. Keep them private. A browser must run JavaScript and the link must include the password even with an existing session.

The visible dashboard waits up to 20 seconds after login for fresh readings and skips the command if AC already matches. A disconnect cancels the request. Check the reported switch position before relying on it. Refreshing the dashboard does not repeat a command.

The server uses the developer API for one online DELTA Max. The public health check only verifies the server is running. Compare the battery reading with the EcoFlow app before using the controls. If the server starts but readings fail, check the developer credentials, region, and device connection.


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
