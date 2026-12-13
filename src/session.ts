import type { ConnectionStage } from "./diagnostics.ts";

const API = "https://api.ecoflow.com";
export const BROKER_URL = "wss://mqtt-e.ecoflow.com:8084/mqtt";
const BROKER_HOSTS = new Set(["mqtt.ecoflow.com", "mqtt-a.ecoflow.com", "mqtt-e.ecoflow.com"]);

function browserBroker(certification: Record<string, unknown>): string {
  if (certification.url === undefined || certification.url === "") return BROKER_URL;
  if (typeof certification.url !== "string") throw new Error("EcoFlow reported an unsupported broker.");
  const address = certification.url.trim();
  const explicit = address.includes("://");
  const broker = URL.parse(explicit ? address : "mqtts://" + address);
  if (!broker || !BROKER_HOSTS.has(broker.hostname) || broker.username || broker.password
    || broker.search || broker.hash || !["", "/", "/mqtt"].includes(broker.pathname)
    || !["mqtts:", "wss:"].includes(broker.protocol)
    || (broker.protocol === "wss:" && !["", "8084"].includes(broker.port))) {
    throw new Error("EcoFlow reported an unsupported broker.");
  }

  // The certification commonly advertises native MQTT/TLS on 8883.
  // The same EcoFlow broker serves browser WebSockets on 8084.
  if (broker.protocol === "wss:") {
    return "wss://" + broker.host + "/mqtt";
  }
  return "wss://" + broker.hostname + ":8084/mqtt";
}

export interface BrokerSession {
  userId: string;
  username: string;
  password: string;
  brokerUrl?: string;
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function request(
  fetcher: typeof fetch,
  path: string,
  options: RequestInit,
  error: string,
  origin = API,
): Promise<unknown> {
  try {
    const response = await fetcher(origin + path, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: options.signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error();
    const body = object(JSON.parse(await response.text(), (key, value, context?: { source?: string }) => {
      // MQTT topics need the exact account ID, which EcoFlow can send as a 64-bit JSON number.
      if (key !== "userId" || typeof value !== "number") return value;
      if (context?.source && /^\d+$/.test(context.source)) return context.source;
      if (Number.isSafeInteger(value)) return String(value);
      throw new Error();
    }));
    const success = typeof body.message === "string" && body.message.toLowerCase() === "success";
    const deviceListSuccess = path === "/iot-service/user/device" && String(body.code) === "0";
    if (!success && !deviceListSuccess) {
      throw new Error();
    }
    return body.data;
  } catch {
    throw new Error(error);
  }
}

export interface AccountSession { token: string; userId: string; }

export async function authenticate(
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
): Promise<AccountSession> {
  const loginError = "EcoFlow sign-in failed.";
  const login = object(await request(fetcher, "/auth/login", {
    method: "POST",
    headers: { lang: "en_US", "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password: btoa(Array.from(new TextEncoder().encode(password), byte => String.fromCharCode(byte)).join("")),
      scene: "IOT_APP",
      userType: "ECOFLOW",
    }),
  }, loginError));
  const token = login.token;
  const userId = String(object(login.user).userId ?? "");
  if (typeof token !== "string" || !token || !/^[A-Za-z0-9_-]+$/.test(userId)) {
    throw new Error(loginError);
  }

  return { token, userId };
}

export async function certify(
  { token, userId }: AccountSession, fetcher: typeof fetch = fetch,
): Promise<BrokerSession> {
  const certificationError = "EcoFlow broker certification failed.";
  const certification = object(await request(fetcher, "/iot-auth/app/certification", {
    method: "GET",
    headers: { lang: "en_US", Authorization: "Bearer " + token },
  }, certificationError));
  const username = certification.certificateAccount;
  const brokerPassword = certification.certificatePassword;
  if (typeof username !== "string" || !username || typeof brokerPassword !== "string" || !brokerPassword) {
    throw new Error(certificationError);
  }
  const brokerUrl = browserBroker(certification);
  return { userId, username, password: brokerPassword, brokerUrl };
}

export async function signIn(
  email: string, password: string,
  fetcher: typeof fetch = fetch,
  completed: (stage: ConnectionStage) => void = () => {},
): Promise<BrokerSession> {
  const account = await authenticate(email, password, fetcher);
  completed("sign-in");
  const broker = await certify(account, fetcher);
  completed("certification");
  return broker;
}

export async function findDeltaMaxes(account: AccountSession): Promise<string[]> {
  async function devicesAt(origin: string) {
    const data = await request(fetch, "/iot-service/user/device", {
      method: "GET", headers: { lang: "en_US", Authorization: "Bearer " + account.token },
      signal: AbortSignal.timeout(5000),
    }, "EcoFlow device discovery failed.", origin).catch(() => undefined);
    const matches = new Set<string>();
    const entries = [data];
    while (entries.length) {
      const entry = entries.pop();
      if (Array.isArray(entry)) {
        for (const item of entry) entries.push(item);
        continue;
      }
      const record = object(entry);
      const serial = record.sn ?? record.deviceSn ?? record.serialNumber;
      const model = record.productName ?? record.modelName;
      if (typeof serial === "string" && /^[A-Za-z0-9]{6,32}$/.test(serial)) {
        const deltaMax = typeof model === "string" && /^delta max(?: (?:1600|2000))?$/i.test(model.trim());
        if (deltaMax || /^(?:DAAB|DACB)/i.test(serial)) matches.add(serial);
      }
      for (const child of Object.values(record)) {
        if (child && typeof child === "object") entries.push(child);
      }
    }
    return [...matches];
  }

  const primary = await devicesAt(API);
  if (primary.length) return primary;
  const regional = await Promise.all([
    devicesAt("https://api-a.ecoflow.com"),
    devicesAt("https://api-e.ecoflow.com"),
  ]);
  return [...new Set(regional.flat())];
}
