import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { hostedServer } from "../render.ts";

test("hosted dashboard protects state and commands and serves only dashboard data", async t => {
  const keys = { AccessKey: "test", SecretKey: "fake" };
  assert.throws(() => hostedServer(keys, ""), /DashboardPassword/);
  const password = "abcdefg";
  const server = hostedServer({ ...keys, DashboardPassword: password }, "<html lang='en'>");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const host = "127.0.0.1:" + addr.port;
  const base = "http://" + host;
  const request = fetch;
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (init.method === "PUT") writes++;
    const data = url.pathname.endsWith("/list") ? [{ sn: "PRIVATE1234", productName: "DELTA Max", online: 1 }]
      : { "pd.soc": 77, "inv.cfgAcEnabled": 0 };
    return Response.json({ code: 0, data });
  });
  const direct = (query: string, agent = "curl/8.0") =>
    request(base + "/dEcoFlow/?" + query, { headers: { "user-agent": agent } });
  assert.equal((await direct(password + "&ac=on", "Preview")).status, 403);
  assert.equal((await direct(password + "&ac=on&ac=off")).status, 400);
  assert.equal((await direct("bad&ac=on")).status, 401);
  assert.equal((await direct(password + "&ac=off")).status, 200);
  assert.equal(writes, 0);
  assert.equal((await direct(password + "&ac=on")).status, 202);
  assert.equal(writes, 1);
  writes = 0;
  const login = (body: string, origin = "https://" + host) => request(base + "/dEcoFlow/session", {
    method: "POST", headers: { origin, "x-decoflow": "1" }, body,
  });
  assert.equal((await login("wrong")).status, 401);
  assert.equal((await login(password, "https://other.invalid")).status, 403);
  const response = await login(password);
  assert.equal(response.status, 204);
  const session = response.headers.get("set-cookie")!;
  assert.match(session, /Secure; HttpOnly; SameSite=Lax/);
  const headers = { cookie: session.split(";")[0], "x-decoflow": "1" };
  const state = base + "/dEcoFlow/api/state";
  assert.equal((await request(base + "/healthz")).status, 200);
  assert.equal((await request(state)).status, 401);
  assert.equal((await request(state, { headers: { ...headers, cookie: headers.cookie + "x" } })).status, 401);
  assert.match(await (await request(base, { headers })).text(), /data-hosted/);
  assert.equal((await request(base + "/ecoflow.txt", { headers })).status, 404);
  const write = (origin: string) => request(base + "/dEcoFlow/api/output/ac/on", {
    method: "POST", headers: { ...headers, origin },
  });
  assert.equal((await write("https://other.invalid")).status, 403);
  assert.equal((await write("https://" + host)).status, 503);
  assert.equal(writes, 0);
  assert.deepEqual(await (await request(state, { headers })).json(), { suffix: "1234", outputs: { ac: false }, battery: 77 });
  assert.equal((await write("https://" + host)).status, 200);
  assert.equal(writes, 1);
  for (let i = 2; i < 20; i++) assert.equal((await login("wrong")).status, 401);
  assert.equal((await login("wrong")).status, 429);
});
