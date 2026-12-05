import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { MqttClient } from "mqtt";
import { DeltaMax, OUTPUTS, type Output } from "../src/device.ts";
import { mqttDevice } from "../src/mqtt-device.ts";

const serial = "TESTDEV4821";
const topic = "/app/device/property/" + serial;
const snapshot = "/app/42/" + serial + "/thing/property/get_reply";
const setReply = "/app/42/" + serial + "/thing/property/set_reply";
const quota = { ac: "inv.cfgAcEnabled", dc: "mppt.carState", usb: "pd.dcOutState" };
const allOff = { "ems.lcdShowSoc": 78, "inv.cfgAcEnabled": 0, "mppt.carState": 0, "pd.dcOutState": 0 };

function simulate(t: TestContext, registerClock = (clock: () => number) => { t.mock.method(Date, "now", clock); }) {
  let now = 1_800_000_000_000;
  registerClock(() => now);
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
    input(kind: "live" | "snapshot" | "set", values: object, timestamp?: number | null, nestedTime?: number | null) {
      const path = kind === "live" ? topic : kind === "snapshot" ? snapshot : setReply;
      broker.receive(path, { id: readId, timestamp, params: values, data: { timestamp: nestedTime, sn: serial, quotaMap: values } });
    },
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

test("observation-time and write eligibility matrix for all MQTT inputs and outputs", t => {
  const kinds = ["live", "snapshot", "set"] as const;
  const timestamps = ["absent", "before", "after", "invalid"] as const;
  let currentTime = () => 0;
  t.mock.method(Date, "now", () => currentTime());

  for (const kind of kinds) for (const envelope of timestamps) for (const nested of timestamps) for (const output of OUTPUTS) {
    const sim = simulate(t, clock => { currentTime = clock; });
    const row = [kind, envelope, nested, output].join(" / ");
    const selected = nested === "absent" ? envelope : nested;
    const field = { "ems.lcdShowSoc": 88, [quota[output]]: 1 };
    const values = { absent: undefined, before: sim.time() + 8_000, after: sim.time() + 12_000, invalid: null };

    sim.advance(15_000);
    sim.input(kind, field, values[envelope], values[nested]);
    const qualifies = kind !== "set" && selected !== "invalid" && (selected !== "absent" || kind === "snapshot");
    assert.equal(sim.device.state().stale, !qualifies, row + " initial freshness");
    assert.equal(sim.device.state().batteryAt, qualifies ? values[selected] ?? sim.time() : null, row + " initial observation");
    assert.equal(sim.device.state().outputs[output], qualifies ? true : null, row + " initial position");
    if (!qualifies) {
      assert.equal(sim.device.setOutput(output, false), false, row + " must remain paused");
      assert.equal(sim.writes.length, 0, row + " must produce zero writes while paused");
    }

    // Start a new connection so the pre-write baseline is independent of the first phase.
    sim.reconnect();
    sim.snapshotReply(allOff);
    const sentAt = sim.time() + 6_000;
    sim.advance(6_000);
    assert.equal(sim.device.setOutput(output, true), true, row + " explicitly requested write");
    sim.advance(2_000);
    const report = { absent: undefined, before: sentAt - 5_000, after: sentAt + 1_000, invalid: null };
    sim.input(kind, field, report[envelope], report[nested]);
    const accepted = kind !== "set" && selected !== "invalid";
    const confirms = accepted && selected !== "before";
    assert.equal(sim.device.state().battery, accepted ? 88 : 78, row + " reported battery value");
    assert.equal(sim.device.state().batteryAt, accepted ? report[selected] ?? sim.time() : sentAt - 6_000, row + " report age");
    assert.equal(sim.device.state().command.status, confirms ? "confirmed" : "pending", row + " command");
    assert.equal(sim.writes.length, 1, row + " only the explicit write");

    if (!confirms) {
      sim.advance(1_000);
      sim.telemetry(field, sim.time());
      assert.equal(sim.device.state().command.status, "confirmed", row + " subsequent fresh match");
      assert.equal(sim.writes.length, 1, row + " no retry");
    }
    sim.device.close();
  }
});
