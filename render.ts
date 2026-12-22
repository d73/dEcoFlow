import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dashboardApi } from "./local-dashboard.ts";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function hostedServer(env: NodeJS.ProcessEnv, html: string) {
  const { AccessKey: accessKey, SecretKey: secret, DashboardPassword: password } = env;
  if (!accessKey || !secret || !/^[\w-]+$/.test(accessKey) || !/^[\w-]+$/.test(secret)) {
    throw new Error("Set AccessKey and SecretKey in Render.");
  }
  if (!password || !/^[!-~]{1,4096}$/.test(password)) throw new Error("Set DashboardPassword to a nonempty printable ASCII value without spaces (maximum 4096 characters).");
  const expected = digest(password);
  const lifetime = 30 * 86400;
  const sessions = new Map<string, number>();
  const failures: number[] = [];
  function authenticate(input: string) {
    const now = Date.now();
    while (failures.length && failures[0] <= now - 60000) failures.shift();
    if (failures.length >= 20) return 429;
    if (timingSafeEqual(expected, digest(input))) return 0;
    failures.push(now);
    return 401;
  }
  const login = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>DELTA Max</title><h1>DELTA Max</h1><p>Open your private dashboard link to sign in.</p>' +
    '<script src="/dEcoFlow/login.js"></script>';
  const api = dashboardApi(async () => ({ accessKey, secret }));
  const page = html.replace("<html ", "<html data-hosted ");
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const path = req.url ?? "";
    if (path === "/healthz") return res.writeHead(200).end("ok");
    res.setHeader("Referrer-Policy", "no-referrer");
    // Limit side-effecting GETs to explicit curl calls. The password authenticates
    // the request; the client checks only guard against accidental page previews.
    if (path.startsWith("/dEcoFlow/?") && path.includes("&")) {
      res.setHeader("Content-Type", "application/json");
      const match = /^\/dEcoFlow\/\?([^&]+)&ac=(on|off)$/.exec(path);
      if (!match) return res.writeHead(400).end('{"error":"Invalid AC command"}');
      if (req.method !== "GET" || !req.headers["user-agent"]?.startsWith("curl/") ||
          req.headers["sec-fetch-mode"] === "navigate" || req.headers.purpose || req.headers["sec-purpose"]) {
        return res.writeHead(403).end('{"error":"Use curl for this command"}');
      }
      let input: string;
      try { input = decodeURIComponent(match[1]); }
      catch { return res.writeHead(400).end('{"error":"Invalid encoding"}'); }
      const error = authenticate(input);
      if (error) return res.writeHead(error).end('{"error":"Access denied"}');
      return api(req, res, match[2] === "on");
    }
    if (path === "/dEcoFlow/login.js") {
      const script = await readFile(new URL("./login.js", import.meta.url)).catch(() => null);
      if (!script) return res.writeHead(500).end();
      return res.writeHead(200, { "Content-Type": "text/javascript" }).end(script);
    }
    if (path === "/dEcoFlow/session" && req.method === "POST") {
      if (req.headers["x-decoflow"] !== "1" || req.headers.origin !== "https://" + req.headers.host) {
        return res.writeHead(403).end();
      }
      let input = "";
      try {
        req.setEncoding("utf8");
        for await (const chunk of req) {
          input += chunk;
          if (input.length > 4096) return res.writeHead(413).end();
        }
      } catch { return res.writeHead(400).end(); }
      const now = Date.now();
      const error = authenticate(input);
      if (error) return res.writeHead(error).end();
      for (const [id, expiry] of sessions) if (expiry <= now) sessions.delete(id);
      if (sessions.size >= 256) sessions.delete(sessions.keys().next().value!);
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, now + lifetime * 1000);
      res.setHeader("Set-Cookie", "__Host-deco=" + token +
        "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + lifetime);
      return res.writeHead(204).end();
    }
    const cookie = /(?:^|; *)__Host-deco=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? "");
    const signedIn = cookie && (sessions.get(cookie[1]) ?? 0) > Date.now();
    if (path === "/" || path === "/dEcoFlow") return res.writeHead(302, { Location: "/dEcoFlow/" }).end();
    if (path.startsWith("/dEcoFlow/?") || (path === "/dEcoFlow/" && !signedIn)) {
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(login);
    }
    if (!signedIn) return res.writeHead(401).end();
    if (path.startsWith("/dEcoFlow/api/")) {
      const origin = req.headers.origin;
      if (req.headers["x-decoflow"] !== "1" ||
          ((origin !== undefined || req.method === "POST") && origin !== "https://" + req.headers.host)) {
        return res.writeHead(403).end();
      }
      res.setHeader("Content-Type", "application/json");
      return api(req, res);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
    if (path === "/dEcoFlow/") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
    const asset = /^\/dEcoFlow\/assets\/([\w.-]+\.(js|css|png))$/.exec(path);
    if (asset) {
      try {
        const bytes = await readFile("dist/assets/" + asset[1]);
        return res.writeHead(200, { "Content-Type": asset[2] === "js" ? "text/javascript" : asset[2] === "png" ? "image/png" : "text/css" }).end(bytes);
      } catch { /* Missing asset. */ }
    }
    res.writeHead(404).end();
  });
}

if (import.meta.main) {
  const html = await readFile("dist/index.html", "utf8");
  hostedServer(process.env, html).listen(Number(process.env.PORT || 10000), "0.0.0.0");
}
