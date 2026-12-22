import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import mqttPacket from "mqtt-packet";
import { preview } from "vite";

const results = process.argv[2];
if (results) await mkdir(results, { recursive: true });
const server = await preview({ preview: { host: "127.0.0.1", port: 4173 } });
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "chrome" } : {}),
  });
  const page = await browser.newPage({
    viewport: { width: 392, height: 732 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  });
  const clock = new Date("2026-12-05T12:00:00Z");
  await page.clock.install({ time: clock });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const authCalls = [];
  const writes = [];
  const serial = "TESTDEV4821";
  const account = "1510921461278973954";
  const prefix = "/app/" + account + "/" + serial + "/thing/property";
  const telemetry = "/app/device/property/" + serial;
  let socket;
  let answerReads = true;
  let dc = 0;
  let diagnosis;
  let requests = 0;

  function publish(topic, message) {
    socket.send(mqttPacket.generate({ cmd: "publish", topic, payload: JSON.stringify(message), qos: 0 }));
  }

  await page.route(/^https:\/\/api(?:-[ae])?\.ecoflow\.com\//, async route => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "lang, content-type, authorization",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname;
    authCalls.push(path);
    if (path === "/auth/login") {
      assert.equal(request.postDataJSON().email, "test@example.invalid");
      assert.equal(request.postDataJSON().password, Buffer.from("browser-fixture-only").toString("base64"));
      return route.fulfill({ headers: { ...headers, "content-type": "application/json" },
        body: '{"message":"Success","data":{"token":"browser-test-token","user":{"userId":' + account + '}}}' });
    }
    if (path === "/iot-service/user/device") {
      assert.equal(request.headers().authorization, "Bearer browser-test-token");
      if (new URL(request.url()).hostname !== "api-a.ecoflow.com") {
        return route.fulfill({ headers, json: { code: 0, data: [] } });
      }
      return route.fulfill({ headers, json: { code: 0, data: { owned: { records: [
        { sn: "OTHERDEV123", productName: "DELTA 2 Max" },
        { deviceSn: serial, modelName: "DELTA Max" },
      ] } } } });
    }
    assert.equal(path, "/iot-auth/app/certification");
    assert.equal(request.headers().authorization, "Bearer browser-test-token");
    return route.fulfill({ headers, json: { message: "Success", data: {
      certificateAccount: "browser-test-broker", certificatePassword: "browser-test-broker-password",
      ...(diagnosis === "unidentified-snapshot" ? { url: "mqtt.ecoflow.com", port: 8883 } : {}),
      ...(diagnosis === "explicit-wss-port" ? { url: "wss://mqtt-e.ecoflow.com:443/mqtt" } : {}),
    } } });
  });

  await page.routeWebSocket(/wss:\/\/mqtt(?:-e)?\.ecoflow\.com(?::8084)?\/mqtt$/, ws => {
    const expected = diagnosis === "unidentified-snapshot" ? "wss://mqtt.ecoflow.com:8084/mqtt"
      : diagnosis === "explicit-wss-port" ? "wss://mqtt-e.ecoflow.com/mqtt" : "wss://mqtt-e.ecoflow.com:8084/mqtt";
    assert.equal(ws.url(), expected);
    socket = ws;
    const parser = mqttPacket.parser();
    ws.onMessage(message => parser.parse(Buffer.from(message)));
    parser.on("packet", packet => {
      switch (packet.cmd) {
        case "connect":
          if (diagnosis === "connection-unavailable") {
            ws.close();
            break;
          }
          assert.equal(packet.username, "browser-test-broker");
          assert.equal(packet.password.toString(), "browser-test-broker-password");
          ws.send(mqttPacket.generate({
            cmd: "connack", returnCode: diagnosis === "connection-denied" ? 5 : 0, sessionPresent: false,
          }));
          break;
        case "subscribe":
          assert.deepEqual(packet.subscriptions.map(item => item.topic), [telemetry, prefix + "/get_reply"]);
          ws.send(mqttPacket.generate({
            cmd: "suback", messageId: packet.messageId, granted: diagnosis === "subscription-denied" ? [0x80, 0x80] : [0, 0],
          }));
          break;
        case "publish": {
          const message = JSON.parse(packet.payload.toString());
          if (packet.topic === prefix + "/set") writes.push(message.params);
          else if (packet.topic === prefix + "/get") {
            requests++;
            if (!answerReads || diagnosis === "pending") break;
            const quotaMap = {
              "ems.lcdShowSoc": diagnosis ? 67 : 78, "inv.cfgAcEnabled": 1, "mppt.carState": dc, "pd.dcOutState": 1,
            };
            if (diagnosis === "untimestamped-live") {
              publish(telemetry, { params: quotaMap });
            } else {
              if (diagnosis === "wrong-output-before-battery") {
                publish(telemetry, { sn: "OTHERDEV123", params: { "pd.dcOutState": 1 } });
              }
              if (diagnosis === "offline-output-before-battery") {
                publish(telemetry, { params: { "pd.dcOutState": 1 }, data: { sn: serial, online: 0 } });
              }
              if (diagnosis === "offline-snapshot-before-battery") {
                publish(prefix + "/get_reply", { id: message.id, data: { sn: serial, online: 0 } });
              }
              const unidentified = ["unidentified-snapshot", "wrong-output-before-battery",
                "offline-output-before-battery", "offline-snapshot-before-battery", "explicit-wss-port"].includes(diagnosis);
              const id = unidentified ? undefined : message.id;
              const timestamp = diagnosis === "stale" ? 1_700_000_000_000 : diagnosis === "invalid-time" ? "invalid" : undefined;
              const sn = diagnosis === "wrong-device" ? "OTHERDEV123" : serial;
              publish(prefix + "/get_reply", { id, data: {
                timestamp, sn, online: diagnosis === "offline" ? 0 : 1, quotaMap: diagnosis === "offline" ? undefined : quotaMap,
              } });
              if (diagnosis === "wrong-device") {
                publish(prefix + "/get_reply", { id, data: { sn: serial, online: 0 } });
              }
            }
          }
          break;
        }
        case "pingreq":
          ws.send(mqttPacket.generate({ cmd: "pingresp" }));
          break;
      }
    });
  });

  const address = server.httpServer.address();
  await page.goto("http://127.0.0.1:" + address.port + "/dEcoFlow/");
  const screenshot = async name => {
    if (results) await page.screenshot({ path: join(results, name + ".png"), animations: "disabled" });
  };
  const waitFor = text => page.getByText(text, { exact: false }).first().waitFor({ state: "visible" });
  const ac = page.getByRole("switch", { name: "AC outlets", exact: true });
  const dcSwitch = page.getByRole("switch", { name: "12 V DC outputs", exact: true });
  const usb = page.getByRole("switch", { name: "USB-A and USB-C ports", exact: true });
  const outputStates = () => page.locator(".switch").evaluateAll(buttons =>
    buttons.map(button => [button.dataset.output, button.getAttribute("aria-checked"), button.getAttribute("aria-disabled")]));
  await page.emulateMedia({ colorScheme: "dark" });
  const day = page.getByRole("button", { name: "Switch to day mode" });
  const night = page.getByRole("button", { name: "Switch to night mode" });
  await day.click();
  await page.reload();
  await night.waitFor();
  await screenshot("job190-sign-in");
  await page.getByLabel("EcoFlow email").fill("test@example.invalid");
  await page.getByLabel("EcoFlow password").fill("browser-fixture-only");
  await page.getByRole("button", { name: "Sign in" }).click();
  await waitFor("Live · updated");
  assert.deepEqual(authCalls, ["/auth/login", "/iot-auth/app/certification",
    "/iot-service/user/device", "/iot-service/user/device", "/iot-service/user/device"]);
  assert.deepEqual(await outputStates(), [["ac", "true", "false"], ["dc", "false", "false"], ["usb", "true", "false"]]);
  assert.deepEqual(await page.locator(".switch-graphic").evaluateAll(graphics =>
    graphics.map(graphic => getComputedStyle(graphic).filter)), ["none", "grayscale(1)", "none"]);
  assert(await page.getByRole("img", { name: "Battery: 78%" }).isVisible());
  assert.equal(await page.locator("#masked-serial").textContent(), "··· 4821");
  assert.equal(await page.getByLabel("EcoFlow password").inputValue(), "");
  assert.equal(await page.getByLabel("DELTA Max serial number").inputValue(), "");
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem("dEcoFlow.rememberedSession"),
    sessionStorage.length, document.cookie]), [null, 0, ""]);
  for (const button of [ac, dcSwitch, usb, page.getByRole("button", { name: "Sign out" })]) {
    const bounds = await button.boundingBox();
    assert(bounds.width >= 48 && bounds.height >= 48);
  }
  await screenshot("job190-live");
  const beforeTheme = await outputStates();
  await night.click();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
  assert.deepEqual(await outputStates(), beforeTheme);
  await screenshot("night-live");
  await day.click();

  answerReads = false;
  await page.clock.fastForward(46_000);
  await waitFor("Stale · last reading");
  assert.deepEqual(await outputStates(), [["ac", "false", "true"], ["dc", "false", "true"], ["usb", "false", "true"]]);
  assert(await page.getByRole("img", { name: "Last known battery: 78%" }).isVisible());
  await ac.press("Space");
  assert.equal(writes.length, 0);
  await ac.blur();
  await screenshot("job190-stale");

  const observedAt = await page.evaluate(() => Date.now());
  publish(telemetry, { timestamp: observedAt, params: {
    "ems.lcdShowSoc": 78, "inv.cfgAcEnabled": 1, "mppt.carState": 0, "pd.dcOutState": 1,
  } });
  await waitFor("Live · updated");
  const switchY = (await dcSwitch.boundingBox()).y;
  await dcSwitch.press("Space");
  await waitFor("Waiting for the DELTA Max");
  assert.equal((await dcSwitch.boundingBox()).y, switchY);
  assert((await page.locator(".notice").boundingBox()).y < switchY);
  assert.deepEqual(writes, [{ id: 81, enabled: 1 }]);
  assert.equal(await usb.getAttribute("aria-disabled"), "true");
  await dcSwitch.blur();
  await screenshot("job190-pending");

  publish(telemetry, { sn: "OTHERDEV123", params: { "mppt.carState": 1 } });
  publish(telemetry, { params: { "pd.dcOutState": 1 } });
  assert.equal(await page.locator(".notice").getAttribute("data-kind"), "pending");
  dc = 1;
  publish(telemetry, { params: { "mppt.carState": dc } });
  await waitFor("confirmed by the device");
  assert.equal((await dcSwitch.boundingBox()).y, switchY);
  assert.equal(await dcSwitch.getAttribute("aria-checked"), "true");
  assert.equal(await dcSwitch.locator(".switch-graphic").evaluate(graphic =>
    getComputedStyle(graphic).filter), "none");
  await screenshot("job190-confirmed");
  await page.clock.fastForward(30_250);
  await page.locator(".notice").waitFor({ state: "hidden" });
  assert.equal(await dcSwitch.getAttribute("aria-checked"), "true");
  assert.equal((await dcSwitch.boundingBox()).y, switchY);

  dc = 0;
  publish(telemetry, { params: { "mppt.carState": dc } });
  await page.waitForFunction(() => document.querySelector('[data-output="dc"]').getAttribute("aria-checked") === "false");
  assert.equal(await page.locator(".notice").isVisible(), false);
  await dcSwitch.press("Enter");
  await waitFor("Waiting for the DELTA Max");
  await page.clock.fastForward(12_100);
  await waitFor("wasn’t confirmed");
  assert.equal((await dcSwitch.boundingBox()).y, switchY);
  assert.equal(await dcSwitch.getAttribute("aria-checked"), "false");
  assert.deepEqual(writes, [{ id: 81, enabled: 1 }, { id: 81, enabled: 1 }]);
  await dcSwitch.blur();
  await screenshot("job190-failed");

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  assert.equal(await page.locator("#device-summary").textContent(), "Device: Detect automatically");
  assert.equal(await page.evaluate(() => localStorage.getItem("dEcoFlow.rememberedSession")), null);
  assert.deepEqual(pageErrors, []);
  console.log("Mobile browser passed sign-in, live, stale, pending, confirmed and failed states.");

  const cases = [
    ["connection-denied", "The broker denied the connection.", "Broker certification complete", 0],
    ["connection-unavailable", "The broker connection is unavailable.", "Broker certification complete", 0],
    ["subscription-denied", "The broker denied the device subscription.", "Broker connected", 0],
    ["pending", "Waiting for a battery reading…", "Battery snapshot requested", 1],
    ["offline", "EcoFlow reports the device is offline.", "Battery snapshot requested", 1],
    ["untimestamped-live", "Reading rejected: no observation timestamp.", "Battery snapshot requested", 1],
    ["unidentified-snapshot", "Reading rejected: no matching snapshot request ID.", "Battery snapshot requested", 1],
    ["wrong-output-before-battery", "Reading rejected: no matching snapshot request ID.", "Battery snapshot requested", 1],
    ["offline-output-before-battery", "Reading rejected: no matching snapshot request ID.", "Battery snapshot requested", 1],
    ["offline-snapshot-before-battery", "Reading rejected: no matching snapshot request ID.", "Battery snapshot requested", 1],
    ["explicit-wss-port", "Reading rejected: no matching snapshot request ID.", "Battery snapshot requested", 1],
    ["stale", "Reading rejected: the observation is stale.", "Battery snapshot requested", 1],
    ["wrong-device", "Reading rejected: it identifies a different device.", "Battery snapshot requested", 1],
    ["invalid-time", "Reading rejected: the observation timestamp is invalid.", "Battery snapshot requested", 1],
    ["matching-snapshot", "Live · updated", null, 1],
  ];
  answerReads = true;
  const beforeReturning = authCalls.length;
  await page.getByLabel("EcoFlow email").fill("test@example.invalid");
  await page.getByLabel("EcoFlow password").fill("browser-fixture-only");
  await page.getByRole("checkbox", { name: "Keep me signed in on this browser" }).check();
  await page.getByRole("button", { name: "Sign in" }).click();
  await waitFor("Live · updated");
  assert.deepEqual(authCalls.slice(beforeReturning), ["/auth/login", "/iot-auth/app/certification"]);
  const saved = await page.evaluate(() => localStorage.getItem("dEcoFlow.rememberedSession"));
  assert(saved);
  assert(!saved.includes("browser-fixture-only") && !saved.includes("browser-test-broker-password"));
  const beforeReload = authCalls.length;
  await page.reload();
  await waitFor("Live · updated");
  assert.deepEqual(authCalls.slice(beforeReload), ["/iot-auth/app/certification"]);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("dEcoFlow.rememberedSession")), null);
  for (const [scenario, text, stage, requestCount] of cases) {
    diagnosis = scenario;
    const firstRequest = requests;
    const firstWrite = writes.length;
    await page.getByLabel("EcoFlow email").fill("test@example.invalid");
    await page.getByLabel("EcoFlow password").fill("browser-fixture-only");
    await page.locator("#device-summary").click();
    await page.getByLabel("DELTA Max serial number").fill(serial);
    await page.getByRole("button", { name: "Select device" }).click();
    await page.getByRole("button", { name: "Sign in" }).click();
    await waitFor(text);
    const status = await page.locator("#connection").textContent();
    if (stage) {
      assert(status.includes("Last completed stage: " + stage), scenario + " stage");
      assert.deepEqual(await outputStates(), [["ac", "false", "true"], ["dc", "false", "true"], ["usb", "false", "true"]]);
      await ac.press("Space");
      await dcSwitch.press("Enter");
      await usb.press("Space");
    } else {
      assert(await page.getByRole("img", { name: "Battery: 67%" }).isVisible());
    }
    for (const sensitive of [serial, "OTHERDEV123", "browser-test-token", "browser-test-broker",
      "browser-fixture-only", "untrusted-broker.example.invalid", "8883", "mqtt-e.ecoflow.com", ":443"]) {
      assert(!status.includes(sensitive), scenario + " diagnostic disclosure");
    }
    assert.equal(requests - firstRequest, requestCount, scenario + " snapshot requests");
    assert.equal(writes.length - firstWrite, 0, scenario + " broker writes");
    if (["connection-denied", "unidentified-snapshot", "matching-snapshot"].includes(scenario)) {
      await screenshot("job190-diag-" + scenario);
    }
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("button", { name: "Sign in" }).waitFor();
  }
  assert.deepEqual(pageErrors, []);
  console.log("First-reading diagnostics distinguished all " + cases.length + " simulator cases with zero writes.");
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
}
