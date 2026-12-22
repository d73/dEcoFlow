import { DeltaMax, OUTPUTS, type DeviceState, type Output } from "./device.ts";
import { mqttDevice } from "./mqtt-device.ts";
import { reasonText, stageText, type ConnectionDiagnostic, type ConnectionStage, type DiagnosticReason } from "./diagnostics.ts";
import { authenticate, certify, findDeltaMaxes, object, type AccountSession, type BrokerSession } from "./session.ts";
import "./style.css";
import { localDevice } from "./local-device.ts";

if (document.documentElement.hasAttribute("data-hosted") && location.hash) {
  history.replaceState(null, "", location.pathname);
}

const icons = {
  battery: '<svg viewBox="0 0 32 40" width="36" height="48" aria-hidden="true"><path d="M11 4h10v3h5a2 2 0 0 1 2 2v27a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h5z" fill="#1e790e" stroke="#111" stroke-width="2.5"/><path d="M7 11h18v24H7z" fill="#31cc1b"/><path d="M9 12v22" stroke="#a1f17a" stroke-width="2"/></svg>',
  signout: '<path d="M10 3h5v12h-5M11 9H3m0 0 3-3M3 9l3 3"/>',
};

const names = { ac: "AC", dc: "12 V", usb: "PDDC" };
const labels = { ac: "AC outlets", dc: "12 V DC outputs", usb: "USB-A and USB-C ports" };
const icon = (path: string) =>
  '<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';

const themeButton = '<button class="theme" type="button"></button>';
const app = document.querySelector<HTMLElement>("#app")!;
app.innerHTML = `
  <section class="signin" aria-labelledby="signin-title">
    ${themeButton}
    ${icons.battery}
    <h1 id="signin-title">DELTA Max</h1>
    <form autocomplete="off">
      <input id="email" type="email" aria-label="EcoFlow email" placeholder="EcoFlow email" autocomplete="off" required>
      <input id="password" type="password" aria-label="EcoFlow password" placeholder="Password" autocomplete="off" required>
      <details id="device-picker">
        <summary id="device-summary">Device: Detect automatically</summary>
        <label for="detected-devices" id="detected-label" hidden>Detected DELTA Max units</label>
        <select id="detected-devices" hidden></select>
        <label for="serial">DELTA Max serial number</label>
        <input id="serial" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32">
        <button class="select-device" type="button">Select device</button>
        <p class="error" id="device-error" role="alert" hidden></p>
      </details>
      <label class="remember"><input id="remember" type="checkbox"> Keep me signed in on this browser</label>
      <button class="primary" type="submit">Sign in</button>
      <p class="error" id="signin-error" role="alert" hidden></p>
    </form>
    <p class="privacy">Remembered sign-in lasts until EcoFlow expires the session or you sign out.</p>
  </section>
  <section class="dashboard" aria-labelledby="dashboard-title" hidden>
    <header>
      <div><h1 id="dashboard-title" tabindex="-1">DELTA Max</h1><span id="masked-serial"></span></div>
      ${themeButton}
      <button class="signout" type="button" aria-label="Sign out" title="Sign out">${icon(icons.signout)}</button>
    </header>
    <div class="dashboard-content">
      <div class="measurement">
        <div class="meter" aria-label="Battery level" role="img">
          <div class="meter-center">
            <div class="number"><span id="charge">–</span><span class="percent">%</span></div>
            <div id="charge-label">Battery</div>
          </div>
        </div>
        <p class="connection" id="connection">Waiting for a battery reading…</p>
      </div>
      <div class="controls">
        <div class="notice-space"><p class="notice" role="status" aria-atomic="true" hidden></p></div>
        <div class="switches" role="group" aria-label="Power outputs">
          ${OUTPUTS.map(output => `
            <button class="switch" data-output="${output}" type="button" role="switch" aria-checked="false"
              aria-disabled="true" aria-label="${labels[output]}" aria-describedby="${output}-state">
              <span class="switch-graphic" aria-hidden="true"></span>
              <span class="switch-label" title="${labels[output]}">${names[output]}</span>
              <span class="switch-state" id="${output}-state">Unknown</span>
            </button>
          `).join("")}
        </div>
      </div>
    </div>
  </section>`;

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  return app.querySelector<T>(selector)!;
}

const systemNight = matchMedia("(prefers-color-scheme: dark)");
const themeKey = "dEcoFlow.theme";
const themeButtons = app.querySelectorAll<HTMLButtonElement>(".theme");
let preference: string | null = null;
try { preference = localStorage.getItem(themeKey); } catch { /* Storage is optional. */ }

