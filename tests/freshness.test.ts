import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { MqttClient } from "mqtt";
import { DeltaMax, OUTPUTS, type Output } from "../src/device.ts";
import { mqttDevice } from "../src/mqtt-device.ts";

const serial = "TESTDEV4821";
const topic = "/app/device/property/" + serial;
const snapshot = "/app/42/" + serial + "/thing/property/get_reply";
const quota = { ac: "inv.cfgAcEnabled", dc: "mppt.carState", usb: "pd.dcOutState" };
const allOff = { "ems.lcdShowSoc": 78, "inv.cfgAcEnabled": 0, "mppt.carState": 0, "pd.dcOutState": 0 };

function simulate(t: TestContext) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  let readId: number;
  const writes: string[] = [];
  class Broker extends EventEmitter {
    connected = true;
    subscribe(topics: string[], options: { qos: number }, done: (error: null, grants: { qos: number }[]) => void) {
      done(null, topics.map(() => ({ qos: options.qos })));
    }
    publish(path: string, data: string) {
      if (path.endsWith("/get")) readId = JSON.parse(data).id;
      if (path.endsWith("/set")) writes.push(data);
    }
    end() { this.connected = false; }
    receive(path: string, value: object) {
      this.emit("message", path, Buffer.from(JSON.stringify(value)), { retain: false, dup: false });
    }
  }
  const broker = new Broker();
  const transport = mqttDevice(serial, { userId: "42", username: "demo", password: "example" },
    () => broker as unknown as MqttClient);
  const device = new DeltaMax(transport, () => {});
  device.start();
  t.after(() => device.close());
  broker.emit("connect");
  return {
    device,
    writes,
    readId: () => readId,
    time: () => now,
    reconnect() {
      broker.emit("close");
      broker.emit("connect");
    },
    advance(ms: number) { now += ms; device.tick(); },
    telemetry(params: object, timestamp?: number) { broker.receive(topic, { timestamp, params }); },
    reply(output: Output, timestamp?: number, envelopeTime?: number) {
      broker.receive(snapshot, { id: readId, timestamp: envelopeTime, data: { timestamp, sn: serial, quotaMap: { [quota[output]]: 1 } } });
    },
    snapshotReply(quotaMap: object, id = readId, timestamp?: number, envelopeTime?: number) {
      broker.receive(snapshot, { id, timestamp: envelopeTime, data: { timestamp, sn: serial, quotaMap } });
    },
  };
}

test("delivery delay does not extend battery or output freshness", t => {
  const sim = simulate(t);
  sim.advance(45_000);
  const observedAt = sim.time() - 44_000;
  sim.telemetry(allOff, observedAt / 1_000);
  assert.equal(sim.device.state().stale, false);
  sim.advance(2_100);
  assert.equal(sim.device.state().stale, true);
  for (const output of OUTPUTS) assert.equal(sim.device.setOutput(output, true), false);
  sim.telemetry({ "ems.lcdShowSoc": 80 }, sim.time());
  assert.equal(sim.device.state().stale, false);
  assert.deepEqual(sim.device.state().outputs, { ac: null, dc: null, usb: null });
  for (const output of OUTPUTS) assert.equal(sim.device.setOutput(output, true), false);
});

test("older reports cannot replace a newer battery or output position", t => {
  const sim = simulate(t);
  sim.advance(2_000);
  const observedAt = sim.time() - 1_000;
  sim.telemetry(allOff, observedAt);
  sim.telemetry({ "ems.lcdShowSoc": 20, "inv.cfgAcEnabled": 1, "mppt.carState": 1, "pd.dcOutState": 1 }, observedAt - 1);
  assert.equal(sim.device.state().battery, 78);
  assert.deepEqual(sim.device.state().outputs, { ac: false, dc: false, usb: false });
});

for (const output of OUTPUTS) {
  test(output + " ignores matching snapshots with pre-write timestamps", t => {
    const sim = simulate(t);
    sim.advance(7_000);
    sim.telemetry(allOff, sim.time() - 6_000);
    const sentAt = sim.time();
    assert.equal(sim.device.setOutput(output, true), true);
    sim.advance(2_000);
    sim.reply(output, sentAt - 5_000);
    assert.equal(sim.device.state().command.status, "pending");
    sim.advance(2_000);
    sim.reply(output, sentAt);
    assert.equal(sim.device.state().command.status, "pending");
    sim.advance(2_000);
    sim.reply(output, sentAt + 1_000);
    assert.deepEqual(sim.device.state().command, { status: "confirmed", output, enabled: true });
  });
}

test("an untimestamped session snapshot qualifies at receipt time and a correlated response can confirm", t => {
  const sim = simulate(t);
  sim.snapshotReply(allOff);
  assert.equal(sim.device.state().batteryAt, sim.time());
  assert.equal(sim.device.setOutput("ac", true), true);
  sim.advance(2_000);
  sim.reply("ac");
  assert.equal(sim.device.state().command.status, "confirmed");
});

