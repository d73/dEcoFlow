import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { dashboardApi } from "./local-dashboard.ts";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function hostedServer(env: NodeJS.ProcessEnv, html: string) {
  const { AccessKey: accessKey, SecretKey: secret, DashboardPassword: password } = env;
  if (!accessKey || !secret || !/^[\w-]+$/.test(accessKey) || !/^[\w-]+$/.test(secret)) {
    throw new Error("Set AccessKey and SecretKey in Render.");
  }
  if (!password || !/^[!-~]{24,}$/.test(password)) throw new Error("Set DashboardPassword to at least 24 printable ASCII characters without spaces.");
  const expected = digest("Basic " + Buffer.from("admin:" + password).toString("base64"));
  const api = dashboardApi(async () => ({ accessKey, secret }));
  const page = html.replace("<html ", "<html data-hosted ");
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const path = req.url ?? "";
    if (path === "/healthz") return res.writeHead(200).end("ok");
    if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) {
      return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="dEcoFlow"' }).end();
    }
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
    if (path === "/" || path === "/dEcoFlow") return res.writeHead(302, { Location: "/dEcoFlow/" }).end();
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