function applyTheme() {
  const night = preference === "night" || (preference !== "day" && systemNight.matches);
  document.documentElement.dataset.theme = night ? "night" : "day";
  themeButtons.forEach(button => {
    button.title = night ? "Switch to day mode" : "Switch to night mode";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = icon(night
      ? '<circle cx="9" cy="9" r="3.4"/><path d="M9 1v2m0 12v2M1 9h2m12 0h2M3 3l1.5 1.5m9 9L15 15M3 15l1.5-1.5m9-9L15 3"/>'
      : '<path d="M15.8 10.8A7 7 0 0 1 7.2 2.2a6 6 0 0 0 8.6 8.6Z"/>');
  });
}
themeButtons.forEach(button => button.addEventListener("click", () => {
  preference = document.documentElement.dataset.theme === "night" ? "day" : "night";
  applyTheme();
  try { localStorage.setItem(themeKey, preference); } catch { /* Keep the in-memory choice. */ }
}));
systemNight.addEventListener("change", applyTheme);
applyTheme();

const form = element<HTMLFormElement>("form");
const email = element<HTMLInputElement>("#email");
const password = element<HTMLInputElement>("#password");
const remember = element<HTMLInputElement>("#remember");
const detected = element<HTMLSelectElement>("#detected-devices");
const picker = element<HTMLDetailsElement>("#device-picker");
const serialField = element<HTMLInputElement>("#serial");
const summary = element("#device-summary");
const deviceError = element("#device-error");
const signinError = element("#signin-error");
const submit = element<HTMLButtonElement>(".primary");
const signin = element(".signin");
const dashboard = element(".dashboard");
const meter = element(".meter");
const charge = element("#charge");
const chargeLabel = element("#charge-label");
const connection = element("#connection");
const notice = element(".notice");
const switches = Object.fromEntries(OUTPUTS.map(output => [
  output, element<HTMLButtonElement>('[data-output="' + output + '"]'),
])) as Record<Output, HTMLButtonElement>;

let selectedSerial = "";
let signInAttempt = 0;
let device: DeltaMax | undefined;
let lastStage: ConnectionStage | undefined;
let firstReadingReason: DiagnosticReason | undefined;
let connectionReason: DiagnosticReason | undefined;
let pending: { account: AccountSession; broker: BrokerSession } | undefined;
const storageKey = "dEcoFlow.rememberedSession";
const deviceStoragePrefix = "dEcoFlow.lastDevice.";

function lastDevice(account: AccountSession, serial?: string): string {
  const key = deviceStoragePrefix + account.userId;
  try {
    if (serial) localStorage.setItem(key, serial);
    const saved = localStorage.getItem(key) ?? "";
    return /^[A-Za-z0-9]{6,32}$/.test(saved) ? saved : "";
  } catch {
    return "";
  }
}

function savedSession(): { account: AccountSession; serial: string } | undefined {
  try {
    const saved = object(JSON.parse(localStorage.getItem(storageKey) ?? "null"));
    const { token, userId } = object(saved.account);
    if (typeof token === "string" && token && typeof userId === "string" && /^[\w-]+$/.test(userId)
      && typeof saved.serial === "string" && /^[A-Za-z0-9]{6,32}$/.test(saved.serial)) {
      return { account: { token, userId }, serial: saved.serial };
    }
  } catch {
    // Browser restrictions can make local storage unavailable.
  }
}

function storeSession(account?: AccountSession, serial?: string) {
  try {
    if (account && serial) localStorage.setItem(storageKey, JSON.stringify({ account, serial }));
    else localStorage.removeItem(storageKey);
  } catch {
    if (account) errorMessage(signinError, "This browser could not remember your session.");
  }
}

function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function errorMessage(node: HTMLElement, text: string) {
  setText(node, text);
  node.hidden = !text;
}

function showDiagnostic(update: ConnectionDiagnostic) {
  if ("stage" in update) {
    lastStage = update.stage;
    if (update.stage === "broker-connected") connectionReason = undefined;
  } else if (update.reason === "connection-denied" || update.reason === "subscription-denied"
    || update.reason === "connection-unavailable" || update.reason === "device-offline") {
    connectionReason = update.reason;
  } else {
    firstReadingReason ??= update.reason;
  }
  if (device) render(device.state());
}

function firstReadingStatus() {
  if (localMode) return device?.state().connected ? "Reading your DELTA Max…" : "Could not read the DELTA Max. Retrying…";
  const reason = firstReadingReason ?? connectionReason;
  const status = reason ? reasonText[reason] : "Waiting for a battery reading…";
  const last = lastStage ? " Last completed stage: " + stageText[lastStage] + "." : "";
  return status + last;
}