test("reconnect keeps older buffered telemetry from unlocking switches", t => {
  const sim = simulate(t);
  sim.advance(2_000);
  const observedAt = sim.time() - 1_000;
  sim.telemetry(allOff, observedAt);
  sim.reconnect();
  sim.advance(1_000);
  sim.telemetry(allOff, observedAt - 1);
  assert.equal(sim.device.state().stale, true);
  sim.telemetry({ "ems.lcdShowSoc": 79 }, sim.time());
  assert.deepEqual(sim.device.state().outputs, { ac: null, dc: null, usb: null });
});

test("a future timestamp cannot make a report fresh or confirm a switch", t => {
  const sim = simulate(t);
  sim.telemetry(allOff, sim.time() + 10_000);
  assert.equal(sim.device.state().stale, true);
  sim.snapshotReply(allOff);
  assert.equal(sim.device.setOutput("ac", true), true);
  sim.advance(2_000);
  sim.reply("ac", sim.time() + 10_000);
  assert.equal(sim.device.state().command.status, "pending");
});

test("reconnect rejects repeated, delayed and previous-session reports before any writes", t => {
  const sim = simulate(t);
  sim.advance(2_000);
  const observedAt = sim.time();
  sim.telemetry(allOff, observedAt);
  assert.equal(sim.device.state().stale, false);
  sim.advance(15_000);
  const previousRead = sim.readId();
  const connectionTime = sim.time();
  sim.reconnect();
  sim.advance(1_000);

  sim.telemetry(allOff, observedAt);
  assert.equal(sim.device.state().stale, true);
  sim.telemetry(allOff, connectionTime - 1);
  sim.snapshotReply(allOff, previousRead);
  sim.telemetry(allOff);
  assert.equal(sim.device.state().stale, true);
  assert.deepEqual(sim.device.state().outputs, { ac: null, dc: null, usb: null });
  for (const output of OUTPUTS) assert.equal(sim.device.setOutput(output, true), false);
  assert.deepEqual(sim.writes, []);

  sim.telemetry({ "ems.lcdShowSoc": 79 }, sim.time());
  assert.equal(sim.device.state().stale, false);
  for (const output of OUTPUTS) assert.equal(sim.device.setOutput(output, true), false);
  sim.snapshotReply({ "mppt.carState": 0 });
  assert.deepEqual(sim.device.state().outputs, { ac: null, dc: false, usb: null });
  assert.equal(sim.device.setOutput("ac", true), false);
  assert.equal(sim.device.setOutput("usb", true), false);
  assert.equal(sim.device.setOutput("dc", true), true);
  assert.equal(sim.writes.length, 1);
});

for (const output of OUTPUTS) {
  test(output + " uses the snapshot observation time ahead of the reply envelope time", t => {
    const sim = simulate(t);
    sim.snapshotReply(allOff);
    sim.advance(7_000);
    const sentAt = sim.time();
    assert.equal(sim.device.setOutput(output, true), true);
    sim.advance(2_000);
    sim.reply(output, sentAt - 5_000, sim.time());
    assert.equal(sim.device.state().command.status, "pending");
    sim.advance(2_000);
    sim.reply(output, 42, sim.time());
    assert.equal(sim.device.state().command.status, "pending");
    sim.advance(2_000);
    sim.reply(output, sentAt + 1_000, sim.time());
    assert.deepEqual(sim.device.state().command, { status: "confirmed", output, enabled: true });
  });
}

test("the first connection also requires fresh per-field observations or a correlated snapshot", t => {
  const sim = simulate(t);
  sim.telemetry(allOff, sim.time());
  sim.snapshotReply(allOff, sim.readId() + 1);
  assert.equal(sim.device.state().stale, true);
  for (const output of OUTPUTS) assert.equal(sim.device.setOutput(output, true), false);
  assert.deepEqual(sim.writes, []);

  sim.advance(1_000);
  sim.telemetry({ "ems.lcdShowSoc": 79, "inv.cfgAcEnabled": 0 }, sim.time());
  assert.equal(sim.device.state().stale, false);
  assert.deepEqual(sim.device.state().outputs, { ac: false, dc: null, usb: null });
  assert.equal(sim.device.setOutput("ac", true), true);
});

test("snapshot freshness uses the nested observation instead of the wrapper timestamp", t => {
  const sim = simulate(t);
  sim.advance(15_000);
  sim.advance(31_000);
  sim.snapshotReply(allOff, sim.readId(), sim.time() - 45_000, sim.time());
  assert.equal(sim.device.state().stale, true);
  assert.equal(sim.device.state().battery, null);

  sim.snapshotReply(allOff, sim.readId(), sim.time(), sim.time() + 1_000);
  assert.equal(sim.device.state().stale, false);
  assert.equal(sim.device.state().batteryAt, sim.time());
});
