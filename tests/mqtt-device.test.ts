import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { IClientOptions, MqttClient } from "mqtt";
import { mqttDevice } from "../src/mqtt-device.ts";
import type { Reading } from "../src/device.ts";

test("the simulated broker accepts scoped snapshots and never receives a replayed AC write", () => {
  const serial = "TEST0001";
  const path = "/app/42/" + serial + "/thing/property";
  const telemetry = "/app/device/property/" + serial;
  const messages: Array<{ topic: string; payload: Record<string, unknown>; qos: number }> = [];
  const readings: Reading[] = [];

  class SimulatedBroker extends EventEmitter {
    connected = true;
    subscribe(topics: string[], options: { qos: number }, done: (error: null, grants: { qos: number }[]) => void) {
      assert.deepEqual(topics, [telemetry, path + "/get_reply"]);
      done(null, topics.map(() => ({ qos: options.qos })));
    }
    publish(topic: string, payload: string, options: { qos: number; retain: boolean }) {
      assert.equal(options.retain, false);
      messages.push({ topic, payload: JSON.parse(payload), qos: options.qos });
    }
    end() { this.connected = false; }
    receive(source: string, payload: object, retain = false) {
      this.emit("message", source, Buffer.from(JSON.stringify(payload)), { retain, dup: false });
    }
  }

  const broker = new SimulatedBroker();
  const device = mqttDevice(serial, { userId: "42", username: "demo", password: "example" }, (options: IClientOptions) => {
    assert.equal(options.queueQoSZero, false);
    assert.equal(options.clean, true);
    return broker as unknown as MqttClient;
  });
  device.start({
    connected() { device.snapshot(false); },
    disconnected() {},
    reading(reading) { readings.push(reading); },
  });
  broker.emit("connect");
  assert.equal(messages[0].topic, path + "/get");
  broker.receive(telemetry, { params: { "ems.lcdShowSoc": 56 } });
  assert.equal(readings.at(-1)?.battery, 56);
  broker.receive(telemetry, { sn: "OTHER001", params: { "ems.lcdShowSoc": 90 } });
  broker.receive(telemetry, { params: { "ems.lcdShowSoc": 90 } }, true);
  broker.receive("/app/device/property/OTHER001", { params: { "ems.lcdShowSoc": 90 } });
  broker.receive(path + "/get_reply", { data: { sn: "OTHER001", quotaMap: { "ems.lcdShowSoc": 99 } } });
  broker.receive(path + "/get_reply", { data: { online: 0, quotaMap: { "ems.lcdShowSoc": 99 } } });
  broker.receive(telemetry, { timestamp: Date.now() - 100_000, params: { "ems.lcdShowSoc": 99 } });
  assert.equal(readings.length, 1);

  device.writeOutput("ac", true);
  assert.deepEqual(messages[1].payload.params, { id: 66, enabled: 1 });
  assert.equal(messages[1].qos, 0);
  device.snapshot(true);
  const snapshotId = messages[2].payload.id;
  const quota = { quotaMap: { "inv.cfgAcEnabled": 1 } };
  broker.receive(path + "/get_reply", { id: 3, data: quota });
  assert.equal(readings.at(-1)?.readback, false);
  broker.receive(path + "/get_reply", { id: String(snapshotId), data: quota });
  assert.equal(readings.at(-1)?.readback, true);
  broker.receive(path + "/get_reply", { id: snapshotId, data: quota });
  assert.equal(readings.at(-1)?.readback, false);
  const observedAt = Date.now() - 1_000;
  broker.receive(telemetry, { timestamp: observedAt, params: { "inv.cfgAcEnabled": 1 } });
  assert.equal(readings.at(-1)?.observedAt, observedAt);
  broker.receive(telemetry, { params: { "inv.cfgAcEnabled": 1 } });
  assert.equal(readings.at(-1)?.readback, true);

  broker.connected = false;
  broker.emit("close");
  assert.throws(() => device.writeOutput("ac", false), /disconnected/);
  broker.connected = true;
  broker.emit("connect");
  assert.deepEqual(messages.map(message => message.topic), [path + "/get", path + "/set", path + "/get", path + "/get"]);
  device.writeOutput("dc", false);
  device.writeOutput("usb", true);
  assert.deepEqual(messages.at(-2)?.payload.params, { id: 81, enabled: 0 });
  assert.deepEqual(messages.at(-1)?.payload.params, { id: 34, enabled: 1 });
  broker.receive(telemetry, { params: { "inv.cfgAcEnabled": 0, "mppt.carState": 1, "pd.dcOutState": 0 } });
  assert.deepEqual(readings.at(-1)?.outputs, { ac: false, dc: true, usb: false });
  device.close();
});
