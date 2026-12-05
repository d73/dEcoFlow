const API = "https://api.ecoflow.com";

export interface BrokerSession {
  userId: string;
  username: string;
  password: string;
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

  const certification = await request(fetcher, "/iot-auth/app/certification", {
    method: "GET",
    headers: { lang: "en_US", Authorization: "Bearer " + token },
  }, certificationError);
  const username = certification.certificateAccount;
  const brokerPassword = certification.certificatePassword;
  if (typeof username !== "string" || !username || typeof brokerPassword !== "string" || !brokerPassword) {
    throw new Error(certificationError);
  }
  return { userId, username, password: brokerPassword };
}
