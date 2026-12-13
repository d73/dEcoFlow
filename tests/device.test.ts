import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  BATTERY_STALE_MS, COMMAND_POLL_MS, COMMAND_TIMEOUT_MS, DeltaMax, OUTPUTS,
  type DeviceEvents, type DeviceTransport, type Output,
} from "../src/device.ts";

function simulate(t: TestContext) {
  let events!: DeviceEvents;
  const writes: Array<[Output, boolean]> = [];
  const snapshots: boolean[] = [];
  let now = 0;
  const transport: DeviceTransport = {
    start(callbacks) { events = callbacks; events.connected(); },
    close() {},
    snapshot(forCommand) { snapshots.push(forCommand); },
    writeOutput(output, enabled) { writes.push([output, enabled]); },
  };
  const device = new DeltaMax(transport, () => {}, () => now);
  device.start();
  t.after(() => device.close());
  return { device, events, writes, snapshots, advance(ms: number) { now += ms; device.tick(); } };
}

test("all switches pause when battery is stale and each requires a known position", t => {
  const { device, events, advance } = simulate(t);
  assert.equal(device.state().battery, null);
  assert.equal(device.state().stale, true);
  events.reading({ sessionSnapshot: true, battery: 76, outputs: { ac: false } });
  assert.equal(device.state().battery, 76);
  assert.equal(device.setOutput("dc", true), false);
  advance(BATTERY_STALE_MS - 1);
  events.reading({ sessionSnapshot: true, outputs: { dc: false, usb: false } });
  assert.equal(device.state().stale, false);
  advance(1);
  assert.equal(device.state().stale, true);
  for (const output of OUTPUTS) assert.equal(device.setOutput(output, true), false);
});

for (const output of OUTPUTS) {
  test(output + " confirms both directions only from a fresh report for that output", t => {
    const { device, events, writes, snapshots, advance } = simulate(t);
    const other = output === "ac" ? "dc" : "ac";
    events.reading({ sessionSnapshot: true, battery: 50, outputs: { [output]: false, [other]: false } });
    assert.equal(device.setOutput(output, true), true);
    assert.equal(device.setOutput(other, true), false);
    events.reading({ outputs: { [output]: true } });
    assert.equal(device.state().command.status, "pending");
    advance(COMMAND_POLL_MS);
    assert.equal(snapshots.at(-1), true);
    events.reading({ outputs: { [output]: false, [other]: true }, readback: true });
    assert.equal(device.state().command.status, "pending");
    events.reading({ outputs: { [output]: true }, readback: true });
    assert.deepEqual(device.state().command, { status: "confirmed", output, enabled: true });
    assert.equal(device.setOutput(output, false), true);
    advance(COMMAND_POLL_MS);
    events.reading({ outputs: { [output]: false }, readback: true });
    assert.deepEqual(device.state().command, { status: "confirmed", output, enabled: false });
    assert.deepEqual(writes, [[output, true], [output, false]]);
  });
}

test("timeout returns to the reported position and a late report cannot confirm", t => {
  const { device, events, writes, advance } = simulate(t);
  events.reading({ sessionSnapshot: true, battery: 50, outputs: { dc: false } });
  device.setOutput("dc", true);
  events.reading({ outputs: { dc: false }, readback: true });
  advance(COMMAND_TIMEOUT_MS);
  assert.equal(device.state().outputs.dc, false);
  assert.deepEqual(device.state().command, { status: "failed", output: "dc", enabled: true });
  events.reading({ outputs: { dc: true }, readback: true });
  assert.equal(device.state().outputs.dc, true);
  assert.equal(device.state().command.status, "failed");
  assert.deepEqual(writes, [["dc", true]]);
});

test("disconnect fails the pending write and reconnect requests only a fresh snapshot", t => {
  const { device, events, snapshots, writes } = simulate(t);
  events.reading({ sessionSnapshot: true, battery: 50, outputs: { usb: false } });
  device.setOutput("usb", true);
  events.disconnected();
  assert.equal(device.state().stale, true);
  assert.equal(device.state().command.status, "failed");
  assert.equal(device.state().outputs.usb, null);
  events.connected();
  assert.equal(device.state().stale, true);
  assert.deepEqual(snapshots, [false, false]);
  assert.deepEqual(writes, [["usb", true]]);
});

test("confirmation clears when the reported position changes or after 30 seconds", t => {
  const { device, events, advance } = simulate(t);
  events.reading({ sessionSnapshot: true, battery: 50, outputs: { ac: false } });
  device.setOutput("ac", true);
  events.reading({ outputs: { ac: true }, readback: true });
  assert.equal(device.state().command.status, "confirmed");
  events.reading({ outputs: { ac: false }, readback: true });
  assert.equal(device.state().command.status, "idle");
  device.setOutput("ac", true);
  events.reading({ outputs: { ac: true }, readback: true });
  advance(29_999);
  assert.equal(device.state().command.status, "confirmed");
  advance(1);
  assert.equal(device.state().command.status, "idle");
  assert.equal(device.state().outputs.ac, true);
  events.reading({ battery: 51, readback: true });
  advance(BATTERY_STALE_MS - 30_000);
  assert.equal(device.state().stale, false);
  assert.equal(device.state().outputs.ac, null);
  assert.equal(device.state().command.status, "idle");
});
