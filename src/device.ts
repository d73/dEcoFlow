export const BATTERY_STALE_MS = 45_000;
export const COMMAND_TIMEOUT_MS = 12_000;
export const COMMAND_POLL_MS = 2_000;
const BATTERY_POLL_MS = 15_000;

export const OUTPUTS = ["ac", "dc", "usb"] as const;
export type Output = typeof OUTPUTS[number];

export interface Reading {
  battery?: number;
  outputs?: Partial<Record<Output, boolean>>;
  confirmsCommand?: boolean;
}

export interface DeviceEvents {
  connected(): void;
  disconnected(): void;
  reading(reading: Reading): void;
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
  private reports: Partial<Record<Output, { enabled: boolean; receivedAt: number }>> = {};
  private command: Command = { status: "idle" };
  private deadline = 0;
  private nextRead = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private active = false;

  private readonly transport: DeviceTransport;
  private readonly change: (state: DeviceState) => void;
  private readonly now: () => number;

  constructor(transport: DeviceTransport, change: (state: DeviceState) => void, now = Date.now) {
    this.transport = transport;
    this.change = change;
    this.now = now;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.timer = setInterval(() => this.tick(), 250);
    this.transport.start({
      connected: () => {
        if (!this.active) return;
        this.connected = true;
        this.nextRead = this.now() + BATTERY_POLL_MS;
        this.transport.snapshot(false);
        this.emit();
      },
      disconnected: () => {
        if (!this.active) return;
        this.connected = false;
        this.batteryAvailable = false;
        this.reports = {};
        this.failCommand();
        this.emit();
      },
      reading: reading => {
        if (!this.active || !this.connected) return;
        const now = this.now();
        if (reading.battery !== undefined) {
          this.battery = reading.battery;
          this.batteryAt = now;
          this.batteryAvailable = true;
        }
        for (const output of OUTPUTS) {
          const enabled = reading.outputs?.[output];
          if (enabled !== undefined) this.reports[output] = { enabled, receivedAt: now };
        }
        this.expireCommand();
        if (this.command.status === "pending" && reading.confirmsCommand
          && reading.outputs?.[this.command.output] === this.command.enabled) {
          this.command = { ...this.command, status: "confirmed" };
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
      return report && now - report.receivedAt < BATTERY_STALE_MS ? report.enabled : null;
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
    this.deadline = this.now() + COMMAND_TIMEOUT_MS;
    this.nextRead = this.now() + COMMAND_POLL_MS;
    this.emit();
    try {
      this.transport.writeOutput(output, enabled);
    } catch {
      this.failCommand();
      this.emit();
      return false;
    }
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
    this.change(this.state());
  }
}