function selectDevice() {
  const serial = serialField.value.trim() || detected.value;
  if (!/^[A-Za-z0-9]{6,32}$/.test(serial)) {
    errorMessage(deviceError, "Enter the DELTA Max serial number.");
    serialField.focus();
    return false;
  }
  selectedSerial = serial;
  serialField.value = "";
  errorMessage(deviceError, "");
  setText(summary, "Device: DELTA Max ··· " + serial.slice(-4));
  picker.open = false;
  return true;
}

element(".select-device").addEventListener("click", () => {
  if (!selectDevice()) return;
  if (pending) openDashboard(selectedSerial, pending.account, pending.broker);
  else summary.focus();
});
serialField.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    element<HTMLButtonElement>(".select-device").click();
  }
});

form.addEventListener("submit", event => {
  event.preventDefault();
  if (submit.disabled) return;
  if (serialField.value && !selectDevice()) return;
  void connectAccount();
});

async function connectAccount(saved?: ReturnType<typeof savedSession>) {
  const attempt = ++signInAttempt;
  lastStage = undefined;
  firstReadingReason = undefined;
  connectionReason = undefined;
  submit.disabled = true;
  setText(submit, "Signing in…");
  errorMessage(signinError, "");
  const secret = password.value;
  password.value = "";
  try {
    const account = saved?.account ?? await authenticate(email.value.trim(), secret);
    if (attempt !== signInAttempt) return;
    showDiagnostic({ stage: "sign-in" });
    const broker = await certify(account);
    if (attempt !== signInAttempt) return;
    showDiagnostic({ stage: "certification" });
    const serial = saved?.serial || selectedSerial || lastDevice(account);
    if (serial) {
      openDashboard(serial, account, broker);
      return;
    }
    setText(submit, "Finding your DELTA Max…");
    const matches = await findDeltaMaxes(account).catch(() => []);
    if (attempt !== signInAttempt) return;
    if (matches.length === 1) {
      openDashboard(matches[0], account, broker);
      return;
    }
    pending = { account, broker };
    detected.replaceChildren(new Option("Choose a device", ""), ...matches.map(sn => new Option("DELTA Max ··· " + sn.slice(-4), sn)));
    detected.hidden = matches.length === 0;
    element("#detected-label").hidden = detected.hidden;
    picker.open = true;
    errorMessage(deviceError, matches.length ? "" : "Could not detect a DELTA Max. Enter its serial number to continue.");
    (detected.hidden ? serialField : detected).focus();
  } catch (error) {
    if (attempt !== signInAttempt) return;
    device?.close();
    device = undefined;
    if (saved) storeSession();
    const message = saved ? "Your remembered session could not be restored. Sign in again."
      : error instanceof Error && error.message.startsWith("EcoFlow ")
      ? error.message : "Could not start the EcoFlow session.";
    errorMessage(signinError, message + (lastStage ? " Last completed stage: " + stageText[lastStage] + "." : ""));
    password.focus();
  } finally {
    if (attempt === signInAttempt) resetSubmit();
  }
}

function openDashboard(serial: string, account: AccountSession, broker: BrokerSession) {
  let recorded = false;
  device = new DeltaMax(mqttDevice(serial, broker), state => {
    if (!recorded && !state.stale && state.battery !== null) {
      lastDevice(account, serial);
      recorded = true;
    }
    render(state);
  }, Date.now, showDiagnostic);
  device.start();
  setText(element("#masked-serial"), "··· " + serial.slice(-4));
  render(device.state());
  if (remember.checked) storeSession(account, serial);
  pending = undefined;
  form.reset();
  signin.hidden = true;
  dashboard.hidden = false;
  element("#dashboard-title").focus();
}

function resetSubmit() {
  submit.disabled = !!pending;
  setText(submit, "Sign in");
}

function signOut() {
  storeSession();
  resetSession();
}

function resetSession() {
  signInAttempt++;
  pending = undefined;
  resetSubmit();
  device?.close();
  device = undefined;
  selectedSerial = "";
  form.reset();
  setText(summary, "Device: Detect automatically");
  setText(element("#masked-serial"), "");
  picker.open = false;
  detected.replaceChildren();
  detected.hidden = true;
  element("#detected-label").hidden = true;
  errorMessage(signinError, "");
  errorMessage(deviceError, "");
  if (!dashboard.hidden) {
    dashboard.hidden = true;
    signin.hidden = false;
    email.focus();
  }
}

const localMode = document.documentElement.hasAttribute("data-hosted") ||
  location.origin === "http://127.0.0.1:4173" && location.search === "?local=1";
