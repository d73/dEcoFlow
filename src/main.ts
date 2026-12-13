import { DeltaMax, OUTPUTS, type DeviceState, type Output } from "./device.ts";
import { mqttDevice } from "./mqtt-device.ts";
import { reasonText, stageText, type ConnectionDiagnostic, type ConnectionStage, type DiagnosticReason } from "./diagnostics.ts";
import { signIn, type BrokerRoute } from "./session.ts";
import "./style.css";
import { localDevice } from "./local-device.ts";

const icons = {
  battery: '<svg viewBox="0 0 32 40" width="36" height="48" aria-hidden="true"><path d="M11 4h10v3h5a2 2 0 0 1 2 2v27a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h5z" fill="#1e790e" stroke="#111" stroke-width="2.5"/><path d="M7 11h18v24H7z" fill="#31cc1b"/><path d="M9 12v22" stroke="#a1f17a" stroke-width="2"/></svg>',
  signout: '<path d="M10 3h5v12h-5M11 9H3m0 0 3-3M3 9l3 3"/>',
};

const names = { ac: "AC", dc: "12 V", usb: "PDDC" };
const labels = { ac: "AC outlets", dc: "12 V DC outputs", usb: "USB-A and USB-C ports" };
const icon = (path: string) =>
  '<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';

const app = document.querySelector<HTMLElement>("#app")!;
app.innerHTML = `
  <section class="signin" aria-labelledby="signin-title">
    ${icons.battery}
    <h1 id="signin-title">DELTA Max</h1>
    <form autocomplete="off">
      <input id="email" type="email" aria-label="EcoFlow email" placeholder="EcoFlow email" autocomplete="off" required>
      <input id="password" type="password" aria-label="EcoFlow password" placeholder="Password" autocomplete="off" required>
      <details id="device-picker">
        <summary id="device-summary">Device: Select DELTA Max</summary>
        <label for="serial">DELTA Max serial number</label>
        <input id="serial" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32">
        <button class="select-device" type="button">Select device</button>
        <p class="error" id="device-error" role="alert" hidden></p>
      </details>
      <button class="primary" type="submit">Sign in</button>
      <p class="error" id="signin-error" role="alert" hidden></p>
    </form>
    <p class="privacy">The dashboard keeps your sign-in in memory. Closing the tab signs you out.</p>
  </section>
  <section class="dashboard" aria-labelledby="dashboard-title" hidden>
    <header>
      <div><h1 id="dashboard-title" tabindex="-1">DELTA Max</h1><span id="masked-serial"></span></div>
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
        <p class="notice" role="status" aria-atomic="true" hidden></p>
      </div>
    </div>
  </section>`;

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  return app.querySelector<T>(selector)!;
}

const form = element<HTMLFormElement>("form");
const email = element<HTMLInputElement>("#email");
const password = element<HTMLInputElement>("#password");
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
let brokerRoute: BrokerRoute | undefined;
let firstReadingReason: DiagnosticReason | undefined;
let connectionReason: DiagnosticReason | undefined;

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
  const route = brokerRoute === "differs"
    ? " Certification reported a different broker host or port. The configured browser broker is still in use."
    : "";
  return status + last + route;
}

function selectDevice() {
  const serial = serialField.value.trim();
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
  if (selectDevice()) summary.focus();
});
serialField.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    if (selectDevice()) summary.focus();
  }
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  if ((!selectedSerial || serialField.value) && !selectDevice()) {
    picker.open = true;
    serialField.focus();
    return;
  }

  const serial = selectedSerial;
  const attempt = ++signInAttempt;
  lastStage = undefined;
  brokerRoute = undefined;
  firstReadingReason = undefined;
  connectionReason = undefined;
  submit.disabled = true;
  setText(submit, "Signing in…");
  errorMessage(signinError, "");
  const secret = password.value;
  password.value = "";
  try {
    const session = await signIn(email.value.trim(), secret, fetch, stage => {
      if (attempt !== signInAttempt) return;
      showDiagnostic({ stage });
      if (stage === "sign-in") setText(submit, "Certifying broker…");
    });
    if (attempt !== signInAttempt) return;
    brokerRoute = session.route;
    device = new DeltaMax(mqttDevice(serial, session), render, Date.now, showDiagnostic);
    device.start();
    setText(element("#masked-serial"), "··· " + serial.slice(-4));
    render(device.state());
    form.reset();
    signin.hidden = true;
    dashboard.hidden = false;
    element("#dashboard-title").focus();
  } catch (error) {
    if (attempt !== signInAttempt) return;
    device?.close();
    device = undefined;
    const message = error instanceof Error && error.message.startsWith("EcoFlow ")
      ? error.message : "Could not start the EcoFlow session.";
    errorMessage(signinError, message + (lastStage ? " Last completed stage: " + stageText[lastStage] + "." : ""));
    password.focus();
  } finally {
    if (attempt === signInAttempt) resetSubmit();
  }
});

function resetSubmit() {
  submit.disabled = false;
  setText(submit, "Sign in");
}

function signOut() {
  signInAttempt++;
  resetSubmit();
  device?.close();
  device = undefined;
  selectedSerial = "";
  form.reset();
  setText(summary, "Device: Select DELTA Max");
  setText(element("#masked-serial"), "");
  picker.open = false;
  errorMessage(signinError, "");
  errorMessage(deviceError, "");
  if (!dashboard.hidden) {
    dashboard.hidden = true;
    signin.hidden = false;
    email.focus();
  }
}

const localMode = location.origin === "http://127.0.0.1:4173" && location.search === "?local=1";
if (localMode) {
  signin.hidden = true;
  dashboard.hidden = false;
  element(".signout").hidden = true;
  const connectLocal = () => {
    device = new DeltaMax(localDevice(suffix => setText(element("#masked-serial"), "··· " + suffix)), render);
    device.start();
  };
  connectLocal();
  window.addEventListener("pageshow", event => { if (event.persisted) connectLocal(); });
}
element(".signout").addEventListener("click", signOut);
window.addEventListener("pagehide", () => localMode ? device?.close() : signOut());

for (const output of OUTPUTS) {
  switches[output].addEventListener("click", () => {
    const position = device?.state().outputs[output];
    if (position === true || position === false) device?.setOutput(output, !position);
  });
}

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
