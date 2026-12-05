import type { ConnectionStage } from "./diagnostics.ts";

const API = "https://api.ecoflow.com";
export const BROKER_URL = "wss://mqtt-e.ecoflow.com:8084/mqtt";
export type BrokerRoute = "matches" | "differs" | "not-reported";

function brokerRoute(certification: Record<string, unknown>): BrokerRoute {
  const configured = new URL(BROKER_URL);
  let namedHost = "";
  let namedUrlPort = "";
  if (typeof certification.url === "string" && certification.url) {
    try {
      const name = certification.url.trim();
      const advertised = new URL(name.includes("://") ? name : "wss://" + name);
      namedHost = advertised.hostname;
      // A diagnostic-only scheme has no default port, so parsing preserves an explicit :443.
      const authority = name.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      namedUrlPort = new URL("ecoflow-diagnostic://" + authority).port;
    } catch {
      // An unparseable address does not establish an alternate route.
    }
  }
  const port = certification.port;
  const namedPort = typeof port === "number" || typeof port === "string" ? Number(port) : NaN;
  if ((namedHost && namedHost !== configured.hostname)
    || (namedUrlPort && namedUrlPort !== configured.port)
    || (Number.isInteger(namedPort) && namedPort >= 1 && namedPort <= 65535 && namedPort !== Number(configured.port))) {
    return "differs";
  }
  return namedHost && (namedUrlPort || namedPort === Number(configured.port)) ? "matches" : "not-reported";
}

export interface BrokerSession {
  userId: string;
  username: string;
  password: string;
  route?: BrokerRoute;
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
): Promise<Record<string, unknown>> {
  try {
    const response = await fetcher(API + path, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error();
    const body = object(await response.json());
    if (typeof body.message !== "string" || body.message.toLowerCase() !== "success") {
      throw new Error();
    }
    return object(body.data);
  } catch {
    throw new Error(error);
  }
}

export async function signIn(
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
  completed: (stage: ConnectionStage) => void = () => {},
): Promise<BrokerSession> {
  const loginError = "EcoFlow sign-in failed.";
  const certificationError = "EcoFlow broker certification failed.";
  const login = await request(fetcher, "/auth/login", {
    method: "POST",
    headers: { lang: "en_US", "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password: btoa(Array.from(new TextEncoder().encode(password), byte => String.fromCharCode(byte)).join("")),
      scene: "IOT_APP",
      userType: "ECOFLOW",
    }),
  }, loginError);
  const token = login.token;
  const userId = String(object(login.user).userId ?? "");
  if (typeof token !== "string" || !token || !/^[A-Za-z0-9_-]+$/.test(userId)) {
    throw new Error(loginError);
  }

  completed("sign-in");
  const certification = await request(fetcher, "/iot-auth/app/certification", {
    method: "GET",
    headers: { lang: "en_US", Authorization: "Bearer " + token },
  }, certificationError);
  const username = certification.certificateAccount;
  const brokerPassword = certification.certificatePassword;
  if (typeof username !== "string" || !username || typeof brokerPassword !== "string" || !brokerPassword) {
    throw new Error(certificationError);
  }
  completed("certification");
  return { userId, username, password: brokerPassword, route: brokerRoute(certification) };
}
