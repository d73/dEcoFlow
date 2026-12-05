import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  BATTERY_STALE_MS, COMMAND_POLL_MS, COMMAND_TIMEOUT_MS, DeltaMax,
  type DeviceEvents, type DeviceTransport,
} from "../src/device.ts";

function simulate(t: TestContext) {
  let events!: DeviceEvents;
  const writes: boolean[] = [];
  const snapshots: boolean[] = [];
  let now = 0;
  const transport: DeviceTransport = {
    start(callbacks) { events = callbacks; events.connected(); },
    close() {},
    snapshot(forCommand) { snapshots.push(forCommand); },
    writeAc(enabled) { writes.push(enabled); },
  };
  const device = new DeltaMax(transport, () => {}, () => now);
  device.start();
  t.after(() => device.close());
  return {
    device, events, writes, snapshots,
    advance(ms: number) { now += ms; device.tick(); },
  };
}

test("battery updates and becomes stale independent of AC-only traffic", t => {
  const { device, events, advance } = simulate(t);
  assert.equal(device.state().battery, null);
  assert.equal(device.state().stale, true);
  assert.equal(device.setAc(true), false);
  events.reading({ battery: 76 });
  assert.equal(device.state().battery, 76);
  advance(BATTERY_STALE_MS - 1);
  events.reading({ ac: false });
  assert.equal(device.state().stale, false);
  advance(1);
  assert.equal(device.state().stale, true);
  assert.equal(device.setAc(true), false);
});

test("AC on and off each require a matching new snapshot for the command", t => {
  const { device, events, writes, snapshots, advance } = simulate(t);
  events.reading({ battery: 50, ac: false });
  assert.equal(device.setAc(true), true);
  assert.equal(device.setAc(false), false);
  events.reading({ ac: true });
  assert.equal(device.state().command.status, "pending");
  advance(COMMAND_POLL_MS);
  assert.equal(snapshots.at(-1), true);
  events.reading({ ac: false, confirmsCommand: true });
  assert.equal(device.state().command.status, "pending");
  events.reading({ ac: true, confirmsCommand: true });
  assert.deepEqual(device.state().command, { status: "confirmed", enabled: true });
  assert.equal(device.setAc(false), true);
  advance(COMMAND_POLL_MS);
  events.reading({ ac: false, confirmsCommand: true });
  assert.deepEqual(device.state().command, { status: "confirmed", enabled: false });
  assert.deepEqual(writes, [true, false]);
});

test("missing and mismatched observations fail at the deadline", t => {
  const { device, events, advance } = simulate(t);
  events.reading({ battery: 50 });
  device.setAc(true);
  events.reading({ ac: false, confirmsCommand: true });
  advance(COMMAND_TIMEOUT_MS);
  events.reading({ ac: true, confirmsCommand: true });
  assert.deepEqual(device.state().command, { status: "failed", enabled: true });
  device.setAc(false);
  advance(COMMAND_TIMEOUT_MS);
  assert.deepEqual(device.state().command, { status: "failed", enabled: false });
});

test("disconnect fails the pending write and reconnect requests only a new snapshot", t => {
  const { device, events, snapshots, writes } = simulate(t);
  events.reading({ battery: 50 });
  device.setAc(true);
  events.disconnected();
  assert.equal(device.state().stale, true);
  assert.equal(device.state().command.status, "failed");
  events.connected();
  assert.equal(device.state().stale, true);
  assert.deepEqual(snapshots, [false, false]);
  assert.deepEqual(writes, [true]);
});
