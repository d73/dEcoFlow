import type { ConnectionDiagnostic } from "./diagnostics.ts";

export const BATTERY_STALE_MS = 45_000;
export const COMMAND_TIMEOUT_MS = 12_000;
export const COMMAND_POLL_MS = 2_000;
const BATTERY_POLL_MS = 15_000;
const CONFIRMATION_DURATION_MS = 30_000;

export const OUTPUTS = ["ac", "dc", "usb"] as const;
export type Output = typeof OUTPUTS[number];

export interface Reading {
  battery?: number;
  outputs?: Partial<Record<Output, boolean>>;
  observedAt?: number;
  sessionSnapshot?: boolean;
  source?: "live" | "snapshot";
  readback?: boolean;
}

export interface DeviceEvents {
  connected(): void;
  disconnected(): void;
  reading(reading: Reading): void;
  diagnostic?(update: ConnectionDiagnostic): void;
}

export interface DeviceTransport {
  start(events: DeviceEvents): void;
  close(): void;
  snapshot(forCommand: boolean): void;
  writeOutput(output: Output, enabled: boolean): void;
}

type Command =
  | { status: "idle" }
  | { status: "pending" | "confirmed" | "failed"; output: Output; enabled: boolean };

export interface DeviceState {
  connected: boolean;
  battery: number | null;
  batteryAt: number | null;
  stale: boolean;
  outputs: Record<Output, boolean | null>;
  command: Command;
}

export class DeltaMax {
  private connected = false;
  private battery: number | null = null;
  private batteryAt: number | null = null;
  private batteryAvailable = false;
  private reports: Partial<Record<Output, { enabled: boolean; observedAt: number; available: boolean }>> = {};
  private command: Command = { status: "idle" };
  private connectedAt = 0;
  private sentAt = 0;
  private deadline = 0;
  private confirmedAt = 0;
  private nextRead = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private active = false;

  private readonly transport: DeviceTransport;
  private readonly change: (state: DeviceState) => void;
  private readonly now: () => number;
  private readonly diagnostic: (update: ConnectionDiagnostic) => void;

  constructor(
    transport: DeviceTransport,
    change: (state: DeviceState) => void,
    now = Date.now,
    diagnostic: (update: ConnectionDiagnostic) => void = () => {},
  ) {
    this.transport = transport;
    this.change = change;
    this.now = now;
    this.diagnostic = diagnostic;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.timer = setInterval(() => this.tick(), 250);
    this.transport.start({
      diagnostic: update => { if (this.active) this.diagnostic(update); },
      connected: () => {
        if (!this.active) return;
        this.connected = true;
        this.connectedAt = this.now();
        this.nextRead = this.connectedAt + BATTERY_POLL_MS;
        this.transport.snapshot(false);
        this.emit();
      },
      disconnected: () => {
        if (!this.active) return;
        this.connected = false;
        this.batteryAvailable = false;
        for (const output of OUTPUTS) {
          const report = this.reports[output];
          if (report) report.available = false;
        }
        this.failCommand();
        this.emit();
      },
      reading: reading => {
        if (!this.active || !this.connected) return;
        const now = this.now();
        const observedAt = reading.observedAt ?? now;
        this.expireCommand();
        if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt >= BATTERY_STALE_MS
          || (reading.observedAt !== undefined && observedAt <= this.connectedAt)) {
          if (reading.battery !== undefined) this.diagnostic({ reason: "stale" });
          this.emit();
          return;
        }

        const qualifies = (lastAt: number | null, available: boolean) => {
          if (reading.observedAt === undefined) {
            return reading.sessionSnapshot || (reading.readback && available && lastAt !== null
              && now - lastAt < BATTERY_STALE_MS);
          }
          return lastAt === null || observedAt > lastAt || (available && observedAt === lastAt);
        };

        if (reading.battery !== undefined) {
          if (qualifies(this.batteryAt, this.batteryAvailable)) {
            this.battery = reading.battery;
            this.batteryAt = observedAt;
            this.batteryAvailable = true;
          } else {
            this.diagnostic({ reason: reading.observedAt !== undefined ? "stale"
              : reading.source === "snapshot" ? "no-request-id" : "no-timestamp" });
          }
        }
        for (const output of OUTPUTS) {
          const enabled = reading.outputs?.[output];
          const previous = this.reports[output];
          if (enabled === undefined || !qualifies(previous?.observedAt ?? null, previous?.available ?? false)) continue;
          this.reports[output] = { enabled, observedAt, available: true };

          if (this.command.status === "pending" && this.command.output === output && this.command.enabled === enabled
            && reading.readback && (reading.observedAt === undefined || observedAt > this.sentAt)) {
            this.command = { ...this.command, status: "confirmed" };
            this.confirmedAt = now;
          }
        }
        this.emit();
      },
    });
  }

  close() {
    this.active = false;
    clearInterval(this.timer);
    this.transport.close();
    this.connected = false;
    this.battery = null;
    this.batteryAt = null;
    this.batteryAvailable = false;
    this.reports = {};
    this.command = { status: "idle" };
  }

  state(): DeviceState {
    const now = this.now();
    const position = (output: Output) => {
      const report = this.reports[output];
      return report?.available && now - report.observedAt < BATTERY_STALE_MS ? report.enabled : null;
    };
    return {
      connected: this.connected,
      battery: this.battery,
      batteryAt: this.batteryAt,
      stale: !this.batteryAvailable || this.batteryAt === null || now - this.batteryAt >= BATTERY_STALE_MS,
      outputs: { ac: position("ac"), dc: position("dc"), usb: position("usb") },
      command: this.command,
    };
  }

  setOutput(output: Output, enabled: boolean): boolean {
    const state = this.state();
    if (!state.connected || state.stale || state.outputs[output] === null || state.command.status === "pending") {
      return false;
    }
    this.command = { status: "pending", output, enabled };
    try {
      this.sentAt = this.now();
      this.deadline = this.sentAt + COMMAND_TIMEOUT_MS;
      this.nextRead = this.sentAt + COMMAND_POLL_MS;
      this.transport.writeOutput(output, enabled);
    } catch {
      this.failCommand();
      this.emit();
      return false;
    }
    this.emit();
    return true;
  }

  tick() {
    if (!this.connected) return;
    this.expireCommand();
    if (this.now() >= this.nextRead) {
      const pending = this.command.status === "pending";
      this.nextRead = this.now() + (pending ? COMMAND_POLL_MS : BATTERY_POLL_MS);
      this.transport.snapshot(pending);
    }
    this.emit();
  }

  private expireCommand() {
    if (this.now() >= this.deadline) this.failCommand();
  }

  private failCommand() {
    if (this.command.status === "pending") this.command = { ...this.command, status: "failed" };
  }

  private emit() {
    const state = this.state();
    if (this.command.status === "confirmed"
      && (this.now() - this.confirmedAt >= CONFIRMATION_DURATION_MS
        || state.stale || state.outputs[this.command.output] !== this.command.enabled)) {
      this.command = { status: "idle" };
      state.command = this.command;
    }
    this.change(state);
  }
}