if (localMode) {
  signin.hidden = true;
  dashboard.hidden = false;
  element(".signout").hidden = true;
  const connectLocal = () => {
    const intent = document.documentElement.hasAttribute("data-hosted") && history.state;
    if (intent?.ac) history.replaceState(null, "", location.pathname);
    let requested = Number.isFinite(intent?.expires) && (intent.ac === "on" || intent.ac === "off");
    device = new DeltaMax(localDevice(suffix => setText(element("#masked-serial"), "··· " + suffix)), state => {
      render(state);
      if (!requested) return;
      if (!state.connected || Date.now() >= intent.expires || document.visibilityState !== "visible") {
        requested = false;
        return;
      }
      if (state.stale || state.outputs.ac === null) return;
      requested = false;
      const enabled = intent.ac === "on";
      if (state.outputs.ac !== enabled) device?.setOutput("ac", enabled);
    });
    device.start();
  };
  connectLocal();
  window.addEventListener("pageshow", event => { if (event.persisted) connectLocal(); });
}
element(".signout").addEventListener("click", signOut);
window.addEventListener("pagehide", () => localMode ? device?.close() : resetSession());
function restoreSession() {
  if (localMode) return;
  const saved = savedSession();
  if (!saved) return;
  remember.checked = true;
  void connectAccount(saved);
}
window.addEventListener("pageshow", event => { if (event.persisted) restoreSession(); });
window.addEventListener("storage", event => {
  if (!localMode && event.key === storageKey && event.newValue === null) resetSession();
});

for (const output of OUTPUTS) {
  switches[output].addEventListener("click", () => {
    const position = device?.state().outputs[output];
    if (position === true || position === false) device?.setOutput(output, !position);
  });
}

restoreSession();

function age(timestamp: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1_000));
  return (seconds < 60 ? seconds + " s" : Math.floor(seconds / 60) + " min") + " ago";
}

function render(state: DeviceState) {
  const shownBattery = state.battery === null ? "–" : String(Math.round(state.battery));
  setText(charge, shownBattery);
  meter.style.setProperty("--charge", (state.battery ?? 0) + "%");
  meter.dataset.stale = String(state.stale);
  meter.setAttribute("aria-label", state.battery === null ? "Battery level unknown" :
    (state.stale ? "Last known battery: " : "Battery: ") + shownBattery + "%");
  setText(chargeLabel, state.stale && state.battery !== null ? "Last known" : "Battery");
  connection.dataset.kind = state.stale ? "stale" : "live";
  if (state.batteryAt === null) connection.setAttribute("aria-live", "polite");
  else connection.removeAttribute("aria-live");
  setText(connection, state.batteryAt === null
    ? firstReadingStatus()
    : state.stale
      ? "⚠ Stale · last reading " + age(state.batteryAt) + (state.connected ? "" : " · reconnecting…")
      : "● Live · updated " + age(state.batteryAt));

  const command = state.command;
  for (const output of OUTPUTS) {
    const button = switches[output];
    const position = state.stale ? null : state.outputs[output];
    const pending = !state.stale && command.status === "pending" && command.output === output;
    button.dataset.position = pending ? "pending" : position === null ? "unknown" : position ? "on" : "off";
    button.dataset.on = String(position === true);
    button.dataset.failed = String(command.status === "failed" && command.output === output && !state.stale);
    button.setAttribute("aria-checked", String(pending ? command.enabled : position === true));
    button.setAttribute("aria-disabled", String(position === null || command.status === "pending"));
    setText(element("#" + output + "-state"), pending
      ? command.enabled ? "Turning on…" : "Turning off…"
      : position === null ? "Unknown" : position ? "On" : "Off");
  }

  let message = "";
  let kind: string = command.status;
  if (state.stale) {
    kind = "stale";
    message = "Switches are paused until a fresh reading arrives.";
  } else if (command.status !== "idle") {
    const output = names[command.output];
    const target = command.enabled ? "on" : "off";
    const observed = state.outputs[command.output];
    if (command.status === "pending") {
      message = "Waiting for the DELTA Max to confirm " + output + " " + target + "… (up to 12 s)";
    } else if (command.status === "confirmed") {
      message = "✓ " + output + " is " + target + " · confirmed by the device.";
    } else {
      message = output + " " + target + " wasn’t confirmed. " + (observed === null
        ? "The device position is unknown."
        : "The device reports " + output + " " + (observed ? "on" : "off") + ". Flip the switch to try again.");
    }
  }
  notice.dataset.kind = kind;
  notice.hidden = !message;
  setText(notice, message);
}
