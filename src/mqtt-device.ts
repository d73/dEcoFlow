import { connect, type IClientOptions, type MqttClient } from "mqtt";
import { BATTERY_STALE_MS, OUTPUTS, type DeviceEvents, type DeviceTransport, type Output, type Reading } from "./device.ts";
import { object, type BrokerSession } from "./session.ts";

const BROKER = "wss://mqtt-e.ecoflow.com:8084/mqtt";

const OUTPUT_PROTOCOL = {
  ac: { quota: "inv.cfgAcEnabled", commandId: 66 },
  dc: { quota: "mppt.carState", commandId: 81 },
  usb: { quota: "pd.dcOutState", commandId: 34 },
} satisfies Record<Output, { quota: string; commandId: number }>;

function observationTime(
  message: Record<string, unknown>,
  data: Record<string, unknown>,
  receivedAt: number,
): number | null | undefined {
  if (!Object.hasOwn(data, "timestamp") && !Object.hasOwn(message, "timestamp")) return undefined;
  const raw = Object.hasOwn(data, "timestamp") ? data.timestamp : message.timestamp;
  const epoch = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  const milliseconds = epoch >= 1e12 ? epoch : epoch >= 1e9 ? epoch * 1000 : NaN;
  if (!Number.isFinite(milliseconds) || milliseconds > receivedAt
    || receivedAt - milliseconds >= BATTERY_STALE_MS) return null;
  return milliseconds;
}

export function mqttDevice(
  serial: string,
  session: BrokerSession,
  createClient = (options: IClientOptions) => connect(BROKER, options),
): DeviceTransport {
  if (!/^[A-Za-z0-9]{6,32}$/.test(serial)) throw new Error("Enter a valid EcoFlow serial number.");
  const topic = "/app/device/property/" + serial;
  const devicePath = "/app/" + session.userId + "/" + serial + "/thing/property";
  const replyTopic = devicePath + "/get_reply";
  const setReplyTopic = devicePath + "/set_reply";
  const snapshots = new Map<string, { requestedAt: number; forCommand: boolean }>();
  let client: MqttClient;
  let ready = false;
  let closed = false;
  let requestId = 100_000_000 + crypto.getRandomValues(new Uint32Array(1))[0] % 700_000_000;

  return {
    start(events: DeviceEvents) {
      client = createClient({
        clientId: "ANDROID_" + crypto.randomUUID().toUpperCase() + "_" + session.userId,
        username: session.username,
        password: session.password,
        clean: true,
        reconnectPeriod: 3_000,
        connectTimeout: 12_000,
        queueQoSZero: false,
        resubscribe: false,
      });
      client.on("connect", () => {
        client.subscribe([topic, replyTopic], { qos: 0 }, (error, granted) => {
          if (closed || !client.connected) return;
          if (error || granted?.length !== 2 || granted.some(item => item.qos > 2)) {
            events.disconnected();
            client.end(true);
            return;
          }
          ready = true;
          events.connected();
        });
      });
      client.on("close", () => {
        ready = false;
        snapshots.clear();
        if (!closed) events.disconnected();
      });
      client.on("error", () => {
        ready = false;
        snapshots.clear();
        if (!closed) events.disconnected();
      });
      client.on("message", (source, bytes, packet) => {
        if (!ready || packet.retain || packet.dup || (source !== topic && source !== replyTopic && source !== setReplyTopic)) return;
        let message: Record<string, unknown>;
        try {
          message = object(JSON.parse(bytes.toString()));
        } catch {
          return;
        }
        const snapshot = object(message.data);
        if ((message.sn !== undefined && message.sn !== serial)
          || (snapshot.sn !== undefined && snapshot.sn !== serial)
          || snapshot.online === 0 || snapshot.online === "0") return;

        const receivedAt = Date.now();
        const observedAt = observationTime(message, snapshot, receivedAt);
        // An acknowledgement is not a device reading, even when it has a timestamp.
        if (observedAt === null || source === setReplyTopic) return;

        const data = source === replyTopic ? object(snapshot.quotaMap) : object(message.params);
        const battery = data["ems.lcdShowSoc"] ?? data["bmsMaster.soc"];
        const outputs: NonNullable<Reading["outputs"]> = {};
        for (const output of OUTPUTS) {
          const value = data[OUTPUT_PROTOCOL[output].quota];
          if (value === 0 || value === false) outputs[output] = false;
          if (value === 1 || value === true) outputs[output] = true;
        }
        const snapshotId = String(message.id);
        const request = source === replyTopic ? snapshots.get(snapshotId) : undefined;
        if (request) snapshots.delete(snapshotId);
        const sessionSnapshot = request !== undefined && receivedAt - request.requestedAt < BATTERY_STALE_MS;
        events.reading({
          battery: typeof battery === "number" && Number.isFinite(battery) && battery >= 0 && battery <= 100
            ? battery : undefined,
          outputs,
          observedAt,
          sessionSnapshot,
          readback: source === topic || (sessionSnapshot && request.forCommand),
        });
      });
    },

    close() {
      closed = true;
      ready = false;
      snapshots.clear();
      client?.end(true);
    },

    snapshot(forCommand) {
      if (!ready || !client.connected) return;
      const id = ++requestId;
      const requestedAt = Date.now();
      for (const [key, request] of snapshots) {
        if (requestedAt - request.requestedAt >= BATTERY_STALE_MS) snapshots.delete(key);
      }
      snapshots.set(String(id), { requestedAt, forCommand });
      client.publish(devicePath + "/get", JSON.stringify({
        id,
        version: "1.1",
        from: "Android",
        moduleType: 0,
        operateType: "latestQuotas",
        params: {},
      }), { qos: 0, retain: false });
    },

    writeOutput(output, enabled) {
      if (!ready || !client.connected) throw new Error("EcoFlow is disconnected.");
      snapshots.clear();
      client.publish(devicePath + "/set", JSON.stringify({
        id: String(++requestId),
        version: "1.0",
        from: "Android",
        moduleType: 0,
        operateType: "TCP",
        params: { id: OUTPUT_PROTOCOL[output].commandId, enabled: enabled ? 1 : 0 },
      }), { qos: 0, retain: false });
    },
  };
}
