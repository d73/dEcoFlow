import assert from "node:assert/strict";
import { test } from "node:test";
import { signIn } from "../src/session.ts";

test("sign-in precedes certification and returns only in-memory broker credentials", async () => {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return Response.json({ message: "Success", data: calls.length === 1
      ? { token: "mock-login-token", user: { userId: "1234" } }
      : { certificateAccount: "mock-broker-account", certificatePassword: "mock-broker-password" } });
  };

  assert.deepEqual(await signIn("demo@example.invalid", "example-🔋", fakeFetch), {
    userId: "1234", username: "mock-broker-account", password: "mock-broker-password", brokerUrl: "wss://mqtt-e.ecoflow.com:8084/mqtt",
  });
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ["/auth/login", "/iot-auth/app/certification"]);
  assert.equal(calls[0].options?.method, "POST");
  const login = JSON.parse(String(calls[0].options?.body));
  assert.equal(login.password, Buffer.from("example-🔋").toString("base64"));
  assert.equal(calls[1].options?.method, "GET");
  assert.equal(calls[1].options?.body, undefined);
  assert.equal(new Headers(calls[1].options?.headers).get("authorization"), "Bearer mock-login-token");
  for (const { options } of calls) {
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.redirect, "error");
  }
});

test("a failed or malformed login does not reach certification or expose the response", async () => {
  let calls = 0;
  await assert.rejects(signIn("demo@example.invalid", "example", async () => {
    calls++;
    return Response.json({ message: "private response body" }, { status: 401 });
  }), { message: "EcoFlow sign-in failed." });
  assert.equal(calls, 1);
});

test("a failed certification does not expose the login token or service error", async () => {
  let calls = 0;
  await assert.rejects(signIn("demo@example.invalid", "example", async () => {
    if (++calls === 1) return Response.json({ message: "Success", data: { token: "mock-login-token", user: { userId: 42 } } });
    throw new Error("mock-login-token");
  }), { message: "EcoFlow broker certification failed." });
  assert.equal(calls, 2);
});

test("certification selects a secure browser broker on the certified EcoFlow host", async () => {
  const variations = [
    { certification: { url: "mqtt.ecoflow.com", port: 8883 }, expected: "wss://mqtt.ecoflow.com:8084/mqtt" },
    { certification: { url: "mqtt-a.ecoflow.com", port: "8883" }, expected: "wss://mqtt-a.ecoflow.com:8084/mqtt" },
    { certification: { url: "mqtts://mqtt-e.ecoflow.com:8883" }, expected: "wss://mqtt-e.ecoflow.com:8084/mqtt" },
    { certification: { url: "wss://mqtt-e.ecoflow.com:443/mqtt" }, expected: "wss://mqtt-e.ecoflow.com/mqtt" },
    { certification: { url: "wss://mqtt-e.ecoflow.com.attacker.invalid:8084/mqtt" }, expected: null },
    { certification: { url: "ws://mqtt-e.ecoflow.com:8084/mqtt" }, expected: null },
  ];
  for (const { certification, expected } of variations) {
    const stages: string[] = [];
    const pending = signIn("demo@example.invalid", "example", async url => {
      const isLogin = new URL(String(url)).pathname === "/auth/login";
      return Response.json({ message: "Success", data: isLogin
        ? { token: "test-token", user: { userId: 42 } }
        : { certificateAccount: "demo", certificatePassword: "example", ...certification } });
    }, stage => stages.push(stage));
    if (expected === null) {
      await assert.rejects(pending, { message: "EcoFlow reported an unsupported broker." });
      assert.deepEqual(stages, ["sign-in"]);
      continue;
    }
    const session = await pending;
    assert.deepEqual(stages, ["sign-in", "certification"]);
    assert.deepEqual(session, { userId: "42", username: "demo", password: "example", brokerUrl: expected });
  }
});
